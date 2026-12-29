/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useEffect, useRef, useState } from 'react';
import {
  formatClock,
  formatVerdictMarkdown,
  notesFilename,
} from '../lib/export';
import { getJudgeModelLabel } from '../lib/prompts';
import { downloadScorecardPdf, downloadScorecardPng } from '../lib/scorecardExport';
import {
  createVerdictVideoRenderer,
  downloadVerdictVideoMp4,
  ensureVerdictFontsLoaded,
  MAX_VIDEO_DURATION_SEC,
  prefetchVerdictCaptionAlignment,
  PREVIEW_HEIGHT,
  PREVIEW_WIDTH,
  type VerdictVideoRenderer,
} from '../lib/verdictCard';
import type {
  AlignedCaptionSegment,
  HighlightAudioClip,
  JudgeVerdict,
  RoundConfig,
  TranscriptLine,
} from '../types';
import {
  BookmarkIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileTextIcon,
  HistoryIcon,
  ImageIcon,
  PauseIcon,
  PlayIcon,
  SwapIcon,
} from './Icons';

interface PostStageProps {
  config: RoundConfig;
  verdict: JudgeVerdict | null;
  loading: boolean;
  error: string | null;
  keyError?: boolean;
  highlightClip: HighlightAudioClip | null;
  onRetryJudge: () => void;
  onChangeApiKey?: () => void;
  onRematch: () => void;
  onSwapAndRematch: () => void;
  onNewTopic: () => void;
  savedTranscript?: TranscriptLine[];
  isViewingSaved?: boolean;
  saveState?: 'idle' | 'saving' | 'saved' | 'error';
  signedIn?: boolean;
  onSaveToHistory?: () => void;
  onOpenHistory?: () => void;
  durationSec?: number;
  createdAtMs?: number;
  roundTranscript?: TranscriptLine[];
}

const VERDICT_LOADING_STEPS: Array<{
  headline: string;
  detail: string;
  clipNote: string;
}> = [
  {
    headline: 'Reviewing the round…',
    detail: 'Replaying every claim, dodge, and rebuttal from the tape.',
    clipNote: 'Scanning the full exchange for peak moments…',
  },
  {
    headline: 'Finding the spiciest clip…',
    detail: 'Hunting down the sharpest back-and-forth exchange of the round.',
    clipNote: 'Isolating your spiciest clip for the highlight reel…',
  },
  {
    headline: 'Scoring both corners…',
    detail: 'Weighing logic, evidence, persuasion, and composure head-to-head.',
    clipNote: 'Locking timestamps on the standout clash…',
  },
  {
    headline: 'Producing your shareable clip…',
    detail: 'Prepping the 9:16 vertical highlight video with synced captions.',
    clipNote: 'Building the shareable highlight video card…',
  },
  {
    headline: 'Spotting cracks in the case…',
    detail: 'Pinpointing the exact moments an argument left an opening.',
    clipNote: 'Cueing up audio playback for the spiciest clip…',
  },
  {
    headline: 'Finalizing the verdict & clip…',
    detail: 'Wrapping up the scorecard, talking points, and shareable clip.',
    clipNote: 'Almost ready — your shareable clip is up next…',
  },
];

const LOADING_STEP_INTERVAL_MS = 2700;

export function PostStage({
  config,
  verdict,
  loading,
  error,
  keyError,
  highlightClip,
  onRetryJudge,
  onChangeApiKey,
  onRematch,
  onSwapAndRematch,
  onNewTopic,
  savedTranscript,
  isViewingSaved,
  saveState = 'idle',
  signedIn = false,
  onSaveToHistory,
  onOpenHistory,
  durationSec,
  createdAtMs,
  roundTranscript,
}: PostStageProps) {
  const [revealed, setRevealed] = useState(false);
  const [loadingStepIdx, setLoadingStepIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const [exportingVideo, setExportingVideo] = useState(false);
  const [exportPhase, setExportPhase] = useState<'syncing' | 'rendering'>('syncing');
  const [exportProgress, setExportProgress] = useState(0);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<'png' | 'pdf' | null>(null);
  const [scorecardExportError, setScorecardExportError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<VerdictVideoRenderer | null>(null);
  const alignedSegmentsRef = useRef<AlignedCaptionSegment[]>([]);
  const [playing, setPlaying] = useState(false);
  const [hasInteractedPreview, setHasInteractedPreview] = useState(false);
  const [audioTime, setAudioTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(
    highlightClip ? Math.min(MAX_VIDEO_DURATION_SEC, highlightClip.durationSec) : 6,
  );
  const [captionSyncState, setCaptionSyncState] = useState<'idle' | 'syncing' | 'synced' | 'approx'>('idle');

  // Instantiate the shared 9:16 canvas renderer synchronously (~0ms load impact)
  // and kick off non-blocking Gemini 4 Hydrogen caption alignment in the background.
  useEffect(() => {
    setAudioDuration(
      highlightClip ? Math.min(MAX_VIDEO_DURATION_SEC, highlightClip.durationSec) : 6,
    );
    setAudioTime(0);
    setPlaying(false);
    setHasInteractedPreview(false);
    alignedSegmentsRef.current = [];

    if (loading || error || !verdict) {
      rendererRef.current = null;
      setCaptionSyncState('idle');
      return;
    }

    let cancelled = false;
    const renderer = createVerdictVideoRenderer({
      verdict,
      config,
      highlightClip,
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
    });
    rendererRef.current = renderer;

    const paintNow = () => {
      const canvas = previewCanvasRef.current;
      const ctx = canvas?.getContext('2d', { alpha: false });
      if (!ctx) return;
      const audio = audioRef.current;
      const t = audio ? audio.currentTime : 0;
      const isIdle = !audio || (audio.paused && t < 0.02);
      renderer.drawFrame(ctx, t, { idlePreview: isIdle });
    };

    paintNow();

    void ensureVerdictFontsLoaded().then(() => {
      if (cancelled) return;
      renderer.rebakeStaticLayer();
      paintNow();
    });

    const canAlign = Boolean(
      highlightClip &&
        highlightClip.bytes.byteLength > 44 &&
        (highlightClip.userRms.length > 0 ||
          highlightClip.geminiRms.length > 0 ||
          highlightClip.transcriptHints.length > 0),
    );
    if (canAlign && highlightClip) {
      setCaptionSyncState('syncing');
      void prefetchVerdictCaptionAlignment(config, highlightClip).then((segments) => {
        if (cancelled) return;
        if (segments.length > 0) {
          alignedSegmentsRef.current = segments;
          renderer.setAlignedSegments(segments);
          paintNow();
          setCaptionSyncState('synced');
        } else {
          setCaptionSyncState('approx');
        }
      });
    } else {
      setCaptionSyncState('idle');
    }

    return () => {
      cancelled = true;
    };
  }, [loading, error, verdict, config, highlightClip]);

  // Smooth 60fps canvas animation synced directly to <audio>.currentTime while playing
  useEffect(() => {
    if (!playing) return;
    let rafId = 0;
    const step = () => {
      const audio = audioRef.current;
      const renderer = rendererRef.current;
      const canvas = previewCanvasRef.current;
      const ctx = canvas?.getContext('2d', { alpha: false });
      if (audio && renderer && ctx) {
        const t = audio.currentTime;
        if (t >= renderer.durationSec) {
          audio.pause();
          audio.currentTime = 0;
          setAudioTime(0);
          setPlaying(false);
          renderer.drawFrame(ctx, 0, { idlePreview: true });
          return;
        }
        setAudioTime(t);
        renderer.drawFrame(ctx, t, { idlePreview: false });
      }
      rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [playing]);

  useEffect(() => {
    if (!verdict) {
      setRevealed(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => setRevealed(true));
    return () => window.cancelAnimationFrame(raf);
  }, [verdict]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !highlightClip) return;
    if (audio.paused) {
      const maxDur = rendererRef.current?.durationSec ?? audioDuration;
      if (audio.currentTime >= maxDur - 0.05) {
        audio.currentTime = 0;
      }
      setHasInteractedPreview(true);
      void audio.play().catch(() => setPlaying(false));
    } else {
      audio.pause();
    }
  };

  const handleScrub = (nextRatio: number) => {
    const audio = audioRef.current;
    const total = audioDuration || highlightClip?.durationSec || rendererRef.current?.durationSec || 0;
    if (!audio || total <= 0) return;
    const target = Math.max(0, Math.min(total, nextRatio * total));
    audio.currentTime = target;
    setAudioTime(target);
    setHasInteractedPreview(true);
    const ctx = previewCanvasRef.current?.getContext('2d', { alpha: false });
    if (ctx && rendererRef.current) {
      rendererRef.current.drawFrame(ctx, target, { idlePreview: false });
    }
  };

  const handleCopyNotes = async () => {
    if (!verdict) return;
    const md = formatVerdictMarkdown(verdict, {
      topic: config.topic,
      userStance: config.userStance,
      geminiStance: config.geminiStance,
    });
    try {
      await navigator.clipboard.writeText(md);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard blocked in restricted contexts.
    }
  };

  const handleDownloadMarkdown = () => {
    if (!verdict) return;
    const md = formatVerdictMarkdown(verdict, {
      topic: config.topic,
      userStance: config.userStance,
      geminiStance: config.geminiStance,
    });
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = notesFilename(config.topic);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleDownloadScorecard = async (format: 'png' | 'pdf') => {
    if (!verdict || exportingFormat) return;
    setExportingFormat(format);
    setScorecardExportError(null);
    const exportInput = {
      verdict,
      config,
      durationSec,
      createdAtMs,
      transcript: isViewingSaved ? savedTranscript : roundTranscript,
    };
    try {
      if (format === 'png') {
        await downloadScorecardPng(exportInput);
      } else {
        await downloadScorecardPdf(exportInput);
      }
    } catch (err) {
      setScorecardExportError(
        err instanceof Error
          ? err.message
          : `Could not export ${format.toUpperCase()} report. Please try again.`,
      );
    } finally {
      setExportingFormat(null);
    }
  };

  const exportAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
    };
  }, []);

  const handleDownloadVideo = async () => {
    if (!verdict || exportingVideo) return;
    // Pause live preview audio cleanly during export so it doesn't play simultaneously.
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audio.pause();
    }
    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExportingVideo(true);
    setExportPhase(alignedSegmentsRef.current.length > 0 ? 'rendering' : 'syncing');
    setExportProgress(0);
    setExportError(null);
    try {
      await downloadVerdictVideoMp4(
        verdict,
        config,
        highlightClip,
        (ratio, phase) => {
          if (controller.signal.aborted) return;
          if (phase) setExportPhase(phase);
          setExportProgress(Math.round(ratio * 100));
        },
        alignedSegmentsRef.current.length > 0 ? alignedSegmentsRef.current : undefined,
        controller.signal,
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      setExportError(
        err instanceof Error ? err.message : 'Unable to export vertical highlight video.',
      );
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setExportingVideo(false);
      }
    }
  };

  useEffect(() => {
    if (!loading) {
      setLoadingStepIdx(0);
      return;
    }
    setLoadingStepIdx(0);
    const id = window.setInterval(() => {
      setLoadingStepIdx((prev) => (prev + 1) % VERDICT_LOADING_STEPS.length);
    }, LOADING_STEP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [loading]);

  if (loading) {
    const activeStep = VERDICT_LOADING_STEPS[loadingStepIdx];
    return (
      <div className="stage-enter post-stage" aria-busy="true">
        <div className="verdict-model-row">
          <span className="model-badge">Scoring with {getJudgeModelLabel(config.judgeModel)}</span>
          <span className="loading-step-counter" aria-hidden="true">
            {loadingStepIdx + 1} / {VERDICT_LOADING_STEPS.length}
          </span>
        </div>
        <h1
          key={`headline-${loadingStepIdx}`}
          className="display-h1 verdict-h1 is-draw loading-status-swap"
          aria-live="polite"
        >
          {activeStep.headline}
        </h1>
        <p key={`detail-${loadingStepIdx}`} className="loading-status-detail loading-status-swap">
          {activeStep.detail}
        </p>
        <div className="loading-ruling">
          <div className="loading-line" style={{ width: '92%' }} />
          <div className="loading-line" style={{ width: '68%' }} />
        </div>

        <div className="post-top-grid is-loading">
          <section className="scorecard-col" aria-label="Scorecard loading">
            <div className="scorecard-header">
              <span />
              <span className="score-col-label is-you">You</span>
              <span />
              <span className="score-col-label is-gemini">Gemini</span>
            </div>
            {['Logic', 'Evidence', 'Persuasion', 'Composure'].map((dim) => (
              <div key={dim} className="scorecard-row">
                <div className="scorecard-main">
                  <span className="score-dim">{dim}</span>
                  <span className="loading-line score-loading-bar" />
                </div>
              </div>
            ))}
          </section>

          <section className="highlight-panel" aria-label="Spiciest exchange loading">
            <h2 className="section-h2">Spiciest exchange · shareable clip</h2>
            <p key={`clip-${loadingStepIdx}`} className="loading-clip-note loading-status-swap">
              {activeStep.clipNote}
            </p>
            <div className="loading-stack">
              <div className="loading-line" style={{ width: '90%' }} />
              <div className="loading-line" style={{ width: '74%' }} />
              <div className="loading-line" style={{ width: '82%' }} />
            </div>
          </section>
        </div>
      </div>
    );
  }

  if (error || !verdict) {
    return (
      <div className="stage-enter post-stage">
        <h1 className="display-h1 verdict-h1 is-draw">Round complete</h1>
        {keyError && onChangeApiKey ? (
          <div className="system-banner has-action post-error-banner" role="alert">
            <span>{error || 'API key error while scoring this round.'}</span>
            <button
              type="button"
              className="secondary-btn banner-action-btn"
              onClick={onChangeApiKey}
            >
              Change API key
            </button>
          </div>
        ) : (
          <p className="verdict-ruling">{error || 'Unable to score this round.'}</p>
        )}
        <div className="post-actions">
          <button type="button" className="primary-btn" onClick={onRetryJudge}>
            Try scoring again
          </button>
          <button type="button" className="secondary-btn" onClick={onRematch}>
            Rematch
          </button>
          <button type="button" className="text-btn post-new-topic" onClick={onNewTopic}>
            New topic
          </button>
        </div>
      </div>
    );
  }

  const winnerClass =
    verdict.winner === 'USER'
      ? 'is-user'
      : verdict.winner === 'GEMINI'
        ? 'is-gemini'
        : 'is-draw';

  const viralResultLabel =
    verdict.winner === 'USER'
      ? 'I BEAT GEMINI'
      : verdict.winner === 'GEMINI'
        ? 'GEMINI BEAT ME'
        : 'DEAD HEAT';

  const progressRatio = audioDuration > 0 ? Math.min(1, audioTime / audioDuration) : 0;

  return (
    <div className="stage-enter post-stage">
      <div className="verdict-model-row">
        <span className={`viral-result-pill ${winnerClass}`}>{viralResultLabel}</span>
        <span className="model-badge">Judged by {getJudgeModelLabel(config.judgeModel)}</span>
        {isViewingSaved ? (
          <span className="save-status-chip is-saved">
            <HistoryIcon width={13} height={13} />
            <span>Saved round</span>
          </span>
        ) : saveState === 'saved' ? (
          <span className="save-status-chip is-saved">
            <CheckIcon width={13} height={13} />
            <span>Saved to history</span>
          </span>
        ) : saveState === 'saving' ? (
          <span className="save-status-chip is-saving">Saving…</span>
        ) : onSaveToHistory ? (
          <button
            type="button"
            className="save-status-btn"
            onClick={onSaveToHistory}
          >
            <BookmarkIcon width={13} height={13} />
            <span>
              {saveState === 'error'
                ? 'Retry save'
                : signedIn
                  ? 'Save to history'
                  : 'Sign in to save'}
            </span>
          </button>
        ) : null}
      </div>
      <h1 className={`display-h1 verdict-h1 ${winnerClass}`}>{verdict.headline}</h1>
      <p className="verdict-ruling">{verdict.ruling}</p>

      <div className="post-top-grid">
        <div className="post-main-col">
          <section className="scorecard-col" aria-label="Scorecard">
            <div className="scorecard-header" role="row">
              <span aria-hidden="true" />
              <span className="score-col-label is-you">You</span>
              <span aria-hidden="true" />
              <span className="score-col-label is-gemini">Gemini</span>
            </div>

            <div className="scorecard-rows">
              {verdict.scorecard.map((row, idx) => {
                const userWidth = revealed ? `${Math.max(0, Math.min(100, row.userScore))}%` : '0%';
                const geminiWidth = revealed ? `${Math.max(0, Math.min(100, row.geminiScore))}%` : '0%';
                const delay = `${idx * 60}ms`;

                return (
                  <div key={row.dimension} className="scorecard-row">
                    <div className="scorecard-main">
                      <span className="score-dim">{row.dimension}</span>
                      <span className="score-num is-you">{row.userScore}</span>
                      <div className="dual-bar" aria-hidden="true">
                        <div className="dual-bar-half is-left">
                          <div
                            className="dual-bar-fill is-you"
                            style={{ width: userWidth, transitionDelay: delay }}
                          />
                        </div>
                        <span className="dual-bar-mid" />
                        <div className="dual-bar-half is-right">
                          <div
                            className="dual-bar-fill is-gemini"
                            style={{ width: geminiWidth, transitionDelay: delay }}
                          />
                        </div>
                      </div>
                      <span className="score-num is-gemini">{row.geminiScore}</span>
                    </div>
                    <p className="score-note">{row.note}</p>
                  </div>
                );
              })}
            </div>

            <div className="scorecard-export-bar" role="group" aria-label="Export scorecard">
              <span className="scorecard-export-label">Export scorecard</span>
              <div className="scorecard-export-actions">
                <button
                  type="button"
                  className="scorecard-export-btn"
                  disabled={exportingFormat !== null}
                  onClick={() => void handleDownloadScorecard('png')}
                >
                  <ImageIcon />
                  <span>{exportingFormat === 'png' ? 'Rendering PNG…' : 'Summary card (.png)'}</span>
                </button>
                <button
                  type="button"
                  className="scorecard-export-btn is-primary-stone"
                  disabled={exportingFormat !== null}
                  onClick={() => void handleDownloadScorecard('pdf')}
                >
                  <FileTextIcon />
                  <span>{exportingFormat === 'pdf' ? 'Building PDF…' : 'PDF report'}</span>
                </button>
              </div>
            </div>
            {scorecardExportError ? (
              <p className="scorecard-export-error" role="alert">
                {scorecardExportError}
              </p>
            ) : null}
          </section>

          <section className="post-section" aria-label="Where your argument cracked">
            <h2 className="section-h2">Where your argument cracked</h2>
            {verdict.cracks.length > 0 ? (
              <div className="cracks-list">
                {verdict.cracks.map((crack, index) => (
                  <div key={`${crack.timestampSec}-${index}`} className="crack-row">
                    <span className="crack-time tabular">{formatClock(crack.timestampSec)}</span>
                    <div className="crack-body">
                      <p className="crack-moment">{crack.moment}</p>
                      <p className="crack-counter">Counter: {crack.counter}</p>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="empty-section-line">No cracks flagged in this round.</p>
            )}
          </section>

          <section className="post-section" aria-label="Battle-tested talking points">
            <div className="section-heading-row">
              <h2 className="section-h2">Battle-tested talking points</h2>
              <div className="section-inline-actions">
                <button type="button" className="text-btn" onClick={handleCopyNotes}>
                  {copied ? <CheckIcon /> : <CopyIcon />}
                  <span>{copied ? 'Copied' : 'Copy notes'}</span>
                </button>
                <span className="inline-dot" aria-hidden="true">·</span>
                <button type="button" className="text-btn" onClick={handleDownloadMarkdown}>
                  <DownloadIcon />
                  <span>Download .md</span>
                </button>
              </div>
            </div>

            {verdict.talkingPoints.length > 0 ? (
              <ul className="talking-points-list">
                {verdict.talkingPoints.map((point, idx) => (
                  <li key={idx}>{point}</li>
                ))}
              </ul>
            ) : (
              <p className="empty-section-line">No talking points captured.</p>
            )}
          </section>

          {isViewingSaved && savedTranscript && savedTranscript.length > 0 ? (
            <section className="post-section" aria-label="Saved transcript">
              <h2 className="section-h2">Saved transcript</h2>
              <div className="saved-transcript-list">
                {savedTranscript.map((line, idx) => (
                  <div key={`${line.timestampSec}-${idx}`} className="saved-transcript-row">
                    <span className="crack-time tabular">{formatClock(line.timestampSec)}</span>
                    <span className={line.speaker === 'YOU' ? 'saved-speaker is-you' : 'saved-speaker is-gemini'}>
                      {line.speaker === 'YOU' ? 'You' : 'Gemini'}
                    </span>
                    <span className="saved-transcript-text">{line.text}</span>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        <aside className="post-rail-col" aria-label="Highlight reel">
          <section className="highlight-panel" aria-label="Spiciest exchange">
            <div className="highlight-panel-head">
              <h2 className="section-h2">Spiciest exchange</h2>
              {captionSyncState === 'syncing' ? (
                <span className="reel-sync-chip is-syncing">Syncing captions…</span>
              ) : captionSyncState === 'synced' ? (
                <span className="reel-sync-chip is-synced">Captions synced</span>
              ) : captionSyncState === 'approx' ? (
                <span className="reel-sync-chip is-approx">Approx. captions</span>
              ) : null}
            </div>

            <div
              className={`reel-preview-frame ${playing ? 'is-playing' : ''} ${highlightClip ? 'is-playable' : ''}`}
              role={highlightClip ? 'button' : undefined}
              tabIndex={highlightClip ? 0 : undefined}
              aria-label={
                highlightClip
                  ? playing
                    ? 'Pause highlight video preview'
                    : 'Play highlight video preview'
                  : 'Shareable vertical video card preview'
              }
              onClick={highlightClip ? togglePlay : undefined}
              onKeyDown={
                highlightClip
                  ? (e) => {
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        togglePlay();
                      }
                    }
                  : undefined
              }
            >
              <canvas
                ref={previewCanvasRef}
                width={PREVIEW_WIDTH}
                height={PREVIEW_HEIGHT}
                className="reel-preview-canvas"
              />
              {highlightClip && !playing ? (
                <div className="reel-play-overlay" aria-hidden="true">
                  <span className="reel-play-fab">
                    <PlayIcon />
                  </span>
                  <span className="reel-play-label">
                    {hasInteractedPreview && audioTime > 0.05 ? 'Resume reel' : 'Play reel'}
                  </span>
                </div>
              ) : null}
            </div>

            <div className="clip-player-wrap">
              {highlightClip ? (
                <>
                  <audio
                    ref={audioRef}
                    src={highlightClip.url}
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const dur = e.currentTarget.duration;
                      if (Number.isFinite(dur) && dur > 0) {
                        setAudioDuration(Math.min(MAX_VIDEO_DURATION_SEC, dur));
                      }
                    }}
                    onTimeUpdate={(e) => {
                      if (!playing) setAudioTime(e.currentTarget.currentTime);
                    }}
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={(e) => {
                      e.currentTarget.currentTime = 0;
                      setPlaying(false);
                      setAudioTime(0);
                      const ctx = previewCanvasRef.current?.getContext('2d', { alpha: false });
                      if (ctx && rendererRef.current) {
                        rendererRef.current.drawFrame(ctx, 0, { idlePreview: true });
                      }
                    }}
                  />

                  <div className="audio-player">
                    <button
                      type="button"
                      className="play-ring-btn"
                      aria-label={playing ? 'Pause highlight clip' : 'Play highlight clip'}
                      onClick={togglePlay}
                    >
                      {playing ? <PauseIcon /> : <PlayIcon />}
                    </button>

                    <div
                      className="scrub-track"
                      role="slider"
                      tabIndex={0}
                      aria-label="Highlight clip position"
                      aria-valuemin={0}
                      aria-valuemax={Math.round(audioDuration)}
                      aria-valuenow={Math.round(audioTime)}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        if (rect.width > 0) {
                          handleScrub((e.clientX - rect.left) / rect.width);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowRight') {
                          e.preventDefault();
                          handleScrub(Math.min(1, progressRatio + 0.1));
                        } else if (e.key === 'ArrowLeft') {
                          e.preventDefault();
                          handleScrub(Math.max(0, progressRatio - 0.1));
                        }
                      }}
                    >
                      <div className="scrub-fill" style={{ width: `${(progressRatio * 100).toFixed(2)}%` }} />
                      <div className="scrub-thumb" style={{ left: `${(progressRatio * 100).toFixed(2)}%` }} />
                    </div>

                    <span className="audio-time tabular">
                      {(() => {
                        const sec = Math.max(0, Math.floor(playing || audioTime > 0 ? audioTime : audioDuration));
                        const mins = Math.floor(sec / 60);
                        const rem = sec % 60;
                        return `${mins}:${String(rem).padStart(2, '0')}`;
                      })()}
                    </span>
                  </div>
                </>
              ) : (
                <p className="clip-unavailable">No audio highlight recorded for this round.</p>
              )}

              <button
                type="button"
                className="primary-btn clip-download-btn viral-cta-btn"
                disabled={exportingVideo}
                title="Download the exact 9:16 vertical social video shown above"
                onClick={handleDownloadVideo}
              >
                <DownloadIcon />
                <span>
                  {exportingVideo
                    ? exportPhase === 'syncing'
                      ? 'Syncing captions to audio…'
                      : `Rendering MP4… ${exportProgress}%`
                    : 'Download shareable MP4'}
                </span>
              </button>
              <span className="clip-share-hint">
                Exact 9:16 video shown above · TikTok, Instagram Reels &amp; X
              </span>
            </div>
          </section>
        </aside>
      </div>

      {exportError ? (
        <p className="inline-error export-error-note" role="alert">
          {exportError}
        </p>
      ) : null}

      <div className="post-actions">
        <button type="button" className="primary-btn viral-cta-btn" onClick={onRematch}>
          Rematch
        </button>
        <button type="button" className="secondary-btn" onClick={onSwapAndRematch}>
          <SwapIcon />
          <span>Swap sides</span>
        </button>
        <button
          type="button"
          className="secondary-btn"
          disabled={exportingVideo}
          onClick={handleDownloadVideo}
        >
          <DownloadIcon />
          <span>
            {exportingVideo
              ? exportPhase === 'syncing'
                ? 'Syncing captions…'
                : `Rendering MP4… ${exportProgress}%`
              : 'Download MP4'}
          </span>
        </button>
        {isViewingSaved && onOpenHistory ? (
          <button type="button" className="text-btn post-new-topic" onClick={onOpenHistory}>
            Back to history
          </button>
        ) : null}
        <button type="button" className="text-btn post-new-topic" onClick={onNewTopic}>
          New topic
        </button>
      </div>
    </div>
  );
}
