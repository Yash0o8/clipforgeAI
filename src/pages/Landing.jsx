import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Captions, Link2, Scissors, Sparkles, Wand2 } from 'lucide-react';
import { useToast } from '../hooks/useToast.js';
import { startYoutubeDemo } from '../services/demoService.js';
import { FAQ_ITEMS, SUPPORTED_PLATFORMS } from '../utils/constants.js';

/**
 * Cinematic landing page. Palette: Ink (base) · Violet (AI) · Amber (projector light).
 * Fonts (Fraunces + Manrope) are loaded in index.html.
 */

const TRACKS = [
  { label: 'Video', color: 'var(--violet)', clips: [[4, 22], [26, 30], [58, 36]] },
  { label: 'Hinglish captions', color: 'var(--amber)', clips: [[8, 18], [30, 24], [60, 28]] },
  { label: 'Gameplay loop', color: 'var(--violet-soft)', clips: [[4, 92]] },
];

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function EditorMock() {
  return (
    <div className="cf-card mx-auto w-full max-w-4xl overflow-hidden text-left shadow-[0_40px_120px_-30px_rgba(124,92,255,.5)]">
      <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-2.5 text-xs text-[var(--muted)]">
        <span className="size-2.5 rounded-full bg-[var(--amber)]" />
        <span className="size-2.5 rounded-full bg-[var(--violet)]" />
        <span className="size-2.5 rounded-full bg-[var(--violet-soft)]" />
        <span className="ml-3 truncate">stream_highlight_final.mp4 — AI edit</span>
      </div>

      <div className="grid gap-4 p-4 sm:grid-cols-[200px_1fr]">
        {/* 9:16 preview */}
        <div className="relative mx-auto aspect-[9/16] w-40 overflow-hidden rounded-xl border border-[var(--line)] bg-gradient-to-b from-[var(--ink-3)] to-[#2a1a52] sm:w-full">
          <div className="absolute inset-x-0 top-0 h-1/2 bg-[radial-gradient(circle_at_50%_60%,rgba(255,179,71,.45),transparent_65%)]" />
          <div className="absolute inset-x-0 bottom-0 h-[38%] bg-[repeating-linear-gradient(90deg,rgba(124,92,255,.35)_0_14px,rgba(124,92,255,.15)_14px_28px)]" />
          <p className="absolute inset-x-3 top-[52%] text-center text-[13px] font-extrabold leading-tight text-white [text-shadow:0_2px_10px_#000]">
            Bhai ye clutch <span className="text-[var(--amber)]">dekh</span> kya hua!
          </p>
        </div>

        {/* timeline */}
        <div className="flex flex-col justify-center gap-3">
          <div className="flex flex-wrap gap-2 text-xs text-[var(--muted)]">
            <span className="cf-ghost inline-flex items-center gap-1.5">
              <Wand2 aria-hidden className="size-3.5" />
              Auto highlights
            </span>
            <span className="cf-ghost inline-flex items-center gap-1.5">
              <Captions aria-hidden className="size-3.5" />
              Hinglish captions
            </span>
            <span className="cf-ghost inline-flex items-center gap-1.5">
              <Scissors aria-hidden className="size-3.5" />
              Dead-air cut
            </span>
          </div>

          <div className="relative space-y-2 rounded-xl border border-[var(--line)] bg-[var(--ink)]/70 p-3" aria-hidden>
            {TRACKS.map((track) => (
              <div key={track.label} className="relative h-7 rounded-md bg-white/[0.03]">
                {track.clips.map(([left, width], index) => (
                  <div
                    key={index}
                    className="cf-clip-in absolute top-0.5 h-6 rounded"
                    style={{ left: `${left}%`, width: `${width}%`, background: track.color, opacity: 0.85 }}
                  />
                ))}
                <span className="absolute left-2 top-1 text-[10px] font-semibold text-[#0a0a14]">
                  {track.label}
                </span>
              </div>
            ))}
            <div className="cf-playhead absolute -top-1 bottom-0 w-0.5 bg-white shadow-[0_0_14px_2px_rgba(255,255,255,.8)]" />
          </div>
        </div>
      </div>
    </div>
  );
}

export function LandingPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [status, setStatus] = useState('');
  const [urlError, setUrlError] = useState('');
  const [busy, setBusy] = useState(false);

  const onTryDemo = async (event) => {
    event.preventDefault();
    const url = youtubeUrl.trim();
    if (!url || busy) return;

    if (!isHttpUrl(url)) {
      setUrlError('Paste a full http(s) YouTube link, e.g. https://www.youtube.com/watch?v=...');
      return;
    }

    setUrlError('');
    setBusy(true);
    setStatus('Starting your free demo…');
    try {
      const project = await startYoutubeDemo(url, { onStatus: setStatus });
      navigate(`/app/projects/${project.id}/processing`);
    } catch (cause) {
      setStatus('');
      toast.error('Demo could not start', { body: cause.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cf cf-stage min-h-screen">
      <div className="cf-bar top" aria-hidden />
      <div className="cf-bar bottom" aria-hidden />
      <div className="cf-grain" aria-hidden />
      <div className="cf-glow" aria-hidden />

      <header className="relative z-10 mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 pb-4 pt-8 sm:px-6 lg:px-8">
        <a href="#main" className="skip-link z-[100] rounded-lg bg-[var(--ink-2)] px-3 py-2 text-sm">
          Skip to content
        </a>

        <Link to="/" className="cf-display text-xl font-semibold">
          ClipForge
        </Link>

        <nav aria-label="Marketing" className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-[var(--muted)]">
          <a href="#how-it-works" className="transition-colors hover:text-[var(--amber-soft)]">
            How it works
          </a>
          <a href="#faq" className="transition-colors hover:text-[var(--amber-soft)]">
            FAQ
          </a>
          <Link to="/app/billing" className="transition-colors hover:text-[var(--amber-soft)]">
            Plans &amp; credits
          </Link>
          <Link to="/app/overview" className="cf-ghost">
            Open app
          </Link>
        </nav>
      </header>

      <main id="main" tabIndex={-1} className="relative z-10 focus:outline-none">
        {/* Hero */}
        <section className="mx-auto flex max-w-6xl flex-col items-center gap-8 px-4 pb-16 pt-12 text-center sm:px-6 lg:px-8">
          <span className="cf-ghost text-xs text-[var(--violet-soft)]">
            Built for Indian gaming streamers &amp; Hindi podcasters
          </span>

          <div className="space-y-5">
            <h1 className="cf-display mx-auto max-w-4xl text-4xl font-semibold leading-[1.05] sm:text-6xl lg:text-7xl">
              Long videos in. Clips that hit hard out.
            </h1>
            <p className="mx-auto max-w-2xl text-lg text-[var(--muted)]">
              Paste a YouTube link or upload a stream. ClipForge finds the hook, cuts the dead air,
              adds Hinglish captions and stacks your story over a licensed gameplay loop — ready for
              Shorts, Reels and TikTok.
            </p>
          </div>

          <form
            onSubmit={onTryDemo}
            noValidate
            className="cf-card flex w-full max-w-2xl flex-col gap-3 p-3 sm:flex-row sm:items-center"
          >
            <label className="sr-only" htmlFor="yt-url">
              Paste a YouTube link
            </label>
            <input
              id="yt-url"
              type="url"
              value={youtubeUrl}
              onChange={(event) => {
                setYoutubeUrl(event.target.value);
                if (urlError) setUrlError('');
              }}
              placeholder="Paste a YouTube link — https://www.youtube.com/watch?v=..."
              aria-invalid={Boolean(urlError)}
              aria-describedby={urlError ? 'yt-url-error' : undefined}
              className="min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--ink)]/80 px-4 py-3.5 text-sm text-[var(--text)] placeholder:text-[var(--muted)] transition-colors focus:border-[var(--violet)] focus:outline-none"
            />
            <button type="submit" className="cf-btn" disabled={busy || !youtubeUrl.trim()}>
              <Link2 aria-hidden className="size-4" />
              {busy ? 'Working…' : 'Generate a free clip'}
            </button>
          </form>

          {urlError && (
            <p id="yt-url-error" role="alert" className="text-xs font-medium text-danger">
              {urlError}
            </p>
          )}
          <p className="text-xs text-[var(--muted)]" aria-live="polite">
            {status || 'No signup. 30 processing minutes a month with a small watermark.'}
          </p>

          <EditorMock />
        </section>

        {/* Platforms */}
        <section className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:px-8">
          <h2 className="cf-display text-3xl font-semibold">Built for every platform</h2>
          <p className="mt-2 text-[var(--muted)]">Presets keep your clips the right length and the right shape.</p>
          <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {SUPPORTED_PLATFORMS.map((platform) => (
              <article key={platform.id} className="cf-card px-5 py-4">
                <p className="font-semibold">{platform.name}</p>
                <p className="mt-1 flex gap-3 text-xs text-[var(--amber-soft)]">
                  <span className="tabular">{platform.ratio}</span>
                  <span className="tabular">up to {platform.maxLength}s</span>
                </p>
              </article>
            ))}
          </div>
        </section>

        {/* How it works */}
        <section id="how-it-works" className="mx-auto max-w-6xl scroll-mt-6 px-4 py-12 sm:px-6 lg:px-8">
          <h2 className="cf-display text-3xl font-semibold">From raw footage to ready-to-post</h2>
          <div className="mt-6 grid gap-3 sm:grid-cols-3">
            {[
              ['1. Upload', 'Drop an MP4, WebM or MOV. Uploads are chunked, so large files survive a flaky connection.'],
              ['2. Process', 'Transcribe, score and detect highlights from speech, audio spikes and visual cuts. Progress is reported stage by stage.'],
              ['3. Edit & export', 'Trim, style captions, re-aspect and export MP4, or download SRT, TXT or JSON sidecars.'],
            ].map(([title, body], index) => (
              <article key={title} className="cf-card p-6">
                <div
                  className="mb-4 h-1 w-12 rounded-full"
                  style={{ background: ['var(--violet)', 'var(--violet-soft)', 'var(--amber)'][index] }}
                />
                <h3 className="text-lg font-semibold">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{body}</p>
              </article>
            ))}
          </div>
        </section>

        {/* FAQ */}
        <section id="faq" className="mx-auto max-w-3xl scroll-mt-6 px-4 py-12 sm:px-6 lg:px-8">
          <h2 className="cf-display text-3xl font-semibold">Questions creators ask first</h2>
          <div className="mt-6 space-y-2">
            {FAQ_ITEMS.map((item) => (
              <details key={item.q} className="cf-card px-5 py-4">
                <summary className="cursor-pointer font-medium">{item.q}</summary>
                <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">{item.a}</p>
              </details>
            ))}
          </div>
        </section>

        {/* CTA */}
        <section className="mx-auto max-w-4xl px-4 pb-24 pt-12 text-center sm:px-6 lg:px-8">
          <div className="cf-card px-6 py-14 sm:px-10 shadow-[0_0_120px_-30px_rgba(255,179,71,.45)]">
            <h2 className="cf-display text-3xl font-semibold sm:text-4xl">Start with your first clip</h2>
            <p className="mx-auto mt-3 max-w-md text-lg text-[var(--muted)]">
              No signup. Explore the full editor with seeded data or upload your own file.
            </p>
            <Link to="/app/upload" className="cf-btn mt-7 text-base">
              <Sparkles aria-hidden className="size-4" />
              Upload a video
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
