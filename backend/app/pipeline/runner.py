"""End-to-end processing pipeline: audio → transcript → highlights → clips.

This is what ``POST /projects/{id}/process`` runs. It walks the five stages the
Processing page already knows how to render and keeps ``project.stages`` and
``project.progress`` in step at every transition, so a client that polls sees
monotonically advancing progress and never a jump to 100 with nothing done.

Stage weights and keys come from ``utils.StageTracker``, which mirrors the
frontend's PROCESSING_STAGES.
"""

from __future__ import annotations

import hashlib
import json
import logging
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Sequence

from sqlalchemy.orm import Session

from ..config import Settings, get_settings
from ..db import Clip, Job, Project, utcnow
from ..jobs import CancelledError, JobContext
from ..utils import (
    STAGE_KEYS,
    Segment,
    StageTracker,
    WordTiming,
    new_id,
    segments_for_window,
    stable_hash,
)
from .rank import rank_candidates
from .render import render_clip
from .score import Candidate, signal_only_candidates, top_candidates
from .transcribe import TranscriptionError, transcribe
from .analysis import (
    detect_audio_spikes,
    detect_dead_air_intervals,
    detect_face_tracks,
    detect_frame_motion,
    detect_scene_cuts,
    suggest_facecam_box,
    suggest_shorts_layout,
)

logger = logging.getLogger(__name__)


class PipelineError(RuntimeError):
    """Raised when processing cannot complete. Message goes on the project."""


# --- Database helpers -------------------------------------------------------


def _stage_payload(tracker: StageTracker) -> str:
    return json.dumps(tracker.to_json())


def _apply_stage(
    session: Session,
    project: Project,
    job: Job | None,
    tracker: StageTracker,
    stage: str,
    status: str = "processing",
) -> None:
    """Commit a stage transition to both the project and the job row."""
    project.status = status
    project.current_stage = stage
    project.progress = tracker.progress
    project.stages_json = _stage_payload(tracker)
    project.updated_at = utcnow()

    if job is not None:
        job.stage = stage
        job.progress = tracker.progress
        job.updated_at = utcnow()

    session.commit()


def _persist_progress(
    session: Session,
    project: Project,
    job: Job | None,
    tracker: StageTracker,
    stage: str | None,
    processing_meta: dict[str, Any] | None,
) -> None:
    """Persist a frequent progress tick to the row the UI actually polls.

    ``_apply_stage`` handles stage boundaries. This handles the long middle of
    transcription, where the old code only updated an in-memory job record and
    left the project frozen at 32% for the entire 100-minute job.
    """
    # A final context.report(100) fires after the job has already been marked
    # ready. Never rewrite a terminal row — doing so used to flip finished
    # projects back to "processing" with the last stage still selected.
    if project.status in ("ready", "failed", "cancelled"):
        if job is not None:
            job.stage = stage
            job.progress = tracker.progress
            job.updated_at = utcnow()
            session.commit()
        return

    project.status = "processing"
    project.current_stage = stage or tracker.current_stage()
    project.progress = tracker.progress
    project.stages_json = _stage_payload(tracker)
    project.updated_at = utcnow()

    if processing_meta is not None:
        current = json.loads(project.settings_json or "{}")
        current["_processing"] = processing_meta
        project.settings_json = json.dumps(current)

    if job is not None:
        job.stage = project.current_stage
        job.progress = tracker.progress
        job.updated_at = utcnow()
    session.commit()


def _clear_clips(session: Session, project_id: str) -> None:
    """Drop existing suggestions, so a re-run does not duplicate clips."""
    for clip in session.query(Clip).filter(Clip.project_id == project_id).all():
        session.delete(clip)
    session.commit()


# --- Cache + analyzer helpers -----------------------------------------------


def _source_signature(project: Project, source: Path) -> str:
    """Fingerprint for transcript/analysis reuse.

    Size + mtime + probed duration is enough to detect a replaced file without
    hashing a multi-gigabyte upload on every retry.
    """
    try:
        stat = source.stat()
        raw = "|".join(
            [
                project.id or "",
                project.asset_path or "",
                str(stat.st_size),
                str(int(stat.st_mtime)),
                f"{float(project.duration_sec or 0.0):.3f}",
            ]
        )
    except OSError:
        return ""
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _segments_from_payload(raw: Any) -> list[Segment]:
    """Rebuild word-timed segments from a cached transcript payload."""
    result: list[Segment] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        words: list[WordTiming] = []
        for word in item.get("words") or []:
            if not isinstance(word, dict):
                continue
            try:
                words.append(
                    WordTiming(
                        start_sec=float(word.get("startSec", 0.0)),
                        end_sec=float(word.get("endSec", 0.0)),
                        text=str(word.get("text", "")),
                    )
                )
            except (TypeError, ValueError):
                continue
        try:
            result.append(
                Segment(
                    start_sec=float(item.get("startSec", 0.0)),
                    end_sec=float(item.get("endSec", 0.0)),
                    text=str(item.get("text", "")),
                    speaker=item.get("speaker"),
                    words=words,
                )
            )
        except (TypeError, ValueError):
            continue
    return result


def _analysis_cache_key(project: Project, settings: Settings) -> str:
    """Invalidate cached analysis when the mode or detector toggles change."""
    preset = (project.preset_id or "podcast").lower()
    flags = (
        "face" if settings.enable_face_tracking else "-",
        "audio" if settings.enable_audio_spike_detection else "-",
        "cuts" if settings.enable_scene_cut_detection else "-",
        "motion" if settings.enable_frame_motion_detection else "-",
        "dead" if settings.enable_dead_air_removal else "-",
    )
    return "|".join((preset, *flags))


def _skip_visual_detectors(info: Any, settings: Settings) -> bool:
    """Avoid frame decoders that cannot finish inside a sane time budget.

    AV1/VP9/HEVC at or above 1080p can take several seconds to decode a single
    seek. Scene-cut, motion and facecam detectors would all time out while
    burning CPU, so the audio signals carry the highlight pass instead. This is
    recorded in the diagnostics rather than silently pretending a detector ran.
    """
    pixels = int((info.width or 0) * (info.height or 0))
    limit = int(getattr(settings, "analysis_skip_visual_above_pixels", 1920 * 1080))
    slow = {
        part.strip().lower()
        for part in str(
            getattr(settings, "analysis_slow_video_codecs", "av1,vp9,hevc,h265")
        ).split(",")
        if part.strip()
    }
    codec = str(getattr(info, "video_codec", "") or "").lower()
    return pixels >= limit and codec in slow


def _run_analysis_step(
    executor: ThreadPoolExecutor,
    name: str,
    label: str,
    fn: Callable[[Callable[[], bool]], Any],
    *,
    context: JobContext,
    tracker: StageTracker,
    processing_meta: dict[str, Any],
    progress_fraction: float,
) -> Any:
    """Run one best-effort detector with its own budget and cancel callback.

    Timeout is cooperative: a detector receives a cancel callback and exits at
    its next sample when the budget expires. The worker thread is deliberately
    not joined on timeout so it cannot stall the pipeline; ``shutdown(wait=False)``
    by the caller reclaims it once it exits.
    """
    if context.should_cancel():
        raise CancelledError("job cancelled")

    step_cancel = threading.Event()
    processing_meta["analysisStep"] = label
    tracker.advance("highlights", progress_fraction)
    context.report("highlights", tracker.progress)

    def guarded() -> Any:
        return fn(lambda: step_cancel.is_set() or context.should_cancel())

    future = executor.submit(guarded)
    try:
        result = future.result(timeout=max(1.0, settings_timeout(context.settings)))
    except FutureTimeoutError:
        step_cancel.set()
        logger.warning("analysis detector %s exceeded its time budget", name)
        result = None
    except CancelledError:
        raise
    except Exception:
        logger.exception("analysis detector %s failed; continuing without it", name)
        result = None

    if context.should_cancel():
        raise CancelledError("job cancelled")
    processing_meta.setdefault("analysisDetectors", []).append(
        {"name": name, "available": result is not None}
    )
    return result


def settings_timeout(settings: Settings | None) -> float:
    """Per-detector timeout from settings, with a safe floor."""
    try:
        value = float((settings or get_settings()).analysis_timeout_sec)
    except (TypeError, ValueError):
        value = 25.0
    return max(1.0, value)


# --- Audio extraction -------------------------------------------------------


def extract_audio(
    source: Path,
    destination: Path,
    on_progress: Callable[[float], None] | None = None,
    cancel: Callable[[], bool] | None = None,
) -> Path:
    """Decode to 16 kHz mono WAV.

    Whisper resamples internally, so this is not strictly required for accuracy —
    but it removes the container/codec work from the model run, which on a 4-core
    CPU is the difference between a few minutes and a few tens of minutes for a
    long video. It also gives the ``audio`` stage real work to report progress
    against.
    """
    from ..storage import run_ffmpeg

    if cancel is not None and cancel():
        raise CancelledError("cancelled before audio extraction")

    run_ffmpeg(
        [
            "-y",
            "-i", str(source),
            "-vn",
            "-ac", "1",
            "-ar", "16000",
            "-c:a", "pcm_s16le",
            str(destination),
        ],
        progress=None,
        cancel=cancel,
    )

    if on_progress is not None:
        on_progress(1.0)
    return destination


# --- Clip construction ------------------------------------------------------


def _sfx_token(value: Any) -> str:
    """Normalise a keyword/transcript word for SFX matching."""
    text = str(value or "").strip().lower()
    return "".join(ch for ch in text if ch.isalnum() or ch in "'").strip("'")


def build_sfx_markers(
    candidate: Candidate,
    transcript: Sequence[Segment],
    project_settings: dict[str, Any] | None = None,
    *,
    max_markers: int = 12,
) -> list[dict[str, Any]]:
    """Build subtle SFX cues from spikes, fast cuts and keyword hits.

    Times are **absolute source seconds**, matching audio spikes, scene cuts,
    face tracks and dead-air intervals. The renderer subtracts ``start_sec``
    once and then remaps through any kept intervals; storing relative times here
    used to apply that offset twice and dropped cues for every clip after 0s.
    Impact cues win over whooshes, and whooshes over keyword pops, so the
    limited number of mixed cues keeps the strongest signals.
    """
    settings = project_settings or {}
    start = float(candidate.start_sec or 0.0)
    end = float(candidate.end_sec or 0.0)
    raw: list[dict[str, Any]] = []

    spikes = settings.get("audioSpikes")
    if isinstance(spikes, list):
        for spike in spikes[:6]:
            if not isinstance(spike, dict):
                continue
            try:
                t = float(spike.get("t", 0.0))
            except (TypeError, ValueError):
                continue
            if start <= t <= end:
                raw.append({"t": round(t, 3), "type": "impact", "source": "audio_spike"})

    cuts = settings.get("sceneCuts")
    if isinstance(cuts, list):
        for cut in cuts[:4]:
            try:
                t = float(cut)
            except (TypeError, ValueError):
                continue
            if start <= t <= end:
                raw.append({"t": round(t, 3), "type": "whoosh", "source": "scene_cut"})

    keywords = {_sfx_token(word) for word in (getattr(candidate, "keywords", []) or [])}
    keywords = {word for word in keywords if len(word) >= 3}
    used: set[str] = set()
    if keywords:
        for segment in transcript:
            for word in getattr(segment, "words", []) or []:
                key = _sfx_token(getattr(word, "text", ""))
                if len(key) < 3 or key not in keywords or key in used:
                    continue
                try:
                    t = float(getattr(word, "start_sec", 0.0))
                except (TypeError, ValueError):
                    continue
                if start <= t <= end:
                    used.add(key)
                    raw.append({"t": round(t, 3), "type": "pop", "source": "keyword"})
                    if len(used) >= 4:
                        break
            if len(used) >= 4:
                break

    priority = {"impact": 0, "whoosh": 1, "pop": 2}
    raw.sort(key=lambda marker: (priority.get(marker["type"], 3), marker["t"]))
    selected: list[dict[str, Any]] = []
    for marker in raw:
        if any(abs(marker["t"] - kept["t"]) < 0.25 for kept in selected):
            continue
        selected.append(marker)
        if len(selected) >= max_markers:
            break
    return sorted(selected, key=lambda marker: marker["t"])


def build_clips(
    candidates: Sequence[Candidate],
    transcript: list[Segment],
    project_id: str,
    *,
    project_preset: str | None = None,
    project_settings: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Turn ranked candidates into clip rows."""
    project_settings = project_settings or {}
    preset = (project_preset or "podcast").strip().lower()
    render_mode = project_settings.get("renderMode") or (
        "shorts_facecam" if preset == "shorts_facecam"
        else "split_screen" if preset == "split_screen"
        else "gaming" if preset == "gaming"
        else "default"
    )
    default_caption = project_settings.get("captionPreset")
    if not default_caption:
        default_caption = (
            "creator" if preset == "shorts_facecam"
            else "split_center" if preset == "split_screen"
            else "hormozi" if preset == "podcast"
            else "bold"
        )

    preset_cycle = {
        "podcast": ("hormozi", "bold", "clean", "creator", "minimal"),
        "split_screen": ("split_center", "hormozi", "bold", "clean", "creator"),
        "gaming": ("bold", "hormozi", "clean", "creator", "minimal"),
        "shorts_facecam": ("creator", "bold", "hormozi", "clean", "karaoke"),
    }.get(preset, ("hormozi", "bold", "karaoke", "split_center", "creator"))

    results: list[dict[str, Any]] = []
    for index, candidate in enumerate(candidates):
        window = segments_for_window(transcript, candidate.start_sec, candidate.end_sec)
        end_sec = candidate.end_sec
        duration = round(end_sec - candidate.start_sec, 2)
        seed = stable_hash(f"{project_id}:{candidate.start_sec:.1f}:{candidate.end_sec:.1f}", 360)
        viral = int(getattr(candidate, "viral_score", 0) or round(candidate.score))
        caption_preset = preset_cycle[index % len(preset_cycle)] if index else default_caption

        results.append(
            {
                "id": new_id("clip"),
                "project_id": project_id,
                "title": candidate.title or f"Highlight {index + 1}",
                "hook": candidate.hook,
                "start_sec": round(candidate.start_sec, 2),
                "end_sec": round(end_sec, 2),
                "duration_sec": duration,
                "score": int(round(min(99, max(0, candidate.score)))),
                "viral_score": max(0, min(100, viral)),
                "aspect_ratio": "9:16",
                "status": "suggested",
                "poster_seed": seed,
                "transcript_json": json.dumps([segment.to_dict() for segment in window]),
                "caption_json": json.dumps(
                    {
                        "text": candidate.caption,
                        "presetId": caption_preset,
                        "position": (
                            "center" if render_mode == "shorts_facecam"
                            else "divider" if caption_preset == "split_center" or render_mode == "split_screen"
                            else None
                        ),
                        "keywordHighlight": True,
                    }
                ),
                "export_json": json.dumps(
                    {
                        "format": "mp4",
                        "resolution": "1080x1920",
                        "burnCaptions": True,
                        "renderMode": render_mode,
                        "shortsLayout": project_settings.get("shortsLayout") or "top_band",
                        "backgroundAssetId": project_settings.get("backgroundAssetId"),
                        "preview": False,
                        "watermark": False,
                        "lastExportedAt": None,
                    }
                ),
                "meta_json": json.dumps(
                    {
                        "viralScore": max(0, min(100, viral)),
                        "hookBanner": getattr(candidate, "hook_banner", "") or candidate.hook,
                        "keywords": getattr(candidate, "keywords", []) or [],
                        "hashtags": getattr(candidate, "hashtags", []) or [],
                        "description": getattr(candidate, "description", "") or candidate.hook,
                        "sfxMarkers": build_sfx_markers(candidate, window, project_settings),
                        "reason": candidate.components.get("reason", "") if isinstance(candidate.components, dict) else "",
                        "projectPreset": preset,
                        "renderMode": render_mode,
                    }
                ),
                "created_at": utcnow(),
            }
        )

    return results


def _persist_clips(
    session: Session, project: Project, clips: list[dict[str, Any]]
) -> list[Clip]:
    """Replace the project's clips with ``clips`` and return the ORM rows."""
    _clear_clips(session, project.id)

    created: list[Clip] = []
    for payload in clips:
        clip = Clip(**payload)
        session.add(clip)
        created.append(clip)

    session.commit()
    return created


# --- The pipeline -----------------------------------------------------------


def run_processing(
    session: Session,
    project_id: str,
    context: JobContext,
    min_duration: float | None = None,
    max_duration: float | None = None,
    target_count: int | None = None,
) -> dict[str, Any]:
    """Process one project end to end.

    Args:
        session: DB session, committed at each stage boundary.
        project_id: Project to process.
        context: Job context for progress reporting and cancellation.
        min_duration: Override the clip minimum window, in seconds.
        max_duration: Override the clip maximum window, in seconds.
        target_count: How many clips to produce.

    Returns:
        A summary dict: counts, language, word total, and the chosen provider.

    Raises:
        PipelineError: with a message suitable for showing to the user.
        CancelledError: when cancellation was requested.
    """
    settings: Settings = context.settings or get_settings()

    project = session.query(Project).filter(Project.id == project_id).first()
    if project is None:
        raise PipelineError("project not found")

    job = (
        session.query(Job)
        .filter(Job.id == context.job_id)
        .first()
    )

    source = _source_path(project, settings)
    if source is None or not source.exists():
        raise PipelineError("source media is missing. Re-upload the video.")

    tracker = StageTracker()

    # The Processing page polls the project row, not the in-memory job record.
    # Register a throttled listener so every meaningful transcript tick reaches
    # that row without turning a 100-minute job into 100-minute DB write storm.
    processing_meta: dict[str, Any] = {
        "startedAt": utcnow().isoformat(),
        "transcriptProgress": 0.0,
        "processedSec": 0.0,
        "wordCount": 0,
        "provider": "local",
        "model": settings.whisper_model,
        "fastMode": False,
    }
    last_persist_value = [-1.0]
    last_persist_time = [0.0]

    def persist_progress(stage: str | None, progress: float, force: bool = False) -> None:
        # The terminal report is emitted after finalization; applying it here
        # would resurrect the "processing" state we just cleared above.
        if stage is None or progress >= 100:
            return
        now = time.monotonic()
        if (
            not force
            and abs(progress - last_persist_value[0]) < 1.0
            and now - last_persist_time[0] < 1.5
        ):
            return
        last_persist_value[0] = progress
        last_persist_time[0] = now
        try:
            _persist_progress(session, project, job, tracker, stage, processing_meta)
        except Exception:  # pragma: no cover - progress must never kill a job
            logger.exception("could not persist progress for project %s", project_id)

    context.on_update(persist_progress)
    context.report(STAGE_KEYS[0], 0.0)

    # --- Stage 1: upload ----------------------------------------------------
    # The bytes are already on disk; this stage records that fact and accounts
    # for the slice of progress the frontend expects it to consume.
    tracker.advance("upload", 1.0)
    _apply_stage(session, project, job, tracker, "upload")
    context.report("upload", tracker.progress)
    context.check_cancelled()

    # --- Stage 2: audio -----------------------------------------------------
    tracker.start("audio")
    _apply_stage(session, project, job, tracker, "audio")
    context.check_cancelled()

    temp_audio = Path(tempfile.gettempdir()) / f"clipforge_audio_{project_id}.wav"
    try:
        # Probe first: this is where duration_sec becomes trustworthy, which the
        # trim bounds and the timeline both depend on.
        from ..storage import probe

        info = probe(source)
        if info.duration_sec > 0:
            project.duration_sec = info.duration_sec
        project.width = info.width
        project.height = info.height
        session.commit()

        project_settings = json.loads(project.settings_json or "{}")
        signature = _source_signature(project, source)
        cached_transcript: dict[str, Any] | None = None
        if (
            settings.analysis_cache_enabled
            and signature
            and project.source_signature == signature
            and project.transcript_json
        ):
            try:
                payload = json.loads(project.transcript_json)
            except Exception:
                payload = None
            if isinstance(payload, dict) and payload.get("signature") == signature:
                cached_transcript = payload

        if not info.has_audio and cached_transcript is None:
            raise PipelineError(
                "this file has no audio track, so there is nothing to transcribe. "
                "ClipForge works on spoken content."
            )

        # --- Stage 2/3: audio + transcript, cached first --------------------
        if cached_transcript is not None:
            tracker.advance("audio", 1.0)
            _apply_stage(session, project, job, tracker, "audio")
            context.report("audio", tracker.progress)

            tracker.start("transcript")
            segments = _segments_from_payload(cached_transcript.get("segments"))
            meta = dict(cached_transcript.get("meta") or {})
            meta.setdefault("wordCount", len(segments))
            meta.setdefault("language", cached_transcript.get("language") or "unknown")
            meta.setdefault("duration", project.duration_sec)
            processing_meta.update(
                {
                    "transcriptProgress": 100.0,
                    "processedSec": round(float(project.duration_sec or 0.0), 1),
                    "wordCount": int(meta.get("wordCount") or 0),
                    "provider": meta.get("provider") or "local",
                    "model": cached_transcript.get("model") or meta.get("model"),
                    "fastMode": bool(cached_transcript.get("fastMode") or meta.get("fastMode")),
                    "reusedTranscript": True,
                }
            )
            project.word_count = int(meta.get("wordCount") or 0)
            tracker.advance("transcript", 1.0)
            _apply_stage(session, project, job, tracker, "transcript")
            context.report("transcript", tracker.progress)
            logger.info(
                "project %s reused cached transcript (%d segments, %d words)",
                project_id,
                len(segments),
                project.word_count,
            )
        else:
            extract_audio(source, temp_audio, cancel=context.should_cancel)
            tracker.advance("audio", 1.0)
            _apply_stage(session, project, job, tracker, "audio")
            context.report("audio", tracker.progress)

            tracker.start("transcript")
            _apply_stage(session, project, job, tracker, "transcript")

            run_settings = settings
            transcription_hint = project_settings.get("transcriptionHint") or project_settings.get("transcription_hint")
            if transcription_hint:
                try:
                    run_settings = settings.model_copy(update={"transcription_hint": str(transcription_hint)})
                except Exception:
                    run_settings = settings

            quality = (
                project_settings.get("transcriptionQuality")
                or project_settings.get("transcription_quality")
            )
            plan = settings.transcription_plan(project.duration_sec, quality)
            processing_meta.update(
                {
                    "provider": plan["provider"],
                    "model": plan["model"],
                    "fastMode": plan["fastMode"],
                    "quality": plan["quality"],
                }
            )
            logger.info(
                "project %s transcription plan: model=%s beam=%s provider=%s fast=%s",
                project_id,
                plan["model"],
                plan["beamSize"],
                plan["provider"],
                plan["fastMode"],
            )

            reported = [0.0]

            def on_transcribed(fraction: float) -> None:
                frac = fraction
                if frac <= 0.0:
                    frac = min(0.05, reported[0] + 0.002)
                if frac < reported[0]:
                    frac = reported[0]
                if frac > 0.98:
                    frac = 0.98
                reported[0] = frac
                processing_meta["transcriptProgress"] = round(frac * 100, 1)
                processing_meta["processedSec"] = round(
                    frac * max(0.0, project.duration_sec or 0.0), 1
                )
                tracker.advance("transcript", frac)
                context.report("transcript", tracker.progress)

            try:
                on_transcribed(0.02)
            except Exception:
                pass

            segments, meta = transcribe(
                temp_audio,
                run_settings,
                on_progress=on_transcribed,
                cancel=context.should_cancel,
                plan=plan,
            )
            context.check_cancelled()

            project.word_count = int(meta["wordCount"])
            processing_meta.update(
                {
                    "transcriptProgress": 100.0,
                    "processedSec": round(float(project.duration_sec or 0.0), 1),
                    "wordCount": int(meta["wordCount"]),
                    "provider": meta.get("provider") or plan["provider"],
                }
            )
            tracker.advance("transcript", 1.0)
            _apply_stage(session, project, job, tracker, "transcript")
            persist_progress("transcript", tracker.progress, force=True)
            logger.info(
                "project %s transcript: %d segments, %d words, lang=%s",
                project_id,
                len(segments),
                meta["wordCount"],
                meta["language"],
            )

            if settings.analysis_cache_enabled and signature:
                project.source_signature = signature
                project.transcript_json = json.dumps(
                    {
                        "version": 1,
                        "signature": signature,
                        "model": plan["model"],
                        "fastMode": plan["fastMode"],
                        "segments": [segment.to_dict() for segment in segments],
                        "meta": meta,
                    }
                )
                session.commit()

        if not segments:
            logger.info("project %s has no speech; using signal-only highlights", project_id)
            processing_meta["noSpeech"] = True

        # --- Stage 4 prep: resilient, budgeted analysis ---------------------
        preset = (project.preset_id or "podcast").lower()
        analysis: dict[str, Any] = {}
        analysis_key = _analysis_cache_key(project, settings)
        cached_analysis: dict[str, Any] | None = None
        if settings.analysis_cache_enabled and project.analysis_json and project.source_signature == signature:
            try:
                payload = json.loads(project.analysis_json)
            except Exception:
                payload = None
            if (
                isinstance(payload, dict)
                and payload.get("signature") == signature
                and payload.get("key") == analysis_key
            ):
                cached_analysis = payload

        tracker.start("highlights")
        _apply_stage(session, project, job, tracker, "highlights")

        if cached_analysis is not None:
            analysis = dict(cached_analysis.get("analysis") or {})
            processing_meta["reusedAnalysis"] = True
            processing_meta["analysisStep"] = "Using cached analysis"
            tracker.advance("highlights", 0.62)
            context.report("highlights", tracker.progress)
            logger.info("project %s reused cached signal analysis", project_id)
        else:
            analysis["analysisDiagnostics"] = {"steps": []}
            skip_visual = _skip_visual_detectors(info, settings)

            def mark_skipped(name: str) -> None:
                processing_meta.setdefault("analysisDetectors", []).append(
                    {"name": name, "available": False, "reason": "skipped-heavy-source"}
                )

            if skip_visual and (
                settings.enable_scene_cut_detection or settings.enable_frame_motion_detection
            ):
                # Reflect the skipped frame scans in progress so the UI does not
                # look stuck between the audio and pacing steps.
                tracker.advance("highlights", 0.48)
                context.report("highlights", tracker.progress)

            executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="clipforge-analysis")
            try:
                if settings.enable_audio_spike_detection:
                    spikes = _run_analysis_step(
                        executor,
                        "audioSpikes",
                        "Scanning audio spikes",
                        lambda cancel: detect_audio_spikes(source, cancel=cancel),
                        context=context,
                        tracker=tracker,
                        processing_meta=processing_meta,
                        progress_fraction=0.12,
                    )
                    if spikes is not None:
                        analysis["audioSpikes"] = spikes

                if settings.enable_scene_cut_detection and preset in ("podcast", "gaming", "split_screen", "shorts_facecam") and not skip_visual:
                    cuts = _run_analysis_step(
                        executor,
                        "sceneCuts",
                        "Detecting scene changes",
                        lambda cancel: detect_scene_cuts(source, cancel=cancel),
                        context=context,
                        tracker=tracker,
                        processing_meta=processing_meta,
                        progress_fraction=0.24,
                    )
                    if cuts is not None:
                        analysis["sceneCuts"] = cuts
                elif settings.enable_scene_cut_detection and preset in ("podcast", "gaming", "split_screen", "shorts_facecam") and skip_visual:
                    mark_skipped("sceneCuts")

                if settings.enable_frame_motion_detection and not skip_visual:
                    motion = _run_analysis_step(
                        executor,
                        "motionPeaks",
                        "Mapping visual action",
                        lambda cancel: detect_frame_motion(
                            source,
                            sample_fps=settings.analysis_frame_motion_fps,
                            max_samples=settings.analysis_frame_motion_samples,
                            cancel=cancel,
                        ),
                        context=context,
                        tracker=tracker,
                        processing_meta=processing_meta,
                        progress_fraction=0.36,
                    )
                    if motion is not None:
                        analysis["motionPeaks"] = motion
                elif settings.enable_frame_motion_detection and skip_visual:
                    mark_skipped("motionPeaks")

                if settings.enable_dead_air_removal and preset in ("podcast", "gaming", "shorts_facecam"):
                    dead_air = _run_analysis_step(
                        executor,
                        "deadAirIntervals",
                        "Checking pacing",
                        lambda cancel: detect_dead_air_intervals(source, cancel=cancel),
                        context=context,
                        tracker=tracker,
                        processing_meta=processing_meta,
                        progress_fraction=0.48,
                    )
                    if dead_air is not None:
                        analysis["deadAirIntervals"] = dead_air

                # Face tracking is last: it is the most expensive detector and
                # gameplay footage without a facecam rarely benefits from it.
                if preset in ("podcast", "gaming", "shorts_facecam") and settings.enable_face_tracking and not skip_visual:
                    tracks = _run_analysis_step(
                        executor,
                        "faceTracks",
                        "Locating facecam",
                        lambda cancel: detect_face_tracks(
                            source,
                            sample_fps=settings.face_tracking_sample_fps,
                            max_samples=settings.face_tracking_max_samples,
                            cancel=cancel,
                        ),
                        context=context,
                        tracker=tracker,
                        processing_meta=processing_meta,
                        progress_fraction=0.6,
                    )
                    if tracks is not None:
                        analysis["faceTracks"] = tracks
                        if preset == "gaming":
                            facecam_box = suggest_facecam_box(tracks)
                            if facecam_box:
                                analysis["facecamBoxSuggestion"] = facecam_box
                        if preset == "shorts_facecam":
                            analysis["shortsLayoutSuggestion"] = suggest_shorts_layout(tracks)
                elif preset in ("podcast", "gaming", "shorts_facecam") and settings.enable_face_tracking and skip_visual:
                    mark_skipped("faceTracks")
                    if preset == "shorts_facecam":
                        analysis["shortsLayoutSuggestion"] = suggest_shorts_layout([])
            finally:
                executor.shutdown(wait=False, cancel_futures=True)

        analysis["analysisDiagnostics"] = {
            "steps": processing_meta.get("analysisDetectors") or []
        }
        user_analysis = {k: v for k, v in analysis.items() if k != "analysisDiagnostics"}
        if user_analysis:
            project_settings.update(user_analysis)
            project.settings_json = json.dumps(project_settings)
        if settings.analysis_cache_enabled and signature:
            project.source_signature = signature
            project.analysis_json = json.dumps(
                {
                    "version": 1,
                    "signature": signature,
                    "key": analysis_key,
                    "analysis": analysis,
                }
            )
        session.commit()

        # --- Stage 4: highlights -------------------------------------------
        signal_kwargs = {
            "audio_spikes": analysis.get("audioSpikes"),
            "scene_cuts": analysis.get("sceneCuts"),
            "face_tracks": analysis.get("faceTracks"),
            "motion_peaks": analysis.get("motionPeaks"),
            "dead_air_intervals": analysis.get("deadAirIntervals"),
        }
        tracker.advance("highlights", 0.78)
        context.report("highlights", tracker.progress)
        candidates = top_candidates(
            segments,
            settings,
            count=settings.shortlist_size,
            min_duration=min_duration,
            max_duration=max_duration,
            audio_spikes=signal_kwargs["audio_spikes"],
            scene_cuts=signal_kwargs["scene_cuts"],
            face_tracks=signal_kwargs["face_tracks"],
            motion_peaks=signal_kwargs["motion_peaks"],
        )
        if not candidates:
            # No usable transcript windows: fall back to action/audio signals.
            candidates = signal_only_candidates(
                project.duration_sec or float(meta.get("duration") or 0.0),
                settings,
                count=settings.shortlist_size,
                min_duration=min_duration,
                max_duration=max_duration,
                **signal_kwargs,
            )
        context.check_cancelled()

        if not candidates:
            raise PipelineError(
                "could not find a clip-worthy moment. The transcript may be too "
                "short, or try a wider duration range."
            )

        # Only the shortlist goes to the LLM. Without a key this is a no-op that
        # returns the same list, so the heuristic result is what gets used.
        # Silent clips have no text to judge, so skip the text-only ranker.
        tracker.advance("highlights", 0.9)
        context.report("highlights", tracker.progress)
        ranked = (
            rank_candidates(candidates, settings, max_clips=target_count or settings.default_clip_count)
            if segments
            else candidates
        )
        ranked = ranked[: (target_count or settings.default_clip_count)]
        context.check_cancelled()

        tracker.advance("highlights", 1.0)
        _apply_stage(session, project, job, tracker, "highlights")
        context.report("highlights", tracker.progress)

        # --- Stage 5: prepare ----------------------------------------------
        tracker.start("prepare")
        _apply_stage(session, project, job, tracker, "prepare")

        payloads = build_clips(
            ranked,
            segments,
            project_id,
            project_preset=project.preset_id,
            project_settings=project_settings,
        )
        for payload in payloads:
            meta_json = json.loads(payload.get("meta_json") or "{}")
            for k in (
                "faceTracks",
                "audioSpikes",
                "sceneCuts",
                "deadAirIntervals",
                "facecamBoxSuggestion",
                "shortsLayoutSuggestion",
            ):
                if k in project_settings:
                    meta_json[k] = project_settings[k]
            # Best-effort SFX hooks from spikes/keywords for downstream editors.
            spikes = meta_json.get("audioSpikes") or []
            if isinstance(spikes, list) and spikes:
                meta_json.setdefault("sfxMarkers", [{"t": s.get("t"), "type": "impact"} for s in spikes[:12] if isinstance(s, dict)])
            if preset == "gaming":
                export_json = json.loads(payload.get("export_json") or "{}")
                suggested = meta_json.get("facecamBoxSuggestion")
                if isinstance(suggested, dict) and not export_json.get("facecamBox"):
                    export_json["facecamBox"] = suggested
                    export_json["facecamEnabled"] = bool(export_json.get("facecamEnabled") or False)
                    payload["export_json"] = json.dumps(export_json)
            if preset == "shorts_facecam":
                export_json = json.loads(payload.get("export_json") or "{}")
                export_json["renderMode"] = "shorts_facecam"
                export_json["shortsLayout"] = project_settings.get("shortsLayout") or "top_band"
                export_json.setdefault("autoZoom", True)
                export_json.setdefault("deadAirRemoval", True)
                export_json.setdefault("sfxEnabled", True)
                payload["export_json"] = json.dumps(export_json)
            payload["meta_json"] = json.dumps(meta_json)
        _persist_clips(session, project, payloads)

    except CancelledError:
        project.status = "cancelled"
        project.error = None
        project.current_stage = None
        if job is not None:
            job.status = "cancelled"
        session.commit()
        raise
    except PipelineError as exc:
        # A handled pipeline failure (missing media, no highlight window, ...) is
        # still a terminal state for the UI. Committing without setting it left
        # the project "processing" forever while only the in-memory job knew it
        # had failed.
        session.rollback()
        project = session.query(Project).filter(Project.id == project_id).first()
        if project is not None:
            project.status = "failed"
            project.error = str(exc)
            project.updated_at = utcnow()
        job = session.query(Job).filter(Job.id == context.job_id).first()
        if job is not None:
            job.status = "failed"
            job.error = str(exc)
            job.updated_at = utcnow()
        session.commit()
        raise
    except Exception as exc:
        session.rollback()
        project = session.query(Project).filter(Project.id == project_id).first()
        if project is not None:
            project.status = "failed"
            project.error = str(exc)
            project.updated_at = utcnow()
        if job is not None:
            job.status = "failed"
            job.error = str(exc)
        session.commit()
        raise PipelineError(str(exc)) from exc
    finally:
        temp_audio.unlink(missing_ok=True)

    tracker.finish()
    processing_meta["status"] = "complete"
    processing_meta["analysisStep"] = None
    project = session.query(Project).filter(Project.id == project_id).first()
    if project is not None:
        project.status = "ready"
        project.progress = 100.0
        project.current_stage = None
        project.stages_json = _stage_payload(tracker)
        project.error = None
        project.updated_at = utcnow()
        current = json.loads(project.settings_json or "{}")
        current["_processing"] = processing_meta
        project.settings_json = json.dumps(current)
    if job is not None:
        job.status = "complete"
        job.progress = 100.0
    session.commit()

    context.report(None, 100.0)

    return {
        "projectId": project_id,
        "clipCount": len(payloads),
        "wordCount": meta["wordCount"],
        "language": meta["language"],
        "durationSec": project.duration_sec if project else 0.0,
        "llmProvider": settings.llm_provider(),
    }


def regenerate_clips(
    session: Session,
    project_id: str,
    context: JobContext,
    min_duration: float | None = None,
    max_duration: float | None = None,
    target_count: int | None = None,
) -> dict[str, Any]:
    """Re-run highlight detection, reusing the cached transcript when valid.

    ``run_processing`` checks the source fingerprint before transcribing, so a
    regenerate on an unchanged upload only re-runs scoring and clip building.
    """
    settings: Settings = context.settings or get_settings()

    project = session.query(Project).filter(Project.id == project_id).first()
    if project is None:
        raise PipelineError("project not found")

    # Detection only needs the transcript, and a fresh run is more predictable
    # than reusing a possibly-stale cached one.
    return run_processing(
        session,
        project_id,
        context,
        min_duration=min_duration,
        max_duration=max_duration,
        target_count=target_count,
    )


# --- Recovery ---------------------------------------------------------------


def recover_interrupted(session: Session) -> int:
    """Mark jobs left running by a previous process as failed.

    Called on startup. Without this, a crash mid-transcription leaves a project
    pinned at ``processing`` with nothing running, and the UI waits forever.

    Returns how many jobs were recovered.
    """
    stale = (
        session.query(Job).filter(Job.status.in_(["queued", "running"])).all()
    )
    if not stale:
        return 0

    for job in stale:
        job.status = "failed"
        job.error = (
            "Interrupted by a server restart. Retry resumes from cached "
            "transcript and analysis when available."
        )
        job.updated_at = utcnow()

        project = session.query(Project).filter(Project.id == job.project_id).first()
        if project is not None and project.status == "processing":
            project.status = "failed"
            project.error = job.error
            project.updated_at = utcnow()

    session.commit()
    logger.info("recovered %d interrupted jobs", len(stale))
    return len(stale)


def _source_path(project: Project, settings: Settings) -> Path | None:
    """Resolve a project's media file, or None when it is not on disk."""
    if not project.asset_path:
        return None

    from ..storage import safe_join

    candidate = safe_join(settings.data_dir, project.asset_path)
    return candidate if candidate.exists() else None