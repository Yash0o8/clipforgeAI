import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Captions, Film, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { CAPTION_PRESET_MAP } from '../../utils/constants.js';
import { formatClock } from '../../utils/formatDuration.js';

/**
 * Observe an element's content box.
 * Used to size the preview frame exactly, so the aspect-ratio box is always a
 * true match of the chosen ratio without letterboxing artefacts.
 */
function useElementSize(ref) {
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((current) =>
        // Sub-pixel churn from scrollbars would otherwise re-render constantly.
        Math.abs(current.width - width) < 1 && Math.abs(current.height - height) < 1
          ? current
          : { width, height }
      );
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return size;
}

/**
 * Word timings for the caption overlay.
 *
 * When the caption text still matches a transcript segment, its real word-level
 * timings are reused, which is what makes the Karaoke preset accurate. Once the
 * user edits the caption the timings no longer apply, so words are spread
 * evenly across the clip instead.
 */
function useCaptionWords(clip, captionText, timingWindow = null) {
  return useMemo(() => {
    const start = timingWindow?.startSec ?? clip?.startSec ?? 0;
    const end = timingWindow?.endSec ?? clip?.endSec ?? start;
    const text = (captionText ?? '').trim();

    if (!text) return [];

    const match = clip?.transcript?.find((segment) => segment.text === text);
    if (match?.words?.length) return match.words;

    const tokens = text.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    const totalChars = tokens.reduce((sum, token) => sum + token.length, 0) || 1;
    const span = Math.max(0.4, end - start);
    let cursor = start;

    return tokens.map((token, index) => {
      const share = (token.length / totalChars) * span;
      const wordStart = cursor;
      const wordEnd = index === tokens.length - 1 ? end : Math.min(end, cursor + share);
      cursor = wordEnd;
      return { text: token, startSec: wordStart, endSec: Math.max(wordStart + 0.03, wordEnd) };
    });
  }, [clip?.startSec, clip?.endSec, clip?.transcript, captionText, timingWindow?.startSec, timingWindow?.endSec]);
}

/** Deterministic hue per clip, so posters stay recognisable across reloads. */
function posterHues(seed = 0) {
  const hue = 250 + (seed % 90); // violet -> indigo -> blue
  return {
    from: `hsl(${hue} 55% 16%)`,
    via: `hsl(${(hue + 18) % 360} 48% 11%)`,
    to: 'hsl(250 45% 7%)',
    accent: `hsl(${hue} 85% 72%)`,
  };
}

/** Decorative frame used when no real media can be shown. */
function PosterFrame({ seed, label, sublabel, aspectValue }) {
  const hues = posterHues(seed);

  return (
    <div
      className="relative h-full w-full overflow-hidden"
      style={{
        aspectRatio: aspectValue,
        backgroundImage: `linear-gradient(150deg, ${hues.from} 0%, ${hues.via} 52%, ${hues.to} 100%)`,
      }}
    >
      {/* Diagonal accent stripe keeps flat gradients from looking empty. */}
      <div
        aria-hidden
        className="absolute -inset-x-1/4 -top-1/4 h-3/4 rotate-[-18deg] opacity-30 blur-2xl"
        style={{ background: `radial-gradient(closest-side, ${hues.accent}, transparent)` }}
      />
      <div aria-hidden className="absolute inset-0 bg-grid opacity-40" />

      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
        <Film aria-hidden className="size-5 text-white/35" />
        <p className="line-clamp-2 text-[11.5px] leading-snug font-medium text-white/75">{label}</p>
        {sublabel && <p className="tabular text-[10px] text-white/40">{sublabel}</p>}
      </div>
    </div>
  );
}

/** Reject `null`/`''`, which `Number()` would silently turn into a zero cue. */
function finiteSeconds(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The currently active manual cue, shared by the overlay and a11y mirror. */
function activeCaptionSegment(clip, currentTime) {
  return (
    (clip?.caption?.segments ?? []).find((segment) => {
      const start = finiteSeconds(segment?.startSec);
      const end = finiteSeconds(segment?.endSec);
      return start !== null && end !== null && currentTime >= start && currentTime < end;
    }) ?? null
  );
}

/**
 * Caption overlay rendered inside the preview frame.
 * Renders nothing when the caption text is empty.
 */
function CaptionOverlay({ clip, preset, captionText, caption, currentTime, frameWidth, position }) {
  // Manual caption segments are now part of the preview, not just the export.
  // The full caption remains the fallback outside any timed segment.
  const activeSegment = useMemo(
    () => activeCaptionSegment(clip, currentTime),
    [clip, currentTime]
  );
  const displayText = activeSegment?.text?.trim() ? activeSegment.text : captionText;
  const words = useCaptionWords(clip, displayText, activeSegment);
  const style = preset?.style ?? CAPTION_PRESET_MAP.clean.style;

  if (!displayText?.trim()) return null;

  const fontSize = Math.max(9, style.size * frameWidth);
  const shared = {
    fontSize,
    fontWeight: style.weight,
    lineHeight: 1.18,
    textAlign: 'center',
    textTransform: style.transform,
    color: style.color,
    background: style.background,
    borderRadius: style.radius,
    padding: style.padding,
    textShadow: style.shadow === 'none' ? undefined : style.shadow,
  };

  // The user's vertical-position choice wins over the preset default so the
  // preview matches what the export will actually burn in.
  const anchorPosition = position || style.position || 'lower';
  const anchor =
    anchorPosition === 'top'
      ? 'items-start pt-[12%]'
      : anchorPosition === 'center' || anchorPosition === 'divider'
        ? 'items-center'
        : 'items-end pb-[13%]';

  // Karaoke highlights whichever word the playhead is inside.
  const activeIndex = style.karaoke
    ? words.findIndex((word) => currentTime >= word.startSec && currentTime < word.endSec)
    : -1;

  const keywordSet = new Set(
    (clip?.keywords || clip?.meta?.keywords || [])
      .map((k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, ''))
      .filter(Boolean)
  );
  const keywordHighlight = caption?.keywordHighlight ?? clip?.caption?.keywordHighlight ?? false;
  const highlightColor = caption?.highlightColor || style.highlight || '#fde68a';

  const renderHighlightedText = (text) =>
    text.split(/(\s+)/).map((part, i) => {
      if (!part.trim()) return <span key={i}>{part}</span>;
      const norm = part.toLowerCase().replace(/[^a-z0-9]/g, '');
      const isKeyword = keywordHighlight && norm && keywordSet.has(norm);
      return (
        <span
          key={i}
          style={
            isKeyword
              ? {
                  color: highlightColor,
                  textShadow: `0 0 18px ${highlightColor}`,
                  display: 'inline-block',
                  transform: preset?.id === 'hormozi' ? 'scale(1.06)' : undefined,
                }
              : undefined
          }
        >
          {part}
        </span>
      );
    });

  const hormoziPop = preset?.id === 'hormozi';

  return (
    <div className={`pointer-events-none absolute inset-0 flex justify-center px-4 ${anchor}`}>
      {style.karaoke ? (
        <p className="inline max-w-full" style={shared}>
          {words.map((word, index) => {
            const active = index === activeIndex;
            const norm = word.text.toLowerCase().replace(/[^a-z0-9]/g, '');
            const isKeyword = keywordHighlight && norm && keywordSet.has(norm);
            const activeColor = caption?.highlightColor || style.highlight || highlightColor;
            return (
              <span
                key={`${word.text}-${index}`}
                className="transition-all duration-100"
                style={{
                  color: active ? activeColor : isKeyword ? highlightColor : style.color,
                  textShadow: active
                    ? `0 0 18px ${activeColor}, 0 2px 10px rgba(0,0,0,0.6)`
                    : isKeyword
                      ? `0 0 12px ${highlightColor}`
                      : shared.textShadow,
                  opacity: active || activeIndex === -1 ? 1 : 0.72,
                  display: 'inline-block',
                  transform: active && hormoziPop ? 'scale(1.08) translateY(-1px)' : 'scale(1)',
                }}
              >
                {word.text}
                {index < words.length - 1 ? ' ' : ''}
              </span>
            );
          })}
        </p>
      ) : (
        <p className="inline max-w-full" style={shared}>
          {renderHighlightedText(displayText)}
        </p>
      )}
    </div>
  );
}

/**
 * Clip preview surface.
 *
 * Renders a real `<video>` when the source file is available in this browser
 * (i.e. the user uploaded it during this session), and an honest poster
 * placeholder otherwise — never a fabricated still.
 *
 * @param {object} props
 * @param {object} props.clip
 * @param {string|null} [props.sourceUrl]  `blob:` URL of the local file.
 * @param {string} [props.variant]          'player' | 'poster'
 * @param {number} [props.currentTime]      Playhead, seconds.
 * @param {boolean} [props.isPlaying]
 * @param {() => void} [props.onTogglePlay]            Transport button.
 * @param {(playing: boolean) => void} [props.onPlayingChange]  Reports real playback state.
 * @param {(seconds: number) => void} [props.onTimeUpdate]  Reports the playhead.
 * @param {number} [props.seekTo]         Seek target; applied when it changes.
 * @param {object} [props.preset]         Caption preset from constants.
 * @param {string} [props.captionText]
 * @param {boolean} [props.showCaptions]
 * @param {boolean} [props.autoPlay]   Start muted playback on mount.
 * @param {number} [props.timeBase]   Media-time offset of the loaded file.
 */
export function ClipPreview({
  clip,
  sourceUrl,
  variant = 'player',
  currentTime = 0,
  isPlaying = false,
  onTogglePlay,
  onPlayingChange,
  onTimeUpdate,
  seekTo,
  preset,
  captionText,
  captionPosition,
  showCaptions = true,
  onToggleCaptions,
  autoPlay = false,
  timeBase = 0,
  backgroundUrl = null,
  facecamUrl = null,
  renderMode = null,
  facecamEnabled = false,
  facecamBox = null,
  shortsLayout = 'top_band',
  shortsFaceBox = null,
  renderReady = false,
  className = '',
}) {
  const containerRef = useRef(null);
  const videoRef = useRef(null);
  const shortsFaceRef = useRef(null);
  const captionDescriptionId = useId();
  const { width, height } = useElementSize(containerRef);
  const [muted, setMuted] = useState(false);
  const [showGuides, setShowGuides] = useState(false);
  const [mediaErrorKey, setMediaErrorKey] = useState(null);
  const [retryKey, setRetryKey] = useState(0);

  // A previous source failure must not paint a poster over a working render.
  const sourceKey = `${sourceUrl ?? ''}|${retryKey}`;
  const mediaError = mediaErrorKey === sourceKey;
  const markMediaError = useCallback(() => setMediaErrorKey(sourceKey), [sourceKey]);
  const clearMediaError = useCallback(() => setMediaErrorKey(null), []);

  const aspectValue = clip?.aspectRatio === '1:1' ? 1 : clip?.aspectRatio === '16:9' ? 16 / 9 : 9 / 16;
  const mode = renderMode ?? clip?.renderMode ?? clip?.export?.renderMode ?? 'default';
  const isSplit = mode === 'split_screen' && !renderReady;
  const isShorts = mode === 'shorts_facecam' && !renderReady;
  const shortsCorner = isShorts && shortsLayout === 'corner_pip';
  const showFacecam = mode === 'gaming' && facecamEnabled && Boolean(facecamUrl) && !renderReady;
  const box = facecamBox ?? clip?.facecamBox ?? { x: 0.72, y: 0.04, w: 0.24, h: 0.24 };
  const faceBox = shortsFaceBox ?? box ?? { x: 0.68, y: 0.05, w: 0.28, h: 0.24 };

  // Exact frame box: fit the ratio inside the measured container.
  const frameWidth = width > 0 ? Math.min(width, height * aspectValue) : 0;
  const frameHeight = frameWidth > 0 ? frameWidth / aspectValue : 0;

  const hasSource = Boolean(sourceUrl) && variant === 'player';
  const showPoster = !hasSource || mediaError;

  /*
   * Media time vs. clip time.
   *
   * `clip.startSec`/`endSec` are positions in the *original* upload, so the
   * source media's clock and the clip's clock only agree when the whole upload
   * is loaded. A rendered file is already trimmed, so its timeline starts at 0
   * and every seek past the first second would fall off the end of the file.
   *
   * `timeBase` is that offset: 0 for the source upload, `clip.startSec` for a
   * render. Media time is clip time minus the base, and reports are converted
   * back so the transport, transcript and caption overlay keep sharing one
   * clock in source coordinates.
   */
  const windowStart = (clip?.startSec ?? 0) - timeBase;
  const windowEnd = (clip?.endSec ?? 0) - timeBase;
  const toMediaTime = useCallback((seconds) => seconds - timeBase, [timeBase]);

  /* --- Sync the element to the clip window and play/pause state ---------- */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasSource || !clip) return;

    // Keep playback inside the clip's window, in this file's own time.
    if (video.currentTime < windowStart || video.currentTime > windowEnd) {
      video.currentTime = Math.max(0, windowStart);
    }

    if (isPlaying) {
      // Autoplay can be refused by the browser; the paused state stays correct.
      video.play().catch(() => {});
      shortsFaceRef.current?.play().catch(() => {});
    } else {
      video.pause();
      shortsFaceRef.current?.pause();
    }
  }, [hasSource, isPlaying, clip, sourceUrl, windowStart, windowEnd]);

  /* --- External seek, driven by the timeline scrubber -------------------- */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasSource || seekTo == null) return;
    // Accept both a plain time and a { time, seq } token; the token lets the
    // editor repeat the same seek without React skipping the effect.
    const time = typeof seekTo === 'object' ? seekTo.time : seekTo;
    if (!Number.isFinite(Number(time))) return;
    const mediaTime = Math.max(0, toMediaTime(Number(time)));
    video.currentTime = mediaTime;
    if (shortsFaceRef.current) shortsFaceRef.current.currentTime = mediaTime;
  }, [seekTo, hasSource, sourceUrl, retryKey, toMediaTime]);

  /* --- Autoplay on open --------------------------------------------------- */
  // The ref guards against re-announcing on every clip change: this is a
  // once-per-mount preference. Autoplay starts muted to satisfy browser policy.
  const autoplayedRef = useRef(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasSource || !autoPlay || autoplayedRef.current) return;
    autoplayedRef.current = true;
    video.currentTime = Math.max(0, windowStart);
    video.muted = true;
    setMuted(true);
    if (shortsFaceRef.current) {
      shortsFaceRef.current.currentTime = Math.max(0, windowStart);
      shortsFaceRef.current.play().catch(() => {});
    }
    video.play().then(() => onPlayingChange?.(true)).catch(() => {});
  }, [hasSource, sourceUrl, retryKey, autoPlay, windowStart, onPlayingChange]);

  // Loop back to the clip start when the end is reached, and report the playhead.
  // requestVideoFrameCallback gives frame-accurate updates only when the browser
  // presents a new frame; `timeupdate` stays as the fallback for older browsers.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasSource || !clip) return undefined;

    // Named distinctly from the `onTimeUpdate` prop to avoid self-recursion.
    const handleTimeUpdate = () => {
      // A render with dead-air removal can be shorter than the clip window.
      const effectiveEnd = Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(windowEnd, video.duration)
        : windowEnd;
      if (video.currentTime >= effectiveEnd) {
        video.currentTime = Math.max(0, windowStart);
      }
      const faceVideo = shortsFaceRef.current;
      if (faceVideo && Math.abs(faceVideo.currentTime - video.currentTime) > 0.15) {
        faceVideo.currentTime = video.currentTime;
      }
      onTimeUpdate?.(video.currentTime + timeBase);
    };
    const handleEnded = () => onPlayingChange?.(false);

    let frameCallback = null;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const onFrame = () => {
        handleTimeUpdate();
        frameCallback = video.requestVideoFrameCallback(onFrame);
      };
      frameCallback = video.requestVideoFrameCallback(onFrame);
    } else {
      video.addEventListener('timeupdate', handleTimeUpdate);
    }
    video.addEventListener('ended', handleEnded);
    return () => {
      if (frameCallback != null && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(frameCallback);
      }
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('ended', handleEnded);
    };
  }, [hasSource, clip, sourceUrl, retryKey, onTimeUpdate, onPlayingChange, windowStart, windowEnd, timeBase]);

  // Stop decoding media the user cannot see: hidden tab or scrolled-off editor.
  useEffect(() => {
    if (!hasSource || !isPlaying) return undefined;
    const video = videoRef.current;
    if (!video) return undefined;

    const pauseIfPlaying = () => {
      if (video.paused) return;
      video.pause();
      shortsFaceRef.current?.pause();
      onPlayingChange?.(false);
    };
    const onVisibility = () => {
      if (document.hidden) pauseIfPlaying();
    };
    document.addEventListener('visibilitychange', onVisibility);

    let observer = null;
    if (containerRef.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => !entry.isIntersecting)) pauseIfPlaying();
        },
        { threshold: 0.05 }
      );
      observer.observe(containerRef.current);
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      observer?.disconnect();
    };
  }, [hasSource, isPlaying, onPlayingChange]);

  const sublabel =
    variant === 'poster'
      ? `${formatClock(clip?.startSec ?? 0)} – ${formatClock(clip?.endSec ?? 0)}`
      : null;

  // A visual overlay is not exposed to assistive tech; mirror the active cue
  // into a live region attached to the media element instead.
  const spokenCaption = useMemo(() => {
    const active = activeCaptionSegment(clip, currentTime);
    return (active?.text || captionText || clip?.caption?.text || '').trim();
  }, [clip, captionText, currentTime]);

  return (
    <div ref={containerRef} className={`relative flex h-full w-full items-center justify-center ${className}`}>
      {frameWidth > 0 && (
        <div
          className="relative overflow-hidden rounded-lg bg-black shadow-[0_18px_50px_-24px_rgba(0,0,0,0.9)]"
          style={{ width: frameWidth, height: frameHeight }}
        >
          {showCaptions && spokenCaption && (
            <p id={captionDescriptionId} className="sr-only" aria-live="polite">
              Caption: {spokenCaption}
            </p>
          )}
          {showPoster ? (
            <PosterFrame
              seed={clip?.posterSeed ?? 0}
              label={mediaError ? 'Preview unavailable' : (clip?.title ?? 'Clip')}
              sublabel={mediaError ? 'Source video could not be loaded' : sublabel}
              aspectValue={aspectValue}
            />
          ) : (
            <>
              {isShorts && !shortsCorner ? (
                <div className="absolute inset-0 grid grid-rows-[28%_72%] bg-black">
                  <div className="relative overflow-hidden border-b border-white/15 bg-black">
                    <video
                      key={`shorts-face-${retryKey}`}
                      ref={shortsFaceRef}
                      src={sourceUrl}
                      playsInline
                      preload="metadata"
                      muted
                      className="absolute inset-0 size-full cursor-pointer object-cover"
                      style={{
                        objectPosition: `${Math.round((faceBox.x + faceBox.w / 2) * 100)}% 30%`,
                      }}
                      aria-label={`Auto Shorts face preview of ${clip?.title ?? 'clip'}`}
                      onError={() => markMediaError()}
                      onLoadedData={() => clearMediaError()}
                      onLoadedMetadata={(event) => {
                        const video = event.currentTarget;
                        if (video.currentTime < windowStart || video.currentTime > windowEnd) {
                          video.currentTime = Math.max(0, windowStart);
                        }
                      }}
                    />
                    <span className="pointer-events-none absolute top-1.5 left-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-amber-200 uppercase">
                      Face · auto
                    </span>
                  </div>
                  <div className="relative overflow-hidden bg-ink-950">
                    <video
                      key={`shorts-game-${retryKey}`}
                      ref={videoRef}
                      src={sourceUrl}
                      playsInline
                      preload="metadata"
                      muted={muted}
                      className="absolute inset-0 size-full cursor-pointer object-cover"
                      aria-label={`Auto Shorts gameplay preview of ${clip?.title ?? 'clip'}`}
                      aria-describedby={showCaptions && spokenCaption ? captionDescriptionId : undefined}
                      onError={() => markMediaError()}
                      onLoadedData={() => clearMediaError()}
                      onEnded={() => onPlayingChange?.(false)}
                      onLoadedMetadata={(event) => {
                        const video = event.currentTarget;
                        if (video.currentTime < windowStart || video.currentTime > windowEnd) {
                          video.currentTime = Math.max(0, windowStart);
                        }
                      }}
                    />
                    <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-white/70 uppercase">
                      Gameplay
                    </span>
                  </div>
                </div>
              ) : isShorts && shortsCorner ? (
                <>
                  <video
                    key={`shorts-base-${retryKey}`}
                    ref={videoRef}
                    src={sourceUrl}
                    playsInline
                    preload="metadata"
                    muted={muted}
                    className="absolute inset-0 size-full cursor-pointer object-cover"
                    aria-label={`Auto Shorts gameplay preview of ${clip?.title ?? 'clip'}`}
                    aria-describedby={showCaptions && spokenCaption ? captionDescriptionId : undefined}
                    onError={() => markMediaError()}
                    onLoadedData={() => clearMediaError()}
                    onEnded={() => onPlayingChange?.(false)}
                    onLoadedMetadata={(event) => {
                      const video = event.currentTarget;
                      if (video.currentTime < windowStart || video.currentTime > windowEnd) {
                        video.currentTime = Math.max(0, windowStart);
                      }
                    }}
                  />
                  <video
                    key={`shorts-corner-face-${retryKey}`}
                    ref={shortsFaceRef}
                    src={sourceUrl}
                    playsInline
                    preload="metadata"
                    muted
                    className="absolute z-10 rounded-lg border border-white/25 object-cover shadow-[0_8px_24px_rgba(0,0,0,0.6)]"
                    style={{
                      left: `${faceBox.x * 100}%`,
                      top: `${faceBox.y * 100}%`,
                      width: `${faceBox.w * 100}%`,
                      height: `${faceBox.h * 100}%`,
                    }}
                    aria-label={`Auto Shorts facecam preview of ${clip?.title ?? 'clip'}`}
                    onError={() => markMediaError()}
                    onLoadedData={() => clearMediaError()}
                  />
                </>
              ) : isSplit ? (
                <div className="absolute inset-0 grid grid-rows-2 bg-black">
                  <div className="relative overflow-hidden bg-black">
                    <video
                      key={`split-source-${retryKey}`}
                      ref={videoRef}
                      src={sourceUrl}
                      playsInline
                      preload="metadata"
                      muted={muted}
                      className="absolute inset-0 size-full cursor-pointer object-cover"
                      aria-label={`Preview of ${clip?.title ?? 'clip'}`}
                      aria-describedby={showCaptions && spokenCaption ? captionDescriptionId : undefined}
                      onError={() => markMediaError()}
                      onLoadedData={() => clearMediaError()}
                      onEnded={() => onPlayingChange?.(false)}
                      onLoadedMetadata={(event) => {
                        // Some browsers ignore currentTime before metadata exists.
                        const video = event.currentTarget;
                        if (video.currentTime < windowStart || video.currentTime > windowEnd) {
                          video.currentTime = Math.max(0, windowStart);
                        }
                      }}
                    />
                  </div>
                  <div className="relative overflow-hidden border-t border-white/10 bg-ink-950">
                    {backgroundUrl ? (
                      <video src={backgroundUrl} muted loop autoPlay playsInline preload="metadata" className="absolute inset-0 size-full object-cover" />
                    ) : (
                      <div className="absolute inset-0 flex items-center justify-center bg-[radial-gradient(circle_at_top,_rgba(124,58,237,0.22),_transparent_55%),linear-gradient(180deg,_rgba(20,20,32,0.95),_rgba(8,8,14,1))] text-[10px] text-white/45">
                        Select gameplay background
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <video
                    key={`source-${retryKey}`}
                    ref={videoRef}
                    src={sourceUrl}
                    playsInline
                    preload="metadata"
                    muted={muted}
                    className="absolute inset-0 size-full cursor-pointer object-contain"
                    aria-label={`Preview of ${clip?.title ?? 'clip'}`}
                    aria-describedby={showCaptions && spokenCaption ? captionDescriptionId : undefined}
                    onError={() => markMediaError()}
                    onLoadedData={() => clearMediaError()}
                    onEnded={() => onPlayingChange?.(false)}
                    onLoadedMetadata={(event) => {
                      const video = event.currentTarget;
                      if (video.currentTime < windowStart || video.currentTime > windowEnd) {
                        video.currentTime = Math.max(0, windowStart);
                      }
                    }}
                  />
                  {showFacecam ? (
                    <video
                      src={facecamUrl}
                      muted
                      loop
                      autoPlay
                      playsInline
                      preload="metadata"
                      className="absolute z-10 rounded-md border border-white/20 object-cover shadow-lg"
                      style={{
                        left: `${box.x * 100}%`,
                        top: `${box.y * 100}%`,
                        width: `${box.w * 100}%`,
                        height: `${box.h * 100}%`,
                      }}
                    />
                  ) : null}
                </>
              )}
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); setMuted((m) => !m); }}
                className="absolute right-2 bottom-2 z-20 rounded-md bg-black/55 p-1.5 text-white/90 hover:bg-black/70"
                aria-label={muted ? 'Unmute preview' : 'Mute preview'}
                title={muted ? 'Unmute' : 'Mute'}
              >
                {muted ? <VolumeX aria-hidden className="size-4" /> : <Volume2 aria-hidden className="size-4" />}
              </button>
            </>
          )}

          {showCaptions && frameWidth > 0 && !renderReady && (
            <CaptionOverlay
              clip={clip}
              preset={preset}
              caption={clip?.caption}
              captionText={captionText ?? clip?.caption?.text}
              position={isShorts ? 'center' : (captionPosition ?? clip?.caption?.position)}
              currentTime={currentTime}
              frameWidth={frameWidth}
            />
          )}

          {/* Safe-area / composition guides, useful for social UI overlays. */}
          {showGuides && (
            <div aria-hidden className="pointer-events-none absolute inset-0 z-10">
              <div className="absolute inset-x-[8%] inset-y-[10%] border border-dashed border-white/25" />
              <div className="absolute inset-x-[8%] bottom-[20%] border-t border-dashed border-white/20" />
              <div className="absolute inset-y-0 left-1/3 border-l border-white/10" />
              <div className="absolute inset-y-0 left-2/3 border-l border-white/10" />
              {isSplit && (
                <div className="absolute inset-x-0 top-1/2 border-t-2 border-dashed border-cyan-300/60" />
              )}
              {isShorts && !shortsCorner && (
                <div className="absolute inset-x-0 top-[28%] border-t-2 border-dashed border-amber-300/60" />
              )}
            </div>
          )}

          {(clip?.hookBanner || clip?.hook) &&
            !renderReady &&
            (currentTime - (clip?.startSec ?? 0)) >= 0 &&
            (currentTime - (clip?.startSec ?? 0)) <= 3 && (
              <div className="pointer-events-none absolute inset-x-0 top-[5%] z-20 flex justify-center px-4">
                <span className="rounded-md border border-white/10 bg-black/60 px-3 py-1.5 text-center text-[11px] font-extrabold tracking-[0.08em] text-white uppercase shadow-[0_4px_18px_rgba(0,0,0,0.5)] backdrop-blur-[1px]">
                  {clip.hookBanner || clip.hook}
                </span>
              </div>
            )}

          {/* Source chip: a finished render already has captions baked in. */}
          <span className="tabular absolute top-2 left-2 z-20 rounded bg-black/55 px-1.5 py-0.5 text-[10px] font-medium text-white/80 backdrop-blur-sm">
            {renderReady ? 'Exact preview' : 'Draft preview'}
          </span>

          {/* Duration chip, bottom-left. */}
          {clip?.durationSec > 0 && (
            <span className="tabular absolute bottom-2 left-2 z-20 rounded bg-scrim/80 px-1.5 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-sm">
              {formatClock(clip.durationSec)}
            </span>
          )}

          <div className="absolute top-2 right-2 z-30 flex gap-1">
            {onToggleCaptions && !renderReady && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleCaptions();
                }}
                aria-label={showCaptions ? 'Hide captions' : 'Show captions'}
                aria-pressed={showCaptions}
                title={showCaptions ? 'Hide captions' : 'Show captions'}
                className={`flex size-7 items-center justify-center rounded bg-black/55 text-white/80 transition-colors hover:bg-black/70 ${showCaptions ? 'text-brand-200' : ''}`}
              >
                <Captions aria-hidden className="size-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setShowGuides((value) => !value);
              }}
              aria-label={showGuides ? 'Hide composition guides' : 'Show composition guides'}
              aria-pressed={showGuides}
              title={showGuides ? 'Hide guides' : 'Guides'}
              className="rounded bg-black/55 px-1.5 py-0.5 text-[10px] font-medium text-white/80 hover:bg-black/70"
            >
              {showGuides ? 'Guides on' : 'Guides'}
            </button>
          </div>

          {hasSource && !mediaError && (
            <button
              type="button"
              onClick={() => onTogglePlay?.()}
              aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
              className="absolute inset-0 flex items-center justify-center focus-visible:outline-2 focus-visible:outline-amber-300"
            >
              {!isPlaying && (
                <span className="flex size-12 items-center justify-center rounded-full bg-scrim/60 text-white backdrop-blur-sm transition-transform hover:scale-105">
                  <Play aria-hidden className="size-5 translate-x-0.5 fill-current" />
                </span>
              )}
              {isPlaying && (
                <span className="absolute right-2 bottom-2 flex size-8 items-center justify-center rounded-full bg-scrim/60 text-white backdrop-blur-sm">
                  <Pause aria-hidden className="size-3.5 fill-current" />
                </span>
              )}
            </button>
          )}
        </div>
      )}

      {/* Explains why a poster is being shown rather than real footage. */}
      {showPoster && variant === 'player' && (
        <div className="absolute right-2 bottom-1 flex items-center gap-2 text-[10px] text-white/45">
          <span className="flex items-center gap-1">
            <Captions aria-hidden className="size-3" />
            {mediaError ? 'Source unavailable — poster shown' : 'Preview unavailable'}
          </span>
          {mediaError && (
            <button
              type="button"
              onClick={() => {
                clearMediaError();
                setRetryKey((value) => value + 1);
              }}
              className="rounded border border-white/20 px-1.5 py-0.5 font-medium text-white/70 transition-colors hover:border-white/40 hover:text-white"
            >
              Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}
