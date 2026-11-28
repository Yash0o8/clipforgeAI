"""Resilient analysis, signal scoring and cache round-trip regressions."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

from app.config import Settings
from app.pipeline.runner import _run_analysis_step, _segments_from_payload, _skip_visual_detectors
from app.pipeline.score import signal_only_candidates
from app.utils import Segment, StageTracker, WordTiming


class FakeContext:
    """Minimal JobContext surface used by the analysis step helper."""

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or Settings(analysis_timeout_sec=1.0)
        self.reports: list[tuple[str | None, float]] = []

    def should_cancel(self) -> bool:
        return False

    def report(self, stage: str | None, progress: float) -> None:
        self.reports.append((stage, progress))


def test_failing_detector_does_not_block_later_detectors():
    context = FakeContext()
    tracker = StageTracker()
    processing_meta: dict = {}
    executor = ThreadPoolExecutor(max_workers=2)

    def explode(cancel):  # pragma: no cover - intentionally called once
        raise RuntimeError("optional package broken")

    try:
        spikes = _run_analysis_step(
            executor,
            "audioSpikes",
            "Scanning audio spikes",
            explode,
            context=context,
            tracker=tracker,
            processing_meta=processing_meta,
            progress_fraction=0.12,
        )
        cuts = _run_analysis_step(
            executor,
            "sceneCuts",
            "Detecting scene changes",
            lambda cancel: [12.0, 48.0],
            context=context,
            tracker=tracker,
            processing_meta=processing_meta,
            progress_fraction=0.24,
        )
    finally:
        executor.shutdown(wait=False, cancel_futures=True)

    assert spikes is None
    assert cuts == [12.0, 48.0]
    assert processing_meta["analysisDetectors"] == [
        {"name": "audioSpikes", "available": False},
        {"name": "sceneCuts", "available": True},
    ]
    assert context.reports
    assert tracker.done["highlights"] >= 0.24


def test_detector_timeout_signals_cooperative_cancel():
    context = FakeContext(Settings(analysis_timeout_sec=1.0))
    tracker = StageTracker()
    processing_meta: dict = {}
    executor = ThreadPoolExecutor(max_workers=2)
    started = SimpleNamespace(value=False)

    def slow(cancel):
        started.value = True
        while not cancel():
            pass
        return "stopped"

    try:
        result = _run_analysis_step(
            executor,
            "faceTracks",
            "Locating facecam",
            slow,
            context=context,
            tracker=tracker,
            processing_meta=processing_meta,
            progress_fraction=0.6,
        )
    finally:
        executor.shutdown(wait=False, cancel_futures=True)

    assert started.value is True
    assert result is None
    assert processing_meta["analysisDetectors"][0]["available"] is False


def test_visual_detectors_are_skipped_for_heavy_av1_sources():
    settings = Settings(
        analysis_skip_visual_above_pixels=1920 * 1080,
        analysis_slow_video_codecs="av1,vp9",
    )

    heavy = SimpleNamespace(width=3840, height=2160, video_codec="av1")
    small = SimpleNamespace(width=1280, height=720, video_codec="av1")
    fast_codec = SimpleNamespace(width=3840, height=2160, video_codec="h264")

    assert _skip_visual_detectors(heavy, settings) is True
    assert _skip_visual_detectors(small, settings) is False
    assert _skip_visual_detectors(fast_codec, settings) is False


def test_signal_only_scorer_uses_motion_and_dead_air_penalty():
    settings = Settings(clip_min_duration=5, clip_max_duration=30, clip_target_duration=15)
    candidates = signal_only_candidates(
        150,
        settings,
        audio_spikes=[{"t": 12.0, "strength": 0.9}],
        motion_peaks=[{"t": 92.0, "strength": 31.0}],
        dead_air_intervals=[{"startSec": 0.0, "endSec": 150.0}],
    )

    assert len(candidates) == 2
    assert any(candidate.title.startswith("Audio spike") for candidate in candidates)
    assert any(candidate.title.startswith("Visual action") for candidate in candidates)
    assert all(0 <= candidate.score <= 100 for candidate in candidates)
    assert candidates == sorted(candidates, key=lambda item: item.score, reverse=True)


def test_cached_transcript_round_trip_keeps_word_timings():
    segment = Segment(
        start_sec=1.25,
        end_sec=4.75,
        text="nice shot",
        speaker="player",
        words=[
            WordTiming(1.25, 2.0, "nice"),
            WordTiming(2.1, 4.75, "shot"),
        ],
    )

    restored = _segments_from_payload([segment.to_dict()])

    assert len(restored) == 1
    assert restored[0].text == segment.text
    assert restored[0].speaker == segment.speaker
    assert [word.text for word in restored[0].words] == ["nice", "shot"]
