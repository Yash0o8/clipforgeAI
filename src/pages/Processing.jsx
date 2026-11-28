import { Link, useNavigate, useParams } from 'react-router-dom';
import { useCallback, useEffect, useRef } from 'react';
import {
  Activity,
  Check,
  Clock3,
  Cpu,
  Gauge,
  Loader,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react';
import { Panel, PanelHeader, PanelBody } from '../components/common/Panel.jsx';
import { Button } from '../components/common/Button.jsx';
import { ProgressBar } from '../components/common/ProgressBar.jsx';
import { ErrorState } from '../components/common/EmptyState.jsx';
import { LoaderBlock } from '../components/common/Loader.jsx';
import { Badge } from '../components/common/Badge.jsx';
import { useProcessing } from '../hooks/useProcessing.js';
import { useApp } from '../hooks/useApp.js';
import {
  formatClock,
  formatDurationLong,
  formatEta,
} from '../utils/formatDuration.js';
import { PROCESSING_STAGE_META, PROJECT_STATUS } from '../utils/constants.js';

/**
 * Live processing screen.
 *
 * Renders the server's real progress contract: overall percent, the five stage
 * rows, and — while Whisper is working — a determinate transcription sub-bar
 * with media seconds processed. Nothing here is a simulated animation.
 */
export function ProcessingPage() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  // Tracks the last project we attempted to start, so a late-arriving project
  // on a direct load still gets exactly one auto-start attempt.
  const startedProjectIdRef = useRef(null);
  const startPendingRef = useRef(false);

  const { isLoading, loadError, refreshProjects } = useApp();
  const processing = useProcessing(projectId);
  const {
    project,
    progress,
    stages,
    currentStage,
    error,
    status,
    isRunning,
    needsResume,
    canRetry,
    canCancel,
    start,
    retry,
    cancel,
    eta,
    elapsedSec,
    transcription,
    analysis,
    sourceDurationSec,
    lastUpdateAgeSec,
  } = processing;

  const handleStart = useCallback(() => {
    if (!projectId || startPendingRef.current) return;
    startPendingRef.current = true;
    startedProjectIdRef.current = projectId;
    void Promise.resolve(start()).finally(() => {
      startPendingRef.current = false;
    });
  }, [projectId, start]);

  const storeProjectId = project?.id;
  const canManuallyStart =
    (status === PROJECT_STATUS.DRAFT || status === PROJECT_STATUS.UPLOADING) &&
    !isRunning &&
    !needsResume;

  // Auto-start once per project. On a direct load `project` can be null on the
  // first render, so wait for it rather than burning the one-shot guard. Jobs
  // that were already processing are resumed by useProcessing's poll effect.
  useEffect(() => {
    if (!storeProjectId || storeProjectId !== projectId) return;
    if (startedProjectIdRef.current === projectId) return;
    if (status !== PROJECT_STATUS.DRAFT) return;
    handleStart();
  }, [storeProjectId, projectId, status, handleStart]);

  // Keep the completion view on screen long enough to read and announce it.
  useEffect(() => {
    if (status !== PROJECT_STATUS.READY) return undefined;
    const timer = setTimeout(() => navigate(`/app/projects/${projectId}`), 2200);
    return () => clearTimeout(timer);
  }, [status, navigate, projectId]);

  if (!project && isLoading) {
    return <LoaderBlock label="Loading project" hint="Fetching the latest job status." />;
  }

  if (!project) {
    return (
      <ErrorState
        title={loadError ? 'Could not load this project' : 'Project not found'}
        message={loadError?.message ?? 'The processing job no longer exists.'}
        onRetry={() => {
          if (loadError) refreshProjects().catch(() => {});
          else navigate('/app/projects');
        }}
        retryLabel={loadError ? 'Retry' : 'Back to projects'}
      />
    );
  }

  const stageMeta = PROCESSING_STAGE_META[currentStage?.key] ?? currentStage ?? null;
  const completed = status === PROJECT_STATUS.READY;
  const stopped = status === PROJECT_STATUS.FAILED || status === PROJECT_STATUS.CANCELLED;
  const transcriptPercent = Math.round(transcription?.progress ?? 0);
  const processedSec = transcription?.processedSec ?? 0;
  const showTranscriptDetail =
    !completed && !stopped && (transcription?.active || transcriptPercent > 0);
  const showAnalysisDetail =
    !completed && !stopped && (analysis?.active || Boolean(analysis?.step));
  const analysisLabel =
    (analysis?.noSpeech && 'No speech detected — using audio, scene changes and visual motion')
    || analysis?.step
    || 'Finding highlights';
  const provider = transcription?.provider || 'local';
  const model = transcription?.model || project?.settings?.whisperModel || 'Whisper';
  const fastMode = Boolean(transcription?.fastMode);
  const stalled = isRunning && lastUpdateAgeSec != null && lastUpdateAgeSec > 25;

  const etaLabel =
    eta && Number.isFinite(eta.seconds)
      ? `${formatDurationLong(eta.lowSec)} – ${formatDurationLong(eta.highSec)}`
      : null;

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <Panel>
        <PanelHeader
          title={project.title}
          subtitle={project.fileName}
          actions={
            <Button as={Link} to={`/app/projects/${project.id}`} size="xs" variant="ghost">
              Go to project
            </Button>
          }
        />
        <PanelBody className="space-y-6">
          <div className="flex flex-col items-center gap-4 py-6 text-center sm:py-8">
            {completed ? (
              <span className="flex size-14 items-center justify-center rounded-full border border-success/30 bg-success/10 text-success">
                <Check aria-hidden className="size-6" />
              </span>
            ) : (
              <span className="flex size-14 items-center justify-center rounded-full border border-brand-500/30 bg-brand-500/10 text-brand-400">
                <Loader aria-hidden className="size-5 animate-spin" />
              </span>
            )}

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-center gap-2">
                <h2 className="text-[17px] font-semibold text-primary">
                  {completed
                    ? 'Clips ready'
                    : stopped
                      ? 'Processing stopped'
                      : 'Generating highlight clips'}
                </h2>
                {!completed && !stopped && (
                  <Badge tone={fastMode ? 'warning' : 'outline'} size="xs">
                    {fastMode ? 'Fast mode' : 'Accuracy mode'} · {provider}
                  </Badge>
                )}
              </div>
              <p className="max-w-xl text-sm leading-relaxed text-secondary">
                {completed
                  ? 'We found the best moments. Take them to the editor to trim, caption and export.'
                  : stopped
                    ? error
                    : (stageMeta?.description ?? 'Working through the pipeline.')}
              </p>
              {!completed && !stopped && model && (
                <p className="text-[11.5px] text-faint">
                  Transcribing with <span className="font-medium text-secondary">{model}</span>
                  {fastMode ? ' (long-video speed preset)' : ''}. You can leave this page — the
                  server keeps working.
                </p>
              )}
            </div>

            <div className="w-full max-w-lg space-y-3">
              <ProgressBar value={progress} />
              <div
                className="flex items-center justify-between text-[11.5px] text-faint"
                aria-live="polite"
                aria-atomic="true"
              >
                <span className="tabular">{Math.round(progress)}% overall</span>
                <span className="capitalize">{completed ? 'complete' : (currentStage?.key ?? 'idle')}</span>
              </div>

              {showTranscriptDetail && (
                <div className="rounded-lg border border-brand-500/25 bg-brand-500/[0.05] px-4 py-3 text-left">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <p className="flex items-center gap-1.5 text-[12px] font-medium text-primary">
                      <Activity aria-hidden className="size-3.5 text-brand-400" />
                      Transcription
                    </p>
                    <span className="tabular text-[11.5px] text-faint">
                      {formatDurationLong(processedSec)} / {formatDurationLong(sourceDurationSec)} processed
                      {' · '}
                      <span className="font-medium text-secondary">{transcriptPercent}%</span>
                    </span>
                  </div>
                  <ProgressBar value={transcriptPercent} label="Transcript progress" showValue />
                  {transcription?.reused && (
                    <p role="status" className="mt-2 text-[11px] text-faint">
                      Transcript reused from cache — this retry skipped re-transcription.
                    </p>
                  )}
                  {stalled && (
                    <p role="status" className="mt-2 text-[11px] text-warning">
                      No update for {lastUpdateAgeSec}s. The worker may still be loading the
                      model or encoding a long segment — progress resumes automatically.
                    </p>
                  )}
                </div>
              )}

              {showAnalysisDetail && (
                <div className="rounded-lg border border-line bg-ink-900/60 px-4 py-3 text-left">
                  <p className="flex items-center gap-1.5 text-[12px] font-medium text-primary">
                    <Sparkles aria-hidden className="size-3.5 text-brand-400" />
                    {analysisLabel}
                  </p>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-faint">
                    {analysis?.reused
                      ? 'Using cached signal analysis — no need to scan the source again.'
                      : 'Scoring audio spikes, scene changes, visual motion and facecam hits.'}
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-lg border border-line bg-ink-900/60 px-4 py-3">
              <p className="flex items-center gap-1.5 text-[11.5px] uppercase tracking-wide text-faint">
                <Clock3 aria-hidden className="size-3.5" /> Source length
              </p>
              <p className="tabular mt-1 text-[15px] font-medium text-primary">
                {formatClock(sourceDurationSec)}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-ink-900/60 px-4 py-3">
              <p className="flex items-center gap-1.5 text-[11.5px] uppercase tracking-wide text-faint">
                <Gauge aria-hidden className="size-3.5" /> Elapsed
              </p>
              <p className="tabular mt-1 text-[15px] font-medium text-primary">
                {formatDurationLong(elapsedSec)}
              </p>
            </div>
            <div className="rounded-lg border border-line bg-ink-900/60 px-4 py-3">
              <p className="flex items-center gap-1.5 text-[11.5px] uppercase tracking-wide text-faint">
                <Cpu aria-hidden className="size-3.5" /> Est. remaining
              </p>
              <p className="tabular mt-1 text-[15px] font-medium text-primary">
                {etaLabel ?? (completed ? 'Done' : 'Calculating…')}
              </p>
              {etaLabel && (
                <p className="mt-0.5 text-[10.5px] text-faint">
                  {eta?.basis === 'transcript' ? 'from speech processed' : 'from overall progress'}
                </p>
              )}
            </div>
            <div className="rounded-lg border border-line bg-ink-900/60 px-4 py-3">
              <p className="flex items-center gap-1.5 text-[11.5px] uppercase tracking-wide text-faint">
                <Sparkles aria-hidden className="size-3.5" /> Stages done
              </p>
              <p className="tabular mt-1 text-[15px] font-medium text-primary">
                {stages.filter((stage) => stage.status === 'done').length} / {stages.length}
              </p>
            </div>
          </div>

          <ol className="space-y-2" aria-label="Pipeline stages">
            {stages.map((stage) => (
              <li
                key={stage.key}
                className={`rounded-lg border px-4 py-2.5 transition-colors ${
                  stage.status === 'done'
                    ? 'border-success/25 bg-success/[0.06]'
                    : stage.status === 'active'
                      ? 'border-brand-500/35 bg-brand-500/[0.07]'
                      : 'border-line bg-ink-900/40'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-primary">{stage.label}</p>
                    <p className="mt-0.5 text-[11.5px] text-faint">{stage.description}</p>
                  </div>
                  <span className="tabular shrink-0 text-[11.5px] text-faint">
                    {stage.status === 'done'
                      ? 'Done'
                      : stage.status === 'active'
                        ? `${stage.progress}%`
                        : 'Queued'}
                  </span>
                </div>
                {stage.status === 'active' && (
                  <div className="mt-2">
                    <ProgressBar value={stage.progress} />
                  </div>
                )}
              </li>
            ))}
          </ol>

          <p className="text-center text-[11px] text-faint" aria-live="polite" aria-atomic="true">
            {completed
              ? 'Processing complete. All stages finished.'
              : stopped
                ? 'Retry to start again from the first stage.'
                : isRunning
                  ? `Live from the server${lastUpdateAgeSec != null ? ` · updated ${lastUpdateAgeSec}s ago` : ''}. ${formatEta(eta?.seconds ?? 0)} remaining.`
                  : 'Processing is paused while you are away.'}
          </p>

          {completed ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button as={Link} to={`/app/projects/${project.id}`}>
                <Sparkles aria-hidden className="size-4" />
                View project & clips
              </Button>
              <Button as={Link} to="/app/clips" variant="secondary">
                Go to clips
              </Button>
            </div>
          ) : stopped ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {canRetry && (
                <Button onClick={retry}>
                  <RotateCw aria-hidden className="size-4" />
                  Retry processing
                </Button>
              )}
              <Button as={Link} to={`/app/projects/${project.id}`} variant="secondary">
                Back to project
              </Button>
            </div>
          ) : needsResume ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button onClick={start}>
                <RotateCw aria-hidden className="size-4" />
                Resume processing
              </Button>
              {canCancel && (
                <Button onClick={cancel} variant="danger">
                  <X aria-hidden className="size-4" />
                  Stop
                </Button>
              )}
            </div>
          ) : canManuallyStart ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button onClick={handleStart}>
                <Sparkles aria-hidden className="size-4" />
                Start processing
              </Button>
            </div>
          ) : null}
        </PanelBody>
      </Panel>
    </div>
  );
}
