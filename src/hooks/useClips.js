import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from './useApp.js';
import * as clipService from '../services/clipService.js';
import {
  ASPECT_RATIO_MAP,
  CAPTION_PRESET_MAP,
  CLIP_LIMITS,
  CLIP_STATUS,
  PROJECT_STATUS,
} from '../utils/constants.js';
import { clamp, round } from '../utils/formatDuration.js';

/**
 * Clip discovery: filtering, searching and sorting for the Clips page.
 */
export function useClips({ projectId } = {}) {
  const { clips, projects, patchClip, patchClips, setClipStatus, discardClip, ensureClips } =
    useApp();

  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('relevance');
  const [query, setQuery] = useState('');
  const [view, setView] = useState('grid');
  const [clipsLoading, setClipsLoading] = useState(false);
  const [clipsError, setClipsError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  /** Re-run the clip fetch after a failed load. */
  const reload = useCallback(() => setReloadKey((value) => value + 1), []);

  // Clips are a separate collection from projects, so nothing is loaded until a
  // page asks for it. Without this the library renders empty on a reload even
  // though the API holds finished clips.
  //
  // Scoped to one project this fetches just that project; unscoped it covers
  // every ready project, since the API has no cross-project clip listing.
  const readyProjectIds = useMemo(
    () => projects.filter((p) => p.status === PROJECT_STATUS.READY).map((p) => p.id),
    [projects]
  );

  useEffect(() => {
    const targets = projectId ? [projectId] : readyProjectIds;
    if (targets.length === 0) return undefined;

    let active = true;
    // Promise boundary keeps the loading flag off the synchronous effect path.
    Promise.resolve().then(() => {
      if (!active) return;
      setClipsLoading(true);
      setClipsError(null);
      Promise.allSettled(targets.map((id) => ensureClips(id)))
        .then((results) => {
          if (!active) return;
          const failed = results.find((result) => result.status === 'rejected');
          setClipsError(failed?.reason ?? null);
        })
        .finally(() => {
          if (active) setClipsLoading(false);
        });
    });

    return () => {
      active = false;
    };
  }, [projectId, readyProjectIds, ensureClips, reloadKey]);

  /** Scope to one project when a project id is supplied. */
  const scoped = useMemo(
    () => (projectId ? clips.filter((clip) => clip.projectId === projectId) : clips),
    [clips, projectId]
  );

  /** Counts per filter tab, computed against the project scope. */
  const counts = useMemo(() => {
    const base = { all: scoped.length };
    for (const key of [
      CLIP_STATUS.SELECTED,
      CLIP_STATUS.EDITED,
      CLIP_STATUS.EXPORTED,
      CLIP_STATUS.DISCARDED,
    ]) {
      base[key] = scoped.filter((clip) => clip.status === key).length;
    }
    return base;
  }, [scoped]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();

    const result = scoped.filter((clip) => {
      if (filter !== 'all' && clip.status !== filter) return false;
      if (!needle) return true;
      return (
        clip.title?.toLowerCase().includes(needle) ||
        clip.hook?.toLowerCase().includes(needle) ||
        clip.caption?.text?.toLowerCase().includes(needle)
      );
    });

    const sorted = [...result];
    switch (sort) {
      case 'duration':
        sorted.sort((a, b) => b.durationSec - a.durationSec);
        break;
      case 'recent':
        sorted.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        break;
      case 'relevance':
      default:
        sorted.sort((a, b) => b.score - a.score);
        break;
    }
    return sorted;
  }, [scoped, filter, sort, query]);

  const projectMap = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects]
  );

  const getClip = useCallback((id) => clips.find((clip) => clip.id === id) ?? null, [clips]);

  /** Clips whose source project still exists — guards against orphan rows. */
  const getProjectForClip = useCallback(
    (clip) => (clip ? projectMap.get(clip.projectId) ?? null : null),
    [projectMap]
  );

  const toggleSelect = useCallback(
    (id) => {
      const clip = clips.find((item) => item.id === id);
      if (!clip) return;
      const next = clip.status === CLIP_STATUS.SELECTED ? CLIP_STATUS.SUGGESTED : CLIP_STATUS.SELECTED;
      setClipStatus([id], next);
    },
    [clips, setClipStatus]
  );

  /** Bulk action for the grid: select or discard every visible clip. */
  const applyToVisible = useCallback(
    async (action) => {
      const ids = filtered.map((clip) => clip.id);
      if (ids.length === 0) return { succeeded: 0, failed: 0 };

      if (action === 'select' || action === 'deselect') {
        const status = action === 'select' ? CLIP_STATUS.SELECTED : CLIP_STATUS.SUGGESTED;
        const results = await setClipStatus(ids, status);
        const succeeded = results.filter((result) => result.status === 'fulfilled').length;
        return { succeeded, failed: ids.length - succeeded };
      }
      if (action === 'remove') {
        // One failure must not abort the rest of the batch, but the caller still
        // needs an accurate success/failure count to show in a toast.
        const results = await Promise.allSettled(ids.map((id) => discardClip(id)));
        const succeeded = results.filter((result) => result.status === 'fulfilled').length;
        return { succeeded, failed: results.length - succeeded };
      }
      return { succeeded: ids.length, failed: 0 };
    },
    [filtered, setClipStatus, discardClip]
  );

  return {
    clips: filtered,
    allClips: scoped,
    counts,
    filter,
    setFilter,
    sort,
    setSort,
    query,
    setQuery,
    view,
    setView,
    clipsLoading,
    clipsError,
    reload,
    getClip,
    getProjectForClip,
    toggleSelect,
    applyToVisible,
    patchClip,
    patchClips,
  };
}

/** Render settings applied to every new clip. */
export const DEFAULT_EXPORT_SETTINGS = {
  format: 'mp4',
  resolution: '1080x1920',
  burnCaptions: true,
  renderMode: 'shorts_facecam',
  shortsLayout: 'top_band',
  backgroundAssetId: null,
  preview: false,
  watermark: false,
  autoZoom: false,
  deadAirRemoval: false,
  sfxEnabled: true,
  facecamEnabled: false,
  facecamAssetId: null,
  facecamBox: { x: 0.72, y: 0.04, w: 0.24, h: 0.24 },
  captionOnly: false,
  frameRate: 30,
  lastExportedAt: null,
};

/** Build an editable draft from a persisted clip. */
function toDraft(clip) {
  return {
    // Read-only fields (id, transcript, posterSeed, timestamps) must travel with
    // the draft: downloads and the karaoke overlay read them from this object.
    ...clip,
    title: clip.title,
    startSec: clip.startSec,
    endSec: clip.endSec,
    // Keep the draft self-describing: preview chips and export estimates read
    // duration from the draft, not from the persisted clip object.
    durationSec: round(clip.endSec - clip.startSec, 2),
    aspectRatio: clip.aspectRatio,
    caption: { ...clip.caption },
    export: { ...DEFAULT_EXPORT_SETTINGS, ...(clip.export ?? {}) },
    viralScore: clip.viralScore ?? clip.score ?? 0,
    hookBanner: clip.hookBanner ?? clip.hook ?? '',
    keywords: Array.isArray(clip.keywords) ? [...clip.keywords] : [],
    hashtags: Array.isArray(clip.hashtags) ? [...clip.hashtags] : [],
    description: clip.description ?? '',
    meta: clip.meta ?? {},
  };
}

/**
 * Editor state for a single clip.
 *
 * Holds a local draft so the user can abandon edits, validates the trim window
 * against the project's real runtime, and resolves the effective caption preset
 * so the preview and the controls can never disagree.
 *
 * The draft is seeded once from the persisted clip. Callers must render this
 * hook's owner with `key={clipId}` so switching clips remounts with a fresh
 * draft rather than relying on an effect to reset state.
 */
export function useClipEditor(clipId) {
  const { clips, patchClip, setClipStatus, projects } = useApp();

  const clip = useMemo(() => clips.find((item) => item.id === clipId) ?? null, [clips, clipId]);
  const project = useMemo(
    () => projects.find((item) => item.id === clip?.projectId) ?? null,
    [projects, clip?.projectId]
  );

  const [draft, setDraft] = useState(() => (clip ? toDraft(clip) : null));
  const [savedAt, setSavedAt] = useState(null);
  const [isDirty, setIsDirty] = useState(false);
  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  /** True when the draft differs from the persisted clip. */
  const dirty = isDirty && draft !== null;

  const update = useCallback((patch) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setIsDirty(true);
  }, []);

  /** Discard local changes by rebuilding the draft from the stored clip. */
  const revert = useCallback(() => {
    if (!clip) return;
    setDraft(toDraft(clip));
    setIsDirty(false);
  }, [clip]);

  /** Effective caption preset, merging any user overrides on top. */
  const preset = useMemo(() => {
    const base = CAPTION_PRESET_MAP[draft?.caption?.presetId ?? 'clean'] ?? CAPTION_PRESET_MAP.clean;
    return base;
  }, [draft?.caption?.presetId]);

  const aspect = useMemo(
    () => ASPECT_RATIO_MAP[draft?.aspectRatio ?? '9:16'] ?? ASPECT_RATIO_MAP['9:16'],
    [draft?.aspectRatio]
  );

  /**
   * Trim constraints derived from the source runtime.
   * `sourceDuration` falls back to a sensible window when unknown.
   */
  const bounds = useMemo(() => {
    const sourceDuration = project?.durationSec ?? Math.max(600, (clip?.endSec ?? 60) * 4);
    return {
      sourceDuration,
      minStart: 0,
      maxStart: Math.max(0, sourceDuration - CLIP_LIMITS.MIN_DURATION),
      minDuration: CLIP_LIMITS.MIN_DURATION,
      maxDuration: Math.min(CLIP_LIMITS.MAX_DURATION, sourceDuration),
    };
  }, [project?.durationSec, clip?.endSec]);

  /**
   * Re-derive start/end after a trim handle moves.
   * Keeps the window inside the source and honours min/max duration.
   */
  const setTrim = useCallback(
    (edge, value) => {
      if (!draft) return;

      const snap = round(clamp(Number(value), bounds.minStart, bounds.sourceDuration), 2);
      let startSec = draft.startSec;
      let endSec = draft.endSec;

      if (edge === 'start') startSec = snap;
      else endSec = snap;

      // Do not let the handles cross.
      if (endSec - startSec < CLIP_LIMITS.MIN_DURATION) {
        if (edge === 'start') startSec = Math.max(bounds.minStart, endSec - CLIP_LIMITS.MIN_DURATION);
        else endSec = Math.min(bounds.sourceDuration, startSec + CLIP_LIMITS.MIN_DURATION);
      }

      // Respect the platform ceiling.
      if (endSec - startSec > CLIP_LIMITS.MAX_DURATION) {
        if (edge === 'start') startSec = Math.max(bounds.minStart, endSec - CLIP_LIMITS.MAX_DURATION);
        else endSec = Math.min(bounds.sourceDuration, startSec + CLIP_LIMITS.MAX_DURATION);
      }

      // Pressing I/O on the current edge must not fake an unsaved change.
      if (startSec === draft.startSec && endSec === draft.endSec) return;

      setDraft((current) =>
        current ? { ...current, startSec, endSec, durationSec: round(endSec - startSec, 2) } : current
      );
      setIsDirty(true);
    },
    [draft, bounds.minStart, bounds.sourceDuration]
  );

  const setCaptionText = useCallback((text) => {
    setDraft((current) => {
      if (!current) return current;
      const caption = { ...current.caption, text };
      // The main caption is the source of truth. Editing it updates every timed
      // cue so preview and downloads cannot silently ignore the user's text.
      if (caption.segments?.length) {
        caption.segments = caption.segments.map((segment) => ({ ...segment, text }));
      }
      return { ...current, caption };
    });
    setIsDirty(true);
  }, []);

  const setCaptionPreset = useCallback((presetId) => {
    setDraft((current) =>
      current ? { ...current, caption: { ...current.caption, presetId } } : current
    );
    setIsDirty(true);
  }, []);

  const setCaptionPosition = useCallback((position) => {
    setDraft((current) =>
      current ? { ...current, caption: { ...current.caption, position } } : current
    );
    setIsDirty(true);
  }, []);

  const setCaptionSegments = useCallback((segments) => {
    setDraft((current) =>
      current ? { ...current, caption: { ...current.caption, segments: Array.isArray(segments) ? segments : [] } } : current
    );
    setIsDirty(true);
  }, []);

  const setCaptionSettings = useCallback((patch) => {
    setDraft((current) =>
      current ? { ...current, caption: { ...current.caption, ...patch } } : current
    );
    setIsDirty(true);
  }, []);

  const setAspectRatio = useCallback((aspectRatio) => {
    setDraft((current) => (current ? { ...current, aspectRatio } : current));
    setIsDirty(true);
  }, []);

  const setTitle = useCallback((title) => {
    setDraft((current) => (current ? { ...current, title } : current));
    setIsDirty(true);
  }, []);

  const setExportSettings = useCallback((patch) => {
    setDraft((current) =>
      current ? { ...current, export: { ...current.export, ...patch } } : current
    );
    setIsDirty(true);
  }, []);

  const setMeta = useCallback((patch) => {
    setDraft((current) => (current ? { ...current, ...patch } : current));
    setIsDirty(true);
  }, []);

  /**
   * Persist the draft and reconcile with the server response.
   *
   * Render-only overrides stay out of this patch: a preview render must not
   * rewrite the creator's saved HD settings. The server owns `durationSec` and
   * the `edited`/`exported` status transition, so neither is forced here.
   */
  const save = useCallback(async () => {
    if (!draft || !clip) return null;
    const requestDraft = draft;

    const patch = {
      title: requestDraft.title.trim() || clip.title,
      startSec: round(requestDraft.startSec, 2),
      endSec: round(requestDraft.endSec, 2),
      aspectRatio: requestDraft.aspectRatio,
      caption: { ...requestDraft.caption },
      export: { ...requestDraft.export },
      viralScore: Math.max(0, Math.min(100, Number(requestDraft.viralScore) || 0)),
      hookBanner: requestDraft.hookBanner || '',
      keywords: Array.isArray(requestDraft.keywords) ? requestDraft.keywords : [],
      hashtags: Array.isArray(requestDraft.hashtags) ? requestDraft.hashtags : [],
      description: requestDraft.description || '',
    };

    // Optimistic patch, then true acknowledgement. Dirty stays set until the
    // API answers, so the footer never claims a failed save succeeded.
    patchClip(clip.id, patch, { persist: false });
    try {
      const saved = await clipService.updateClip(clip.id, patch);
      const reconciled = saved && typeof saved === 'object' ? saved : { ...clip, ...patch };
      patchClip(clip.id, reconciled, { persist: false });
      // Reconcile the editor only if the user did not type a newer edit while
      // the request was in flight; otherwise keep that edit dirty.
      if (draftRef.current === requestDraft) {
        setDraft(toDraft(reconciled));
        setIsDirty(false);
      }
      setSavedAt(new Date().toISOString());
      return reconciled;
    } catch (error) {
      patchClip(clip.id, clip, { persist: false });
      throw error;
    }
  }, [draft, clip, patchClip]);

  /** A clip is exportable once its project has finished processing. */
  const canExport = project?.status === PROJECT_STATUS.READY;

  return {
    clip,
    project,
    draft,
    preset,
    aspect,
    bounds,
    isDirty: dirty,
    savedAt,
    canExport,
    revert,
    save,
    update,
    setTrim,
    setTitle,
    setCaptionText,
    setCaptionPreset,
    setAspectRatio,
    setCaptionPosition,
    setCaptionSegments,
    setCaptionSettings,
    setExportSettings,
    setMeta,
    setClipStatus,
  };
}
