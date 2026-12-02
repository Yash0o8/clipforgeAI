import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CLIP_LIMITS } from '../../utils/constants.js';
import { formatClock } from '../../utils/formatDuration.js';

/** Zoom levels: 1 = whole source, higher = tighter view around the playhead. */
const ZOOM_LEVELS = [1, 2, 4, 8, 16];

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Draggable trim handles for a clip window.
 *
 * Pointer drag and keyboard (arrows / Home / End) both work, because a
 * frame-accurate trim is unusable with a mouse alone. Each handle is a
 * `role="slider"` with its own accessible value. Zoom keeps the playhead in
 * view without changing the underlying clip times, and optional snapping pulls
 * a handle to an analysis marker (spike/cut/SFX) for a meaningful trim point.
 */
export function ClipTimeline({
  startSec,
  endSec,
  sourceDuration,
  playheadSec,
  onChange,
  onScrub,
  markers = [],
  showMarkers = true,
  snapToMarkers = false,
  className = '',
}) {
  const trackRef = useRef(null);
  const [dragging, setDragging] = useState(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [zoomIndex, setZoomIndex] = useState(0);

  const zoom = ZOOM_LEVELS[zoomIndex];
  const viewSpan = sourceDuration > 0 ? sourceDuration / zoom : 1;
  // Freeze the viewport while trimming: otherwise the ruler slides under the
  // pointer on every playback tick and the handle appears to escape the cursor.
  const followTime = dragging === 'start'
    ? startSec
    : dragging === 'end'
      ? endSec
      : (playheadSec ?? startSec);
  const viewStart = useMemo(() => {
    if (sourceDuration <= 0) return 0;
    if (zoom === 1) return 0;
    const half = viewSpan / 2;
    return clamp(followTime - half, 0, Math.max(0, sourceDuration - viewSpan));
  }, [zoom, viewSpan, sourceDuration, followTime]);
  const viewEnd = viewStart + viewSpan;

  const toPercent = useCallback(
    (seconds) => (viewSpan > 0 ? ((seconds - viewStart) / viewSpan) * 100 : 0),
    [viewSpan, viewStart]
  );

  /** Map a client X position into the visible time window. */
  const positionToSeconds = useCallback(
    (clientX, rect) => {
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      return viewStart + ratio * viewSpan;
    },
    [viewStart, viewSpan]
  );

  /** Pull a value to a nearby marker when snapping is enabled. */
  const snap = useCallback(
    (seconds) => {
      if (!snapToMarkers || !markers.length) return seconds;
      let best = seconds;
      // A fixed time radius keeps snapping predictable at every zoom level.
      let bestDistance = Math.min(0.25, viewSpan * 0.02);
      for (const marker of markers) {
        const t = Number(marker?.t);
        if (!Number.isFinite(t)) continue;
        const distance = Math.abs(t - seconds);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = t;
        }
      }
      return best;
    },
    [markers, snapToMarkers, viewSpan]
  );

  /* --- Pointer dragging ------------------------------------------------- */

  const startDrag = useCallback(
    (edge) => (event) => {
      event.preventDefault();
      event.stopPropagation();
      setDragging(edge);
      trackRef.current?.setPointerCapture?.(event.pointerId);
    },
    []
  );

  useEffect(() => {
    if (!dragging) return undefined;

    const onPointerMove = (event) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect) return;
      onChange(dragging, snap(positionToSeconds(event.clientX, rect)));
    };

    const onPointerUp = () => setDragging(null);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [dragging, onChange, positionToSeconds, snap]);

  /** Scrub continuously when the empty part of the track is dragged. */
  const onTrackPointerDown = useCallback(
    (event) => {
      if (event.button != null && event.button !== 0) return;
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect) return;
      event.preventDefault();
      setScrubbing(true);
      trackRef.current?.setPointerCapture?.(event.pointerId);
      onScrub?.(positionToSeconds(event.clientX, rect));
    },
    [onScrub, positionToSeconds]
  );

  useEffect(() => {
    if (!scrubbing) return undefined;

    const onPointerMove = (event) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (rect) onScrub?.(positionToSeconds(event.clientX, rect));
    };
    const onPointerUp = () => setScrubbing(false);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [scrubbing, onScrub, positionToSeconds]);

  /* --- Keyboard --------------------------------------------------------- */

  /** Arrow keys nudge; Shift multiplies for coarse moves. */
  const onHandleKeyDown = useCallback(
    (edge) => (event) => {
      const step = event.shiftKey ? 5 : CLIP_LIMITS.SNAP;
      const current = edge === 'start' ? startSec : endSec;
      let next;

      switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowDown':
          next = current - step;
          break;
        case 'ArrowRight':
        case 'ArrowUp':
          next = current + step;
          break;
        case 'Home':
          next = edge === 'start' ? 0 : startSec + CLIP_LIMITS.MIN_DURATION;
          break;
        case 'End':
          next = edge === 'start' ? endSec - CLIP_LIMITS.MIN_DURATION : sourceDuration;
          break;
        case 'PageDown':
          next = current - 15;
          break;
        case 'PageUp':
          next = current + 15;
          break;
        default:
          return;
      }

      event.preventDefault();
      onChange(edge, snap(clamp(next, 0, sourceDuration)));
    },
    [endSec, onChange, sourceDuration, startSec, snap]
  );

  /** The ruler itself is a slider so keyboard users can move the playhead. */
  const onTrackKeyDown = useCallback(
    (event) => {
      const step = event.shiftKey ? 5 : CLIP_LIMITS.SNAP;
      const current = clamp(playheadSec ?? startSec, startSec, endSec);
      let next;

      switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowDown':
          next = current - step;
          break;
        case 'ArrowRight':
        case 'ArrowUp':
          next = current + step;
          break;
        case 'Home':
          next = startSec;
          break;
        case 'End':
          next = endSec;
          break;
        case 'PageDown':
          next = current - 5;
          break;
        case 'PageUp':
          next = current + 5;
          break;
        case '0':
          event.preventDefault();
          setZoomIndex(0);
          return;
        default:
          return;
      }

      event.preventDefault();
      onScrub?.(clamp(next, startSec, endSec));
    },
    [endSec, onScrub, playheadSec, startSec]
  );

  /** `0` zooms back to the whole source, matching common desktop editors. */
  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== '0' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target?.closest?.(
          'input, textarea, select, button, a, [contenteditable="true"], [role="slider"], [role="dialog"]'
        )
      ) {
        return;
      }
      event.preventDefault();
      setZoomIndex(0);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const duration = endSec - startSec;
  const left = toPercent(startSec);
  const width = toPercent(duration);

  return (
    <div className={className}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <p className="tabular text-[11.5px] text-faint">
          Trim window{' '}
          <span className="font-medium text-secondary">
            {formatClock(startSec)} – {formatClock(endSec)}
          </span>
        </p>
        <div className="flex items-center gap-1.5">
          <span className="tabular text-[11.5px] text-faint">
            <span className="font-medium text-secondary">{formatClock(duration)}</span> of{' '}
            {formatClock(sourceDuration)}
          </span>
          <button
            type="button"
            onClick={() => setZoomIndex((i) => Math.max(0, i - 1))}
            disabled={zoomIndex === 0}
            aria-label="Zoom out timeline"
            className="rounded border border-line px-1.5 text-[11px] text-secondary hover:text-primary disabled:opacity-40"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => setZoomIndex(0)}
            aria-label="Fit whole video"
            className="rounded border border-line px-1.5 text-[11px] text-secondary hover:text-primary"
          >
            Fit
          </button>
          <button
            type="button"
            onClick={() => setZoomIndex((i) => Math.min(ZOOM_LEVELS.length - 1, i + 1))}
            disabled={zoomIndex === ZOOM_LEVELS.length - 1}
            aria-label="Zoom in timeline"
            className="rounded border border-line px-1.5 text-[11px] text-secondary hover:text-primary disabled:opacity-40"
          >
            +
          </button>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-faint">
        <label className="flex items-center gap-1.5">
          <span>In</span>
          <input
            key={`start-${startSec}`}
            type="number"
            min={0}
            max={sourceDuration}
            step={CLIP_LIMITS.SNAP}
            defaultValue={Number(startSec.toFixed(2))}
            inputMode="decimal"
            onBlur={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isFinite(value)) onChange('start', clamp(value, 0, sourceDuration));
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
            aria-label="Clip start time in seconds"
            className="tabular w-20 rounded border border-line bg-ink-925 px-1.5 py-0.5 text-[11px] text-secondary focus-visible:outline-2 focus-visible:outline-amber-300"
          />
        </label>
        <label className="flex items-center gap-1.5">
          <span>Out</span>
          <input
            key={`end-${endSec}`}
            type="number"
            min={0}
            max={sourceDuration}
            step={CLIP_LIMITS.SNAP}
            defaultValue={Number(endSec.toFixed(2))}
            inputMode="decimal"
            onBlur={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isFinite(value)) onChange('end', clamp(value, 0, sourceDuration));
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
            }}
            aria-label="Clip end time in seconds"
            className="tabular w-20 rounded border border-line bg-ink-925 px-1.5 py-0.5 text-[11px] text-secondary focus-visible:outline-2 focus-visible:outline-amber-300"
          />
        </label>
        <span className="tabular ml-auto">
          Playhead <span className="font-medium text-secondary">{formatClock(playheadSec ?? 0)}</span>
        </span>
      </div>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label="Playhead position"
        aria-valuemin={Number(startSec.toFixed(2))}
        aria-valuemax={Number(endSec.toFixed(2))}
        aria-valuenow={Number((playheadSec ?? startSec).toFixed(2))}
        aria-valuetext={`${formatClock(playheadSec ?? startSec)} of clip`}
        onPointerDown={onTrackPointerDown}
        onKeyDown={onTrackKeyDown}
        className="group relative h-14 cursor-crosshair touch-none select-none overflow-hidden rounded-md bg-ink-925 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 sm:h-12"
      >
        {/* Visible ruler with labelled ticks, so a trim point has a reference. */}
        <div aria-hidden className="absolute inset-x-0 top-0 flex justify-between px-0">
          {Array.from({ length: 11 }, (_, index) => (
            <span
              key={index}
              className={`w-px ${index % 5 === 0 ? 'h-3 bg-line-strong' : 'h-1.5 bg-line'}`}
            />
          ))}
        </div>
        {[0, 0.25, 0.5, 0.75, 1].map((fraction) => (
          <span
            key={fraction}
            aria-hidden
            className="tabular pointer-events-none absolute top-3.5 -translate-x-1/2 text-[8px] text-faint first:translate-x-0 last:-translate-x-full sm:text-[9px]"
            style={{ left: `${fraction * 100}%` }}
          >
            {formatClock(viewStart + viewSpan * fraction)}
          </span>
        ))}

        {/* Analysis markers: spikes/cuts/dead-air help users see attractive areas */}
        {showMarkers && markers.map((m, i) => {
          const t = Number(m.t);
          if (!Number.isFinite(t) || t < viewStart - viewSpan || t > viewEnd + viewSpan) return null;
          const color =
            m.type === 'spike' ? 'bg-amber-400/80' :
            m.type === 'scene' ? 'bg-cyan-400/70' :
            m.type === 'sfx' ? 'bg-fuchsia-400/80' :
            m.type === 'dead' ? 'bg-rose-400/45' : 'bg-white/30';
          const w = m.type === 'dead' ? Math.max(0.4, toPercent(Number(m.end || t) - t)) : 0.2;
          return (
            <span
              key={`${m.type}-${i}-${t}`}
              aria-hidden
              title={m.label || m.type}
              className={`pointer-events-none absolute inset-y-1 rounded-sm ${color}`}
              style={{ left: `${toPercent(t)}%`, width: `${w}%`, minWidth: m.type === 'dead' ? undefined : 2 }}
            />
          );
        })}

        {/* Selected window */}
        <div
          className="absolute inset-y-1 rounded border border-brand-500/40 bg-brand-500/15"
          style={{ left: `${left}%`, width: `${Math.max(width, 0.5)}%` }}
        />

        {/* Playhead */}
        {playheadSec != null && playheadSec >= viewStart && playheadSec <= viewEnd && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 w-px bg-brand-300"
            style={{ left: `${toPercent(playheadSec)}%` }}
          />
        )}

        {['start', 'end'].map((edge) => {
          const value = edge === 'start' ? startSec : endSec;
          if (value < viewStart - viewSpan || value > viewEnd + viewSpan) return null;
          return (
            <button
              key={edge}
              type="button"
              role="slider"
              aria-label={edge === 'start' ? 'Clip start time' : 'Clip end time'}
              aria-valuemin={0}
              aria-valuemax={Math.round(sourceDuration)}
              aria-valuenow={Number(value.toFixed(1))}
              aria-valuetext={formatClock(value)}
              tabIndex={0}
              onPointerDown={startDrag(edge)}
              onKeyDown={onHandleKeyDown(edge)}
              className="absolute inset-y-0 z-10 flex w-10 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 sm:w-5"
              style={{ left: `${toPercent(value)}%` }}
            >
              <span
                aria-hidden
                className={`h-5 w-1.5 rounded-full border transition-colors ${
                  dragging === edge
                    ? 'border-brand-200 bg-brand-200'
                    : 'border-brand-300 bg-brand-500 hover:border-brand-200'
                }`}
              />
            </button>
          );
        })}
      </div>

      <p className="mt-2 text-[11px] text-faint">
        Drag a handle or scrub the ruler. Arrow keys step 0.1s (Shift 5s), Home/End jump to the
        edges, and 0 fits the whole video.
      </p>
    </div>
  );
}
