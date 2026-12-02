import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Captions,
  Check,
  CircleAlert,
  Copy,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { Button, IconButton } from '../common/Button.jsx';
import { Panel, PanelHeader } from '../common/Panel.jsx';
import { TextField, TextArea } from '../common/TextField.jsx';
import { SegmentedControl } from '../common/SegmentedControl.jsx';
import { EmptyState } from '../common/EmptyState.jsx';
import { Badge } from '../common/Badge.jsx';
import { ProgressBar } from '../common/ProgressBar.jsx';
import { ConfirmDialog } from '../common/Modal.jsx';
import { ClipPreview } from './ClipPreview.jsx';
import { ClipTimeline } from './ClipTimeline.jsx';
import { CaptionEditor } from './CaptionEditor.jsx';
import { ExportSettings } from './ExportSettings.jsx';
import { useClipEditor, DEFAULT_EXPORT_SETTINGS } from '../../hooks/useClips.js';
import { useApp } from '../../hooks/useApp.js';
import { useBilling } from '../../hooks/useBilling.js';
import { useToast } from '../../hooks/useToast.js';
import { formatClock } from '../../utils/formatDuration.js';
import { downloadCaptions, downloadClipManifest, downloadTranscript } from '../../utils/download.js';
import { ASPECT_RATIOS, ASPECT_RATIO_MAP } from '../../utils/constants.js';
import * as clipService from '../../services/clipService.js';
import { getDeviceId } from '../../services/billingService.js';
import { resolveUrl, downloadFile, sleep } from '../../services/api.js';

/** How often to ask the worker how the render is doing. */
const EXPORT_POLL_MS = 900;
/** Give up after repeated transient poll failures instead of spinning forever. */
const MAX_EXPORT_POLL_FAILURES = 8;

const PREVIEW_RESOLUTIONS = {
  '9:16': '480x854',
  '1:1': '480x480',
  '16:9': '854x480',
};
const HD_RESOLUTIONS = {
  '9:16': '1080x1920',
  '1:1': '1080x1080',
  '16:9': '1920x1080',
};

/** Keeps a manual resolution choice only when it still matches the frame shape. */
function matchingResolution(aspectRatio, requested, preview) {
  const fallback = (preview ? PREVIEW_RESOLUTIONS : HD_RESOLUTIONS)[aspectRatio]
    ?? (preview ? PREVIEW_RESOLUTIONS : HD_RESOLUTIONS)['9:16'];
  const match = /^(\d+)x(\d+)$/.exec(String(requested ?? ''));
  if (!match) return fallback;
  const width = Number(match[1]);
  const height = Number(match[2]);
  const expected = ASPECT_RATIO_MAP[aspectRatio] ?? ASPECT_RATIO_MAP['9:16'];
  const wantedRatio = width / height;
  const actualRatio = expected.width / expected.height;
  return Math.abs(wantedRatio - actualRatio) < 0.02 ? `${width}x${height}` : fallback;
}

/**
 * Render-output fields that deliberately do not change the content shown in the
 * preview frame. Preview renders are lower resolution and watermarked; a HD
 * render of the same draft is visually the same frame.
 */
const OUTPUT_ONLY_EXPORT_KEYS = [
  'format',
  'resolution',
  'frameRate',
  'preview',
  'captionOnly',
  'lastExportedAt',
];

/**
 * Apply the watermark/preview rules the export route enforces. Both the job and
 * the preview gate must fingerprint the same effective settings.
 */
function renderSignatureSource(source, { preview = false, forceWatermark = false } = {}) {
  if (!source) return source;
  const exported = { ...DEFAULT_EXPORT_SETTINGS, ...(source.export ?? {}) };
  return {
    ...source,
    export: {
      ...exported,
      watermark: Boolean(preview || forceWatermark || exported.watermark),
    },
  };
}

/** Fingerprint of the fields that actually change the rendered frame. */
function renderSignature(source) {
  if (!source) return '';
  // The persisted clip may hold a partial export object while the draft merges
  // defaults in; normalise both sides so a restored render still matches.
  const exported = { ...DEFAULT_EXPORT_SETTINGS, ...(source.export ?? {}) };
  for (const key of OUTPUT_ONLY_EXPORT_KEYS) delete exported[key];
  return JSON.stringify([
    source.startSec,
    source.endSec,
    source.aspectRatio,
    source.caption,
    exported,
    source.hookBanner ?? source.hook ?? '',
  ]);
}

/** Transcript rows, clickable to jump the playhead to that line. */
function TranscriptPanel({ transcript, currentTime, onSeek, clipStartSec, clipEndSec }) {
  if (!transcript?.length) {
    return (
      <p className="px-4 pb-4 text-[12.5px] text-faint sm:px-5 sm:pb-5">
        No transcript is attached to this clip yet.
      </p>
    );
  }

  return (
    <ol className="max-h-64 space-y-0.5 overflow-y-auto px-2 pb-3 scrollbar-thin">
      {transcript.map((segment, index) => {
        const active = currentTime >= segment.startSec && currentTime < segment.endSec;
        const outside =
          Number.isFinite(clipStartSec) && Number.isFinite(clipEndSec)
            ? segment.startSec < clipStartSec || segment.startSec >= clipEndSec
            : false;
        return (
          <li key={`${segment.startSec}-${index}`}>
            <button
              type="button"
              onClick={() => onSeek(segment.startSec)}
              aria-current={active ? 'true' : undefined}
              title={outside ? 'Outside this clip — jumps to the nearest clip edge' : undefined}
              className={`flex w-full gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-ink-850 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-amber-300 ${
                active ? 'bg-brand-500/10' : outside ? 'opacity-55' : ''
              }`}
            >
              <span
                className={`tabular shrink-0 pt-px text-[11px] ${active ? 'text-brand-300' : 'text-faint'}`}
              >
                {formatClock(segment.startSec)}
              </span>
              <span
                className={`text-[12.5px] leading-relaxed ${active ? 'text-primary' : 'text-secondary'}`}
              >
                {segment.text}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The clip editing workspace.
 *
 * Owns its own state through `useClipEditor`, which seeds a draft from the
 * stored clip. The caller must pass `key={clipId}` so switching clips remounts
 * with a clean draft.
 *
 * Layout: preview + transport in the centre, controls on the left, captions and
 * export on the right. Everything stays visible at once because comparing the
 * frame against the trim handles is the whole task.
 */
export function ClipEditor({ clipId }) {
  const toast = useToast();
  const navigate = useNavigate();
  const { setClipStatus, discardClip, patchClip, trackExport, patchExport, settings, capabilities } = useApp();
  const { account } = useBilling();
  const watermarkRequired = Boolean(account?.entitlements?.watermarkRequired);

  const {
    clip,
    project,
    draft,
    preset,
    bounds,
    isDirty,
    canExport,
    revert,
    save,
    setTrim,
    setTitle,
    setAspectRatio,
    setCaptionText,
    setCaptionPreset,
    setCaptionPosition,
    setCaptionSegments,
    setCaptionSettings,
    setExportSettings,
    setMeta,
  } = useClipEditor(clipId);

  const [isPlaying, setIsPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(draft?.startSec ?? 0);
  // Object token so seeking to the same timestamp twice still reaches <video>.
  const [scrubTarget, setScrubTarget] = useState(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [showMarkers, setShowMarkers] = useState(true);
  const [snapToMarkers, setSnapToMarkers] = useState(false);
  const [showCaptions, setShowCaptions] = useState(
    Boolean(settings.preferences?.showCaptionsDefault ?? true)
  );

  /**
   * Render job state.
   *
   * `status` mirrors the server's own job resource so the button, the bar and
   * the download link can never disagree about what happened.
   */
  const [job, setJob] = useState(null);
  const [previewJob, setPreviewJob] = useState(null);
  const [previewSignature, setPreviewSignature] = useState('');
  const [isExporting, setIsExporting] = useState(false);
  const [activeJobKind, setActiveJobKind] = useState(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [exportHistoryError, setExportHistoryError] = useState(null);
  const [exportHistoryReady, setExportHistoryReady] = useState(false);
  const [vaultError, setVaultError] = useState(null);
  const [vaultItems, setVaultItems] = useState([]);
  const [vaultCategory, setVaultCategory] = useState('all');
  const abortExportRef = useRef(null);
  // Auto-applied exact previews are attempted once per composition. A failed
  // preview keeps the fast draft view and can be retried explicitly.
  const autoPreviewAttemptsRef = useRef(new Set());
  const queueRenderRef = useRef(null);
  // Completion callbacks outlive the render that started them; read the newest
  // clip/draft state so a late job cannot overwrite edits made in the meantime.
  const latestClipRef = useRef(clip);
  const latestDirtyRef = useRef(isDirty);
  useEffect(() => {
    latestClipRef.current = clip;
    latestDirtyRef.current = isDirty;
  }, [clip, isDirty]);

  // Never leave a render poll running after the editor unmounts.
  useEffect(() => () => abortExportRef.current?.abort(), []);

  useEffect(() => {
    let cancelled = false;
    clipService.listVault().then((items) => {
      if (!cancelled) {
        setVaultItems(Array.isArray(items) ? items : []);
        setVaultError(null);
      }
    }).catch((error) => {
      if (!cancelled) setVaultError(error?.message ?? 'Vault assets could not be loaded.');
    });
    return () => { cancelled = true; };
  }, []);

  /** Instantly try another vault loop without re-running analysis. */
  const shuffleBackground = useCallback(() => {
    if (!vaultItems.length) return;
    const current = draft?.export?.backgroundAssetId;
    const choices = vaultItems.filter((item) => item.id !== current);
    const pool = choices.length ? choices : vaultItems;
    const next = pool[Math.floor(Math.random() * pool.length)];
    setExportSettings({ renderMode: 'split_screen', backgroundAssetId: next.id });
  }, [draft?.export?.backgroundAssetId, setExportSettings, vaultItems]);

  const vaultCategories = useMemo(
    () => Array.from(new Set(vaultItems.map((item) => item.category).filter(Boolean))).sort(),
    [vaultItems],
  );
  const shownVaultItems = useMemo(
    () => (vaultCategory === 'all' ? vaultItems : vaultItems.filter((item) => item.category === vaultCategory)),
    [vaultCategory, vaultItems],
  );

  /**
   * Adopt a render that already finished in an earlier session.
   *
   * Without this, `job` stays null on reload and the preview silently falls back
   * to the full source, so a completed export would never be shown.
   */
  useEffect(() => {
    const ownerProjectId = project?.id;
    if (!clipId || !ownerProjectId || job) return undefined;

    const controller = new AbortController();
    const { signal } = controller;

    // Scoping the request to the project keeps the lookup cheap; without it the
    // server returns every render this server has ever produced.
    clipService
      .listExports({ projectId: ownerProjectId, signal })
      .then((jobs) => {
        if (signal.aborted) return;
        setExportHistoryError(null);
        // Newest first: the first match drives status, while the first ready
        // match is the only one safe to use as a preview source.
        const latest = jobs.find((item) => item.clipId === clipId);
        const ready = jobs.find(
          (item) =>
            item.clipId === clipId &&
            item.status === 'complete' &&
            Boolean(item.streamUrl ?? item.url)
        );
        // Prefer a live job, then the newest downloadable render. A stale failed
        // attempt must not hide an older render that still matches the clip.
        const active =
          jobs.find((item) => item.clipId === clipId && ['queued', 'rendering'].includes(item.status))
          ?? ready
          ?? latest;
        if (active) {
          const key = active.jobId ?? active.id;
          setJob({ ...active, jobId: key });
          patchExport(key, { ...active, id: key });
        }
        if (ready) {
          const key = ready.jobId ?? ready.id;
          setPreviewJob({ ...ready, jobId: key });
          setPreviewSignature(
            renderSignature(
              renderSignatureSource(clip, {
                preview: Boolean(ready.preview),
                forceWatermark: watermarkRequired,
              })
            )
          );
        }
      })
      .catch((error) => {
        if (!signal.aborted) {
          setExportHistoryError(error?.message ?? 'Render history could not be loaded.');
        }
      })
      .finally(() => {
        if (!signal.aborted) setExportHistoryReady(true);
      });

    return () => controller.abort();
  }, [clipId, project?.id, job, patchExport, clip, watermarkRequired]);

  /**
   * Which file the preview should play.
   *
   * A completed render is the better source — it is already trimmed, captioned
   * and at the clip's aspect ratio — so it wins whenever one exists. The
   * `streamUrl` is the tokenless inline endpoint: `<video>` cannot attach an
   * Authorization header or fetch a token first, so the tokenised download link
   * is unusable here and would 403.
   */
  // Only show a render when it was produced from the exact settings currently
  // in the draft. Any edit falls back to the live source automatically.
  const expectedRender = renderSignatureSource(draft, {
    preview: Boolean(previewJob?.preview),
    forceWatermark: watermarkRequired,
  });
  const isRenderReady =
    previewJob?.status === 'complete' &&
    Boolean(previewJob?.streamUrl ?? previewJob?.url) &&
    previewSignature === renderSignature(expectedRender);
  // The preview render always carries the preview watermark, so this is the
  // fingerprint an auto-generated exact preview must reproduce.
  const exactPreviewSignature = useMemo(
    () =>
      renderSignature(
        renderSignatureSource(draft, { preview: true, forceWatermark: watermarkRequired })
      ),
    [draft, watermarkRequired]
  );
  const sourceUrl = isRenderReady
    ? resolveUrl(previewJob.streamUrl ?? previewJob.url)
    : (project?.objectUrl ? resolveUrl(project.objectUrl) : null);

  const durationSec = (draft?.endSec ?? 0) - (draft?.startSec ?? 0);
  const isExactPreviewRendering = isExporting && Boolean(job?.preview);

  // Hoisted so the callbacks below depend on plain values rather than on
  // optional chains the compiler cannot narrow inside a closure.
  const draftStart = draft?.startSec ?? 0;
  const draftEnd = draft?.endSec ?? 0;

  const seek = useCallback(
    (seconds) => {
      const clamped = Math.min(Math.max(seconds, draftStart), draftEnd);
      setPlayhead(clamped);
      setScrubTarget((current) => ({ time: clamped, seq: (current?.seq ?? 0) + 1 }));
    },
    [draftStart, draftEnd]
  );

  /** Jump the playhead by `delta`, clamped to the trim window. */
  const nudge = useCallback(
    (delta) => {
      setPlayhead((current) => {
        const next = Math.min(Math.max(current + delta, draftStart), draftEnd);
        setScrubTarget((token) => ({ time: next, seq: (token?.seq ?? 0) + 1 }));
        return next;
      });
    },
    [draftStart, draftEnd]
  );

  const timelineMarkers = useMemo(() => {
    if (!showMarkers || !draft) return [];
    const meta = draft.meta || clip?.meta || {};
    const markers = [];
    for (const s of (meta.audioSpikes || []).slice(0, 120)) {
      const t = Number(s?.t);
      if (Number.isFinite(t)) markers.push({ type: 'spike', t, label: 'Audio spike' });
    }
    for (const tRaw of (meta.sceneCuts || []).slice(0, 120)) {
      const t = Number(tRaw);
      if (Number.isFinite(t)) markers.push({ type: 'scene', t, label: 'Scene cut' });
    }
    for (const d of (meta.deadAirIntervals || []).slice(0, 60)) {
      const start = Number(d?.startSec ?? d?.start);
      const end = Number(d?.endSec ?? d?.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        markers.push({ type: 'dead', t: start, end, label: 'Dead air' });
      }
    }
    for (const s of (meta.sfxMarkers || []).slice(0, 60)) {
      const t = Number(s?.t);
      if (Number.isFinite(t)) markers.push({ type: 'sfx', t, label: s?.kind ? `SFX: ${s.kind}` : 'SFX marker' });
    }
    // Several analysers can report the same instant; avoid inflating the count
    // and jumping to the identical point twice.
    const seen = new Set();
    return markers.filter((marker) => {
      const key = `${marker.type}:${Number(marker.t).toFixed(2)}:${marker.end ? Number(marker.end).toFixed(2) : ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [showMarkers, draft, clip]);

  const jumpToNextMarker = useCallback(() => {
    const start = draft?.startSec ?? 0;
    const end = draft?.endSec ?? start;
    const candidates = timelineMarkers
      .map((m) => Number(m.t))
      .filter((t) => Number.isFinite(t) && t >= start && t <= end && t > playhead + 0.2)
      .sort((a, b) => a - b);
    if (candidates.length) {
      seek(candidates[0]);
      return;
    }
    // Wrap to first marker in the selected clip window.
    const wrap = timelineMarkers
      .map((m) => Number(m.t))
      .filter((t) => Number.isFinite(t) && t >= start && t <= end)
      .sort((a, b) => a - b);
    if (wrap.length) seek(wrap[0]);
  }, [draft, timelineMarkers, playhead, seek]);

  const onSave = useCallback(async () => {
    try {
      const saved = await save();
      if (!saved) return;
      // Preserve the creator's position when only text/style changed.
      setPlayhead((current) => Math.min(Math.max(current, saved.startSec), saved.endSec));
      setIsPlaying(false);
      toast.success('Clip saved', { body: saved.title });
    } catch (error) {
      toast.error('Could not save the clip', { body: error?.message ?? 'Please try again.' });
    }
  }, [save, toast]);

  const onDiscard = () => {
    revert();
    // `draft` here is pre-revert; the persisted clip is the restored truth.
    setPlayhead(clip?.startSec ?? 0);
    setIsPlaying(false);
    toast.info('Changes discarded');
  };

  const onTogglePlay = useCallback(() => {
    if (!sourceUrl) return;
    setIsPlaying((value) => !value);
  }, [sourceUrl]);

  /**
   * Editing shortcuts stay live after a toolbar click, but never steal keys
   * from text entry or from a control that owns that key (Space on buttons,
   * arrows on sliders). Ctrl/Cmd+S saves the draft.
   */
  useEffect(() => {
    const onKeyDown = (event) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === 's') {
        event.preventDefault();
        if (isDirty) onSave();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || confirmDiscard) return;

      const target = event.target;
      if (
        target?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"]')
      ) {
        return;
      }
      const ownsActivation = target?.closest?.('button, a, label, [role="radio"], [role="switch"]');
      const ownsArrows = target?.closest?.('[role="slider"]');

      switch (event.key) {
        case ' ':
          if (ownsActivation || !sourceUrl) return;
          setIsPlaying((value) => !value);
          break;
        case 'ArrowLeft':
          if (ownsArrows) return;
          nudge(event.shiftKey ? -5 : -1);
          break;
        case 'ArrowRight':
          if (ownsArrows) return;
          nudge(event.shiftKey ? 5 : 1);
          break;
        case 'i':
        case 'I':
          setTrim('start', playhead);
          break;
        case 'o':
        case 'O':
          setTrim('end', playhead);
          break;
        case 'm':
        case 'M':
          jumpToNextMarker();
          break;
        default:
          return;
      }
      event.preventDefault();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDiscard, isDirty, jumpToNextMarker, nudge, onSave, playhead, setTrim, sourceUrl]);

  // Browser-level guard for reload/close while edits are unsaved.
  useEffect(() => {
    if (!isDirty) return undefined;
    const warn = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isDirty]);

  /** Poll the render job until it finishes, fails or is cancelled. */
  const watchExport = useCallback(
    async (jobId, savedClip, submittedSignature) => {
      const controller = new AbortController();
      abortExportRef.current = controller;
      const { signal } = controller;
      setIsExporting(true);
      let failures = 0;

      try {
        for (;;) {
          await sleep(EXPORT_POLL_MS, signal);

          let fresh;
          try {
            fresh = await clipService.getExportJob(jobId, { signal });
            failures = 0;
          } catch (error) {
            if (signal.aborted) throw error;
            failures += 1;
            if (failures >= MAX_EXPORT_POLL_FAILURES) {
              // Keep the job actionable instead of stranding it at `rendering`
              // with no cancel or retry control.
              setJob((current) => ({ ...current, status: 'status-unknown' }));
              toast.error('Render status is unavailable', {
                body: 'Use Retry status, or check the Exports page in a moment.',
              });
              return;
            }
            continue;
          }

          const key = fresh.jobId ?? fresh.id ?? jobId;
          const normalized = { ...fresh, id: key, jobId: key };
          setJob((current) => ({ ...current, ...normalized }));
          patchExport(key, normalized);

          if (fresh.status === 'complete') {
            const currentClip = latestClipRef.current ?? savedClip;
            setPreviewJob(normalized);
            // Fingerprint the clip that was actually submitted. If the creator
            // edited while the worker was busy, the preview must stay in draft
            // mode instead of claiming an already-stale render matches.
            setPreviewSignature(
              submittedSignature ||
                renderSignature(
                  renderSignatureSource(savedClip ?? currentClip, {
                    preview: Boolean(normalized.preview),
                    forceWatermark: watermarkRequired,
                  })
                )
            );
            // Do not force a status or settings over edits the creator made
            // while the worker was busy.
            if (!latestDirtyRef.current && currentClip.status !== 'exported') {
              setClipStatus([clipId], 'exported');
            }
            // Local-only reconciliation; the server already owns the timestamp.
            patchClip(clipId, {
              export: { ...(currentClip.export ?? {}), lastExportedAt: fresh.completedAt ?? null },
            }, { persist: false });
            toast.success('Render complete', {
              body: `${currentClip.title ?? savedClip.title ?? 'Clip'} is ready to download.`,
            });
            return;
          }

          if (['failed', 'cancelled', 'pending_backend'].includes(fresh.status)) {
            if (fresh.status === 'failed') {
              toast.error('Render failed', { body: fresh.error ?? 'The worker could not finish.' });
            } else if (fresh.status === 'pending_backend') {
              toast.warning('Backend renderer unavailable', {
                body: 'FFmpeg is not configured on this server. The job was not encoded.',
              });
            }
            return;
          }
        }
      } catch {
        // Loop was cancelled; `onCancelExport` owns the user-facing message.
      } finally {
        if (abortExportRef.current === controller) abortExportRef.current = null;
        setIsExporting(false);
      }
    },
    [clipId, patchClip, patchExport, setClipStatus, toast, watermarkRequired]
  );

  /** Queue the render and follow it to completion. */
  const queueRender = async (overrides = {}, { saveFirst = true } = {}) => {
    if (isExporting) return;

    const wantsPreview = overrides.preview ?? draft?.export?.preview ?? false;
    const kind = overrides.captionOnly ? 'captions' : wantsPreview ? 'preview' : 'hd';
    setIsExporting(true);
    setActiveJobKind(kind);

    // Validate before saving so an invalid job never dirties the clip.
    if (draft?.export?.renderMode === 'gaming' && draft.export.facecamEnabled && !draft.export.facecamAssetId) {
      setIsExporting(false);
      toast.warning('Choose a facecam asset', {
        body: 'Facecam PiP is on, but no overlay asset is selected.',
      });
      return;
    }

    let saved;
    try {
      if (!saveFirst && !isDirty) {
        // Background previews must not rewrite an unchanged clip. The stored
        // clip is already the exact composition the creator saved.
        saved = clip;
      } else {
        // Persist the creator's real settings only. Preview overrides below are
        // job-specific and never rewrite the saved HD configuration.
        saved = await save();
      }
    } catch (error) {
      setIsExporting(false);
      toast.error('Could not save render settings', { body: error?.message ?? 'Please try again.' });
      return;
    }
    if (!saved) {
      setIsExporting(false);
      return;
    }

    const exportSettings = { ...(saved.export ?? {}), ...overrides };
    const preview = Boolean(exportSettings.preview);
    const resolution = matchingResolution(saved.aspectRatio, exportSettings.resolution, preview);
    const exportSettingsForJob = { ...exportSettings, resolution };
    // Fingerprint the submission itself so a completed preview is accepted even
    // if the server normalises a field on the way back.
    const submittedSignature = renderSignature(
      renderSignatureSource(
        { ...saved, export: exportSettingsForJob },
        { preview, forceWatermark: watermarkRequired }
      )
    );

    setJob({ status: 'queued', progress: 0, preview, jobId: null });

    try {
      const created = await clipService.exportClip(saved.id, {
        format: exportSettingsForJob.format,
        resolution,
        aspectRatio: saved.aspectRatio,
        burnCaptions: exportSettingsForJob.burnCaptions,
        captionPresetId: saved.caption?.presetId,
        captionText: saved.caption?.text,
        captionPosition: saved.caption?.position,
        captionSegments: saved.caption?.segments || undefined,
        keywordHighlight: Boolean(saved.caption?.keywordHighlight),
        highlightColor: saved.caption?.highlightColor || undefined,
        hookBanner: saved.hookBanner || undefined,
        renderMode: exportSettingsForJob.renderMode || 'default',
        shortsLayout: exportSettingsForJob.shortsLayout || undefined,
        backgroundAssetId: exportSettingsForJob.backgroundAssetId || undefined,
        preview,
        captionOnly: Boolean(exportSettingsForJob.captionOnly),
        watermark: Boolean(watermarkRequired || exportSettingsForJob.watermark || preview),
        deviceId: getDeviceId(),
        autoZoom: Boolean(exportSettingsForJob.autoZoom),
        deadAirRemoval: Boolean(exportSettingsForJob.deadAirRemoval),
        sfxEnabled: Boolean(exportSettingsForJob.sfxEnabled),
        facecamEnabled: Boolean(exportSettingsForJob.facecamEnabled),
        facecamAssetId: exportSettingsForJob.facecamAssetId || undefined,
        facecamBox: exportSettingsForJob.facecamBox || undefined,
        frameRate: exportSettingsForJob.frameRate ? Number(exportSettingsForJob.frameRate) : undefined,
      });

      // The queue endpoint returns `jobId`; the store keys exports by `id`.
      const key = created.jobId ?? created.id;
      const tracked = {
        ...created,
        id: key,
        jobId: key,
        clipId: saved.id,
        title: saved.title,
        preview,
      };
      trackExport(tracked);
      setJob(tracked);
      watchExport(key, saved, submittedSignature);
    } catch (error) {
      setIsExporting(false);
      setJob(null);
      toast.error('Could not queue the render', { body: error?.message ?? 'Please try again.' });
    }
  };

  const onExport = () => queueRender({ preview: false });

  const onExportPreview = () =>
    queueRender({
      preview: true,
      watermark: true,
      resolution: PREVIEW_RESOLUTIONS[draft?.aspectRatio] ?? PREVIEW_RESOLUTIONS['9:16'],
      frameRate: 30,
    });

  // Preview overrides were never saved, so approving simply renders the
  // creator's stored settings with preview mode turned off.
  const onApproveHD = () => queueRender({ preview: false });

  const onRerenderCaptions = () => {
    queueRender({ captionOnly: true, burnCaptions: true, preview: Boolean(job?.preview) });
  };

  // Background previews are queued from an effect, where the latest closure is
  // the only correct one. Storing it in a ref keeps the effect from re-running
  // on every render.
  queueRenderRef.current = queueRender;

  /**
   * Keep the preview pixel-faithful without the creator pressing anything.
   *
   * Once the stored composition has no matching render, queue one low-res
   * preview so the player shows the same frames the HD export will encode.
   * Runs only on a saved draft (never silently saving edits), once per
   * composition, and never while another render is in flight.
   */
  const canAutoPreview =
    exportHistoryReady && !exportHistoryError && canExport && !isDirty && !isExporting && !isRenderReady;

  useEffect(() => {
    if (!canAutoPreview) return undefined;
    if (autoPreviewAttemptsRef.current.has(exactPreviewSignature)) return undefined;
    const timer = setTimeout(() => {
      if (autoPreviewAttemptsRef.current.has(exactPreviewSignature)) return;
      autoPreviewAttemptsRef.current.add(exactPreviewSignature);
      queueRenderRef.current?.(
        {
          preview: true,
          watermark: true,
          resolution: PREVIEW_RESOLUTIONS[draft?.aspectRatio] ?? PREVIEW_RESOLUTIONS['9:16'],
          frameRate: 30,
        },
        { saveFirst: false }
      );
    }, 900);
    return () => clearTimeout(timer);
  }, [canAutoPreview, exactPreviewSignature, draft?.aspectRatio]);

  /** Stop a queued or running render. */
  const onCancelExport = useCallback(async () => {
    const jobId = job?.jobId ?? job?.id;
    abortExportRef.current?.abort();
    abortExportRef.current = null;
    setIsExporting(false);
    if (!jobId) return;

    try {
      const cancelled = await clipService.cancelExportJob(jobId);
      // The cancel endpoint returns a small descriptor; keep job metadata so
      // the terminal panel still knows the format and preview state.
      setJob((current) => ({ ...current, ...cancelled, jobId }));
    } catch (error) {
      toast.error('Could not cancel the render', { body: error?.message ?? 'Please try again.' });
    }
  }, [job, toast]);

  /** Fetch the finished file through the tokenised link and save it. */
  const onDownloadVideo = async () => {
    const jobId = job?.jobId ?? job?.id;
    if (!jobId) return;
    setIsDownloading(true);
    try {
      const link = await clipService.getDownloadUrl(jobId);
      const extension = job.format ?? draft.export.format ?? 'mp4';
      const fallbackName = `${(draft.title || 'clip').replace(/[^\w.-]+/g, '-').toLowerCase()}.${extension}`;
      const filename = link.fileName || fallbackName;
      await downloadFile(link.url, filename);
      toast.success('Downloaded', { body: filename });
    } catch (error) {
      toast.error('Download failed', { body: error?.message ?? 'Please try again.' });
    } finally {
      setIsDownloading(false);
    }
  };

  const onDownloadCaptions = () => {
    const name = downloadCaptions(draft ?? clip);
    toast.success(`Downloaded ${name}`);
  };

  const onDownloadTranscript = () => {
    const name = downloadTranscript(draft ?? clip, project);
    toast.success(`Downloaded ${name}`);
  };

  const onDownloadProject = () => {
    const name = downloadClipManifest(draft ?? clip, project, draft?.export);
    toast.success(`Downloaded ${name}`);
  };

  const statusOptions = useMemo(
    () => [
      { value: 'suggested', label: 'Suggested' },
      { value: 'selected', label: 'Selected' },
      { value: 'edited', label: 'Edited' },
    ],
    []
  );

  if (!clip || !draft) {
    return (
      <EmptyState
        icon={<CircleAlert className="size-5" />}
        title="Clip not found"
        description="It may have been discarded, or the link is out of date."
        action={
          <Button as={Link} to="/app/clips" variant="secondary">
            <ArrowLeft aria-hidden className="size-4" />
            Back to clips
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* --- Sticky action bar --- */}
      <div className="sticky top-16 z-30 -mx-4 border-b border-line bg-ink-950/85 px-4 py-3 backdrop-blur-md sm:-mx-6 sm:px-6">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            as={Link}
            to="/app/clips"
            size="sm"
            variant="secondary"
            onClick={(event) => {
              if (isDirty && !window.confirm('Discard unsaved changes and leave the editor?')) {
                event.preventDefault();
              }
            }}
          >
            <ArrowLeft aria-hidden className="size-3.5" />
            Clips
          </Button>

          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[15px] font-semibold text-primary">{draft.title}</h1>
            <p className="tabular flex items-center gap-2 text-[11.5px] text-faint">
              <span>{formatClock(draft.startSec)} – {formatClock(draft.endSec)}</span>
              <span aria-hidden>·</span>
              <span>{formatClock(durationSec)} long</span>
              {isDirty && (
                <>
                  <span aria-hidden>·</span>
                  <span className="text-warning">Unsaved changes</span>
                </>
              )}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={onDiscard} disabled={!isDirty}>
              <RotateCcw aria-hidden className="size-3.5" />
              Discard
            </Button>
            <Button size="sm" onClick={onSave} disabled={!isDirty}>
              <Save aria-hidden className="size-3.5" />
              Save clip
            </Button>
          </div>
        </div>
      </div>

      {/* --- Workspace --- */}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        {/* Centre: preview + transport */}
        <div className="space-y-4">
          <Panel>
            <div className="relative h-[min(64vh,760px)] min-h-[320px] w-full overflow-hidden rounded-t-lg bg-ink-950">
              <ClipPreview
                clip={draft}
                sourceUrl={sourceUrl}
                variant="player"
                currentTime={playhead}
                isPlaying={isPlaying}
                seekTo={scrubTarget}
                onTogglePlay={onTogglePlay}
                onPlayingChange={setIsPlaying}
                onTimeUpdate={setPlayhead}
                preset={preset}
                captionText={draft.caption?.text}
                captionPosition={draft.caption?.position}
                showCaptions={showCaptions}
                onToggleCaptions={() => setShowCaptions((value) => !value)}
                autoPlay={settings.preferences.autoplayPreview}
                timeBase={isRenderReady ? draft.startSec : 0}
                renderReady={isRenderReady}
                renderMode={draft.export?.renderMode || preset?.renderMode}
                shortsLayout={draft.export?.shortsLayout || 'top_band'}
                shortsFaceBox={draft.meta?.shortsLayoutSuggestion?.facecamBox}
                facecamEnabled={Boolean(draft.export?.facecamEnabled)}
                facecamBox={draft.export?.facecamBox || draft.meta?.facecamBoxSuggestion}
                backgroundUrl={resolveUrl(vaultItems.find((i) => i.id === draft.export?.backgroundAssetId)?.mediaUrl || null)}
                facecamUrl={resolveUrl(vaultItems.find((i) => i.id === draft.export?.facecamAssetId)?.mediaUrl || null)}
              />
            </div>

            {/* Transport */}
            <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5">
              <Button
                size="sm"
                variant="secondary"
                onClick={onTogglePlay}
                className="min-w-24"
                disabled={!sourceUrl}
                title={sourceUrl ? undefined : (project ? 'Source media is not available for this project' : 'Loading project source…')}
              >
                {isPlaying ? (
                  <>
                    <span aria-hidden>❚❚</span> Pause
                  </>
                ) : (
                  <>
                    <span aria-hidden>▶</span> Preview
                  </>
                )}
              </Button>

              <IconButton
                label="Back 5 seconds"
                variant="ghost"
                onClick={() => nudge(-5)}
              >
                <SkipBack aria-hidden className="size-4" />
              </IconButton>
              <IconButton
                label="Forward 5 seconds"
                variant="ghost"
                onClick={() => nudge(5)}
              >
                <SkipForward aria-hidden className="size-4" />
              </IconButton>
              <IconButton
                label={showCaptions ? 'Hide captions' : 'Show captions'}
                variant={showCaptions ? 'subtle' : 'ghost'}
                aria-pressed={showCaptions}
                disabled={isRenderReady}
                title={isRenderReady ? 'Captions are baked into this render' : undefined}
                onClick={() => setShowCaptions((value) => !value)}
              >
                <Captions aria-hidden className="size-4" />
              </IconButton>

              <IconButton
                label={isRenderReady ? 'Refresh exact preview' : 'Render exact preview'}
                variant="ghost"
                onClick={onExportPreview}
                disabled={isExporting || !canExport}
                title={
                  !canExport
                    ? 'The project is still processing'
                    : isDirty
                      ? 'Saves the clip and renders an exact preview'
                      : 'Render the exact export frames'
                }
              >
                {isExactPreviewRendering ? (
                  <Loader2 aria-hidden className="size-4 animate-spin" />
                ) : (
                  <RefreshCw aria-hidden className="size-4" />
                )}
              </IconButton>

              <span className="tabular ml-auto flex items-center gap-2 text-[11px]">
                {isExactPreviewRendering ? (
                  <span className="flex items-center gap-1 text-brand-200">
                    <Loader2 aria-hidden className="size-3 animate-spin" />
                    Rendering exact preview…
                  </span>
                ) : isRenderReady ? (
                  <span className="text-success">Exact preview</span>
                ) : isDirty ? (
                  <span className="text-warning">Draft — save to refresh</span>
                ) : (
                  <span className="text-faint">Draft preview</span>
                )}
              </span>

              <p className="tabular text-[12px] text-secondary">
                {formatClock(Math.max(0, playhead - draft.startSec))} /{' '}
                {formatClock(durationSec)}
              </p>
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Timeline"
              subtitle="Zoom, trim and jump to the moments the analysis found."
              actions={
                <span className="tabular text-[11px] text-faint">
                  Space play · ←/→ seek · I/O trim · M marker · 0 fit · ⌘/Ctrl+S save
                </span>
              }
            />
            <div className="space-y-3 px-4 pt-3 pb-4 sm:px-5 sm:pb-5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={`rounded-md border px-2 py-1 text-[11px] ${
                    showMarkers
                      ? 'border-brand-500/50 bg-brand-500/10 text-brand-200'
                      : 'border-line text-secondary hover:text-primary'
                  }`}
                  onClick={() => setShowMarkers((v) => !v)}
                  aria-pressed={showMarkers}
                >
                  Analysis markers
                </button>
                <button
                  type="button"
                  className={`rounded-md border px-2 py-1 text-[11px] ${
                    snapToMarkers
                      ? 'border-brand-500/50 bg-brand-500/10 text-brand-200'
                      : 'border-line text-secondary hover:text-primary'
                  }`}
                  onClick={() => setSnapToMarkers((v) => !v)}
                  aria-pressed={snapToMarkers}
                >
                  Snap to markers
                </button>
                <button
                  type="button"
                  className="rounded-md border border-line px-2 py-1 text-[11px] text-secondary hover:text-primary"
                  onClick={jumpToNextMarker}
                  disabled={!timelineMarkers.length}
                >
                  Jump to next
                </button>
                <span className="text-[11px] text-faint">
                  {timelineMarkers.length ? `${timelineMarkers.length} markers` : 'No analysis markers yet'}
                </span>
              </div>
              {showMarkers && timelineMarkers.length > 0 && (
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] text-faint">
                  {[
                    ['bg-amber-400', 'Audio spike'],
                    ['bg-cyan-400', 'Scene cut'],
                    ['bg-rose-400', 'Dead air'],
                    ['bg-fuchsia-400', 'SFX'],
                  ].map(([color, label]) => (
                    <span key={label} className="inline-flex items-center gap-1">
                      <span aria-hidden className={`size-1.5 rounded-sm ${color}`} />
                      {label}
                    </span>
                  ))}
                </div>
              )}
              <ClipTimeline
                startSec={draft.startSec}
                endSec={draft.endSec}
                sourceDuration={bounds.sourceDuration}
                playheadSec={playhead}
                markers={timelineMarkers}
                showMarkers={showMarkers}
                snapToMarkers={snapToMarkers}
                onChange={setTrim}
                onScrub={seek}
              />
            </div>
          </Panel>

          {!sourceUrl && (
            <p className="text-center text-[11px] leading-relaxed text-faint" role="status">
              {project
                ? 'No playable source URL is attached to this project, so the preview shows a framed poster. Trim and caption controls still work.'
                : 'Loading project source… The preview will appear as soon as the project is available.'}
            </p>
          )}
        </div>

        {/* Right: controls */}
        <div className="space-y-4">
          <Panel>
            <PanelHeader title="Clip details" />
            <div className="space-y-4 px-4 pb-4 sm:px-5 sm:pb-5">
              <TextField
                label="Title"
                value={draft.title}
                onChange={(event) => setTitle(event.target.value)}
                maxLength={90}
              />

              <div className="space-y-2">
                <p className="text-[13px] font-medium text-secondary">Aspect ratio</p>
                <div className="grid grid-cols-3 gap-1.5">
                  {ASPECT_RATIOS.map((item) => {
                    const selected = item.id === draft.aspectRatio;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setAspectRatio(item.id)}
                        aria-pressed={selected}
                        className={`flex flex-col items-center gap-1.5 rounded-lg border px-2 py-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 ${
                          selected
                            ? 'border-brand-500/60 bg-brand-500/10'
                            : 'border-line-strong bg-ink-900 hover:border-line-hover'
                        }`}
                      >
                        {/* True ratio, so the options are self-explanatory. */}
                        <span
                          aria-hidden
                          className={`rounded-sm border ${selected ? 'border-brand-400' : 'border-line-strong'}`}
                          style={{
                            width: item.id === '1:1' ? 14 : item.id === '9:16' ? 9 : 20,
                            height: item.id === '1:1' ? 14 : item.id === '9:16' ? 16 : 11,
                          }}
                        />
                        <span className={`text-[11.5px] ${selected ? 'text-primary' : 'text-secondary'}`}>
                          {item.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-[13px] font-medium text-secondary">Status</p>
                <SegmentedControl
                  options={statusOptions}
                  value={clip.status}
                  onChange={(value) => patchClip(clip.id, { status: value })}
                  fullWidth
                />
              </div>

              <div className="space-y-3 rounded-lg border border-line bg-ink-900/60 px-3 py-3">
                <div className="flex items-center gap-2">
                  <Sparkles aria-hidden className="size-3.5 shrink-0 text-brand-400" />
                  <p className="text-[11.5px] leading-relaxed text-secondary">
                    Hook score <span className="font-semibold text-primary">{clip.score}</span>
                    {' · '}Virality <span className="font-semibold text-primary">{draft.viralScore ?? clip.viralScore ?? clip.score}</span>
                  </p>
                </div>
                {Boolean((draft.meta || clip.meta)?.audioSpikes?.length || (draft.meta || clip.meta)?.sceneCuts?.length || (draft.meta || clip.meta)?.sfxMarkers?.length) && (
                  <p className="text-[11px] text-faint">
                    Attractive signals: {(draft.meta || clip.meta)?.audioSpikes?.length || 0} spikes, {(draft.meta || clip.meta)?.sceneCuts?.length || 0} scene cuts, {(draft.meta || clip.meta)?.sfxMarkers?.length || 0} SFX markers.
                  </p>
                )}
                <TextField
                  label="Hook banner"
                  value={draft.hookBanner ?? ''}
                  onChange={(e) => setMeta({ hookBanner: e.target.value })}
                  placeholder="2-5 word top banner"
                />
                <TextField
                  label="Hashtags"
                  value={(draft.hashtags || []).join(' ')}
                  onChange={(e) => setMeta({ hashtags: e.target.value.split(/\s+/).map((t) => t.trim()).filter(Boolean) })}
                  placeholder="#shorts #podcast"
                />
                <TextArea
                  label="Description"
                  rows={3}
                  value={draft.description ?? ''}
                  onChange={(e) => setMeta({ description: e.target.value })}
                />
                <div className="flex flex-wrap gap-2">
                  <Button size="xs" variant="secondary" onClick={() => navigator.clipboard?.writeText((draft.hashtags || []).join(' '))}>
                    <Copy aria-hidden className="size-3" />Copy hashtags
                  </Button>
                  <Button size="xs" variant="secondary" onClick={() => navigator.clipboard?.writeText(draft.description || '')}>
                    <Copy aria-hidden className="size-3" />Copy description
                  </Button>
                </div>
              </div>
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Captions" subtitle="Edits re-render on the preview immediately." />
            <div className="px-4 pb-4 sm:px-5 sm:pb-5">
              <CaptionEditor
                caption={draft.caption?.text ?? ''}
                captionSettings={draft.caption}
                presetId={draft.caption?.presetId}
                onChangeText={setCaptionText}
                onChangePreset={setCaptionPreset}
                onChangeCaption={setCaptionSettings}
                originalText={clip.caption?.text ?? ''}
                position={draft.caption?.position ?? preset?.style?.position ?? 'lower'}
                onChangePosition={setCaptionPosition}
                segments={draft.caption?.segments ?? []}
                onChangeSegments={setCaptionSegments}
                clipStartSec={draft.startSec}
                clipEndSec={draft.endSec}
              />

              {(draft.export?.renderMode === 'split_screen' || project?.presetId === 'split_screen') && (
                <div className="space-y-2 rounded-lg border border-line bg-ink-900/40 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[12px] font-semibold text-secondary uppercase tracking-wide">1-click background swap</p>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={shuffleBackground}
                      disabled={!vaultItems.length}
                      title="Try a different CC0 loop"
                    >
                      <Shuffle aria-hidden className="size-3" />
                      Shuffle
                    </Button>
                  </div>
                  {vaultError && (
                    <p className="rounded-md border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[11px] text-warning">
                      Vault unavailable: {vaultError}
                    </p>
                  )}
                  <p className="text-[11px] text-faint">Swaps gameplay background for export only; no reanalysis needed. Save to persist.</p>
                  {vaultCategories.length > 1 && (
                    <div className="flex flex-wrap gap-1.5">
                      {['all', ...vaultCategories].map((category) => (
                        <button
                          key={category}
                          type="button"
                          onClick={() => setVaultCategory(category)}
                          aria-pressed={vaultCategory === category}
                          className={`rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${vaultCategory === category ? 'border-brand-400 bg-brand-500/15 text-brand-200' : 'border-line text-faint hover:text-secondary'}`}
                        >
                          {category}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto pr-1">
                    {shownVaultItems.map((item) => {
                      const active = draft.export?.backgroundAssetId === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          title={`${item.license || 'Licence not specified'} · ${item.source || 'Source not specified'}`}
                          onClick={() => setExportSettings({ renderMode: 'split_screen', backgroundAssetId: item.id })}
                          className={`rounded-md border px-2 py-1 text-[11px] ${active ? 'border-brand-400 bg-brand-500/15 text-brand-200' : 'border-line text-secondary hover:text-primary'}`}
                        >
                          {item.title || item.id}
                        </button>
                      );
                    })}
                    {!shownVaultItems.length && <span className="text-[11px] text-faint">No vault assets configured.</span>}
                  </div>
                </div>
              )}
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Transcript"
              subtitle="Click any line to jump the playhead there."
              actions={
                <Badge tone="outline" size="xs">
                  {clip.transcript?.length ?? 0} lines
                </Badge>
              }
            />
            <TranscriptPanel
              transcript={clip.transcript}
              currentTime={playhead}
              onSeek={seek}
              clipStartSec={draft.startSec}
              clipEndSec={draft.endSec}
            />
          </Panel>

          <ExportSettings
            clip={draft}
            aspectRatio={draft.aspectRatio}
            onChangeAspectRatio={setAspectRatio}
            settings={draft.export}
            onChange={setExportSettings}
            onChangeCaption={setCaptionSettings}
            onExport={onExport}
            onExportPreview={onExportPreview}
            onDownloadCaptions={onDownloadCaptions}
            onDownloadTranscript={onDownloadTranscript}
            onDownloadProject={onDownloadProject}
            isExporting={isExporting}
            progress={job?.progress ?? 0}
            activeJobKind={activeJobKind}
            canExport={canExport}
            vaultItems={vaultItems}
            capabilities={capabilities}
            watermarkRequired={watermarkRequired}
          />

          {!job && exportHistoryError && (
            <p className="rounded-md border border-warning/25 bg-warning/[0.07] px-3 py-2 text-[11px] text-warning">
              Render history could not load: {exportHistoryError}
            </p>
          )}

          {/* Live render state, driven by the server's job resource. */}
          {job && (
            <Panel>
              <PanelHeader
                title="Render job"
                subtitle={
                  job.status === 'complete'
                    ? 'Finished on the server.'
                    : job.status === 'failed'
                      ? (job.error ?? 'The worker could not finish this render.')
                      : job.status === 'cancelled'
                        ? 'Cancelled before it finished.'
                        : job.status === 'pending_backend'
                          ? 'The server has no FFmpeg renderer configured.'
                          : job.status === 'status-unknown'
                            ? 'Status could not be confirmed. The render may still finish.'
                            : 'Encoding on the backend.'
                }
                actions={
                  job.status === 'complete' ? (
                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={onRerenderCaptions}
                        loading={isExporting && activeJobKind === 'captions'}
                        disabled={isExporting}
                      >
                        Re-render captions
                      </Button>
                      {job.preview && (
                        <Button size="xs" variant="secondary" onClick={onApproveHD} disabled={isExporting}>
                          Approve & Export HD
                        </Button>
                      )}
                      <Button size="xs" loading={isDownloading} onClick={onDownloadVideo}>
                        <Download aria-hidden className="size-3.5" />
                        Download
                      </Button>
                    </div>
                  ) : job.status === 'status-unknown' ? (
                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="secondary"
                        loading={isExporting}
                        onClick={() =>
                          watchExport(job.jobId ?? job.id, latestClipRef.current ?? clip)
                        }
                      >
                        Retry status
                      </Button>
                      <Button size="xs" variant="ghost" onClick={onCancelExport}>
                        Cancel
                      </Button>
                    </div>
                  ) : isExporting ? (
                    <Button size="xs" variant="ghost" onClick={onCancelExport}>
                      Cancel
                    </Button>
                  ) : null
                }
              />
              <div className="space-y-2 px-4 pb-4 sm:px-5 sm:pb-5">
                {exportHistoryError && (
                  <p className="rounded-md border border-warning/25 bg-warning/[0.07] px-2 py-1.5 text-[11px] text-warning">
                    Render history could not load: {exportHistoryError}
                  </p>
                )}
                {job.status === 'complete' && (
                  <p className="text-[11px] text-faint">
                    Preview source: {isRenderReady ? 'rendered file (matches current edits)' : 'live clip draft'}
                  </p>
                )}
                {isExporting ? (
                  <>
                    <ProgressBar
                      value={job.progress ?? 0}
                      label="Render progress"
                      showValue
                    />
                    <p className="tabular mt-2 flex items-center gap-1.5 text-[11px] text-faint">
                      <Loader2 aria-hidden className="size-3 animate-spin" />
                      {Math.round(job.progress ?? 0)}% encoded
                    </p>
                  </>
                ) : (
                  <p className="tabular flex items-center gap-1.5 text-[11px] text-faint">
                    {job.status === 'complete' ? (
                      <>
                        <Check aria-hidden className="size-3 text-success" />
                        {job.preview ? 'Preview ready' : 'HD render ready'}
                        {job.sizeBytes ? ` · ${Math.round(job.sizeBytes / 1024)} KB` : ''}
                        {job.durationSec ? ` · ${formatClock(job.durationSec)}` : ''}
                      </>
                    ) : (
                      <>
                        <CircleAlert aria-hidden className="size-3 text-warning" />
                        {job.status === 'status-unknown' ? 'Status unconfirmed' : job.status}
                      </>
                    )}
                  </p>
                )}
              </div>
            </Panel>
          )}

          <Button
            variant="danger"
            size="sm"
            fullWidth
            onClick={() => setConfirmDiscard(true)}
          >
            <Trash2 aria-hidden className="size-3.5" />
            Discard this clip
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        busy={isDiscarding}
        onConfirm={async () => {
          setIsDiscarding(true);
          try {
            await discardClip(clip.id);
            setConfirmDiscard(false);
            toast.success('Clip discarded');
            navigate('/app/clips');
          } catch (error) {
            toast.error('Could not discard this clip', { body: error?.message ?? 'Please try again.' });
          } finally {
            setIsDiscarding(false);
          }
        }}
        title="Discard this clip?"
        message="This removes the clip from your library. Any unsaved edits are lost and this cannot be undone from here."
        confirmLabel="Discard clip"
      />

      <p
        className={`flex items-center justify-center gap-1.5 pb-2 text-[11px] ${
          isDirty ? 'text-warning' : 'text-faint'
        }`}
        role="status"
        aria-live="polite"
      >
        {isDirty ? (
          <>
            <CircleAlert aria-hidden className="size-3" />
            Unsaved changes — click Save clip to keep them.
          </>
        ) : (
          <>
            <Check aria-hidden className="size-3 text-success" />
            No unsaved changes.
          </>
        )}
      </p>
    </div>
  );
}