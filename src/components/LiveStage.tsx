/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CaptionEngineState } from '../lib/captions';
import { formatClock } from '../lib/export';
import { getJudgeModelLabel } from '../lib/prompts';
import type { MomentumState, RoundConfig } from '../types';
import { MicIcon, MicOffIcon, StopJudgeIcon } from './Icons';
import { RollingCaptions } from './RollingCaptions';

interface LiveStageProps {
  config: RoundConfig;
  remainingSec: number;
  captions: CaptionEngineState;
  momentum: MomentumState;
  momentumPending: boolean;
  momentumTick: number;
  muted: boolean;
  connectionLost: boolean;
  keyError?: boolean;
  bargeInTick: number;
  getLevels: () => { you: number; gemini: number };
  onToggleMute: () => void;
  onReconnect: () => void;
  onChangeApiKey?: () => void;
  onEndAndJudge: () => void;
}

const DESKTOP_SEGMENTS = 10;
const MOBILE_SEGMENTS = 8;
const PEAK_HOLD_MS = 600;

interface MeterSnapshot {
  youLevel: number;
  geminiLevel: number;
  youPeak: number;
  geminiPeak: number;
  seam: number; // 0..1 animated semantic argument share: left = yellow (you), right = red (gemini)
  bargeFlash: boolean;
}

function ClockCells({ remainingSec }: { remainingSec: number }) {
  const formatted = formatClock(remainingSec);
  const finalFifteen = remainingSec <= 15 && remainingSec > 0;
  const prevCharsRef = useRef<string[]>([]);
  const [pulseMask, setPulseMask] = useState<boolean[]>([]);

  useEffect(() => {
    const chars = formatted.split('');
    if (finalFifteen) {
      const changed = chars.map((ch, idx) => ch !== ':' && prevCharsRef.current[idx] !== ch);
      setPulseMask(changed);
      const timer = window.setTimeout(() => setPulseMask([]), 240);
      prevCharsRef.current = chars;
      return () => window.clearTimeout(timer);
    }
    prevCharsRef.current = chars;
    setPulseMask([]);
  }, [formatted, finalFifteen]);

  return (
    <div
      className={finalFifteen ? 'round-clock is-urgent is-final-fifteen-clock' : 'round-clock'}
      aria-label={`Time remaining ${formatted}`}
    >
      {formatted.split('').map((ch, idx) =>
        ch === ':' ? (
          <span key={`sep-${idx}`} className="clock-colon" aria-hidden="true">
            :
          </span>
        ) : (
          <span
            key={`digit-${idx}`}
            className={pulseMask[idx] ? 'clock-digit is-pulsing' : 'clock-digit'}
          >
            {ch}
          </span>
        ),
      )}
    </div>
  );
}

function PeakMeter({
  level,
  peak,
  segments,
  color,
  alignRight,
  flashFull,
}: {
  level: number;
  peak: number;
  segments: number;
  color: 'you' | 'gemini';
  alignRight?: boolean;
  flashFull?: boolean;
}) {
  const litCount = flashFull ? segments : Math.round(level * segments);
  const peakIndex = peak > 0.04 ? Math.min(segments - 1, Math.max(0, Math.ceil(peak * segments) - 1)) : -1;

  const indices = useMemo(
    () => Array.from({ length: segments }, (_, i) => (alignRight ? segments - 1 - i : i)),
    [segments, alignRight],
  );

  return (
    <div
      className={alignRight ? 'peak-meter is-right' : 'peak-meter'}
      aria-hidden="true"
    >
      {indices.map((logicalIndex) => {
        const isLit = logicalIndex < litCount || logicalIndex === peakIndex;
        return (
          <span
            key={logicalIndex}
            className={
              isLit
                ? `meter-seg is-lit is-${color}`
                : 'meter-seg'
            }
          />
        );
      })}
    </div>
  );
}

export function LiveStage({
  config,
  remainingSec,
  captions,
  momentum,
  momentumPending,
  momentumTick,
  muted,
  connectionLost,
  keyError,
  bargeInTick,
  getLevels,
  onToggleMute,
  onReconnect,
  onChangeApiKey,
  onEndAndJudge,
}: LiveStageProps) {
  const [isCompact, setIsCompact] = useState(
    () => typeof window !== 'undefined' && window.innerWidth <= 768,
  );
  const [scoreFlash, setScoreFlash] = useState(false);
  const [meter, setMeter] = useState<MeterSnapshot>({
    youLevel: 0,
    geminiLevel: 0,
    youPeak: 0,
    geminiPeak: 0,
    seam: Math.max(0.15, Math.min(0.85, momentum.userShare / 100)),
    bargeFlash: false,
  });

  const bargeFlashFramesRef = useRef(0);
  const getLevelsRef = useRef(getLevels);
  getLevelsRef.current = getLevels;
  const targetSeamRef = useRef(Math.max(0.15, Math.min(0.85, momentum.userShare / 100)));
  targetSeamRef.current = Math.max(0.15, Math.min(0.85, momentum.userShare / 100));
  const pendingRef = useRef(momentumPending);
  pendingRef.current = momentumPending;
  const connectionLostRef = useRef(connectionLost);
  connectionLostRef.current = connectionLost;

  useEffect(() => {
    if (bargeInTick > 0) {
      bargeFlashFramesRef.current = 2;
    }
  }, [bargeInTick]);

  useEffect(() => {
    if (momentumTick <= 0) return;
    setScoreFlash(true);
    const timer = window.setTimeout(() => setScoreFlash(false), 620);
    return () => window.clearTimeout(timer);
  }, [momentumTick]);

  useEffect(() => {
    const onResize = () => setIsCompact(window.innerWidth <= 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let smoothYou = 0;
    let smoothGemini = 0;
    let peakYou = 0;
    let peakYouUntil = 0;
    let peakGemini = 0;
    let peakGeminiUntil = 0;
    let baseSeam = targetSeamRef.current;
    let lastDrawMs = 0;

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick);
      if (reducedMotion && now - lastDrawMs < 100) return;
      lastDrawMs = now;

      const isDisconnected = connectionLostRef.current;
      const raw = isDisconnected ? { you: 0, gemini: 0 } : getLevelsRef.current();
      const targetYou = Math.max(0, Math.min(1, raw.you));
      const targetGemini = Math.max(0, Math.min(1, raw.gemini));

      if (isDisconnected) {
        smoothYou = 0;
        smoothGemini = 0;
        peakYou = 0;
        peakGemini = 0;
      } else if (reducedMotion) {
        smoothYou = targetYou;
        smoothGemini = targetGemini;
      } else {
        smoothYou += (targetYou - smoothYou) * (targetYou > smoothYou ? 0.5 : 0.12);
        smoothGemini += (targetGemini - smoothGemini) * (targetGemini > smoothGemini ? 0.5 : 0.12);
        if (smoothYou < 0.005) smoothYou = 0;
        if (smoothGemini < 0.005) smoothGemini = 0;
      }

      if (!isDisconnected) {
        if (smoothYou >= peakYou || now > peakYouUntil) {
          peakYou = smoothYou;
          peakYouUntil = now + PEAK_HOLD_MS;
        }
        if (smoothGemini >= peakGemini || now > peakGeminiUntil) {
          peakGemini = smoothGemini;
          peakGeminiUntil = now + PEAK_HOLD_MS;
        }
      }

      // Smoothly spring baseSeam toward Gemini 4 Hydrogen's semantic score, then layer
      // a subtle organic "weighing/thinking" tug-of-war sway so the bar always feels alive.
      const targetSeam = targetSeamRef.current;
      baseSeam = reducedMotion ? targetSeam : baseSeam + (targetSeam - baseSeam) * 0.065;

      let displaySeam = baseSeam;
      if (!reducedMotion && !isDisconnected) {
        const tSec = now / 1000;
        const swayAmp = pendingRef.current ? 0.022 : 0.011;
        const sway =
          Math.sin(tSec * (pendingRef.current ? 3.4 : 1.75)) * swayAmp +
          Math.cos(tSec * 2.9) * (swayAmp * 0.42);
        const microSpeechTension = (smoothYou - smoothGemini) * 0.014;
        displaySeam = Math.max(0.12, Math.min(0.88, baseSeam + sway + microSpeechTension));
      }

      const bargeFlash = bargeFlashFramesRef.current > 0;
      if (bargeFlash) bargeFlashFramesRef.current -= 1;

      setMeter({
        youLevel: smoothYou,
        geminiLevel: smoothGemini,
        youPeak: peakYou,
        geminiPeak: peakGemini,
        seam: displaySeam,
        bargeFlash,
      });
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  // Global keyboard shortcuts for Live dock: M toggles mute, Esc ends round.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'm' || event.key === 'M') {
        if (event.repeat) return;
        event.preventDefault();
        onToggleMute();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        onEndAndJudge();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onToggleMute, onEndAndJudge]);

  const segments = isCompact ? MOBILE_SEGMENTS : DESKTOP_SEGMENTS;
  const seamPercent = `${(meter.seam * 100).toFixed(2)}%`;
  const userPct = Math.round(momentum.userShare);
  const geminiPct = 100 - userPct;
  const isFinalFifteen = remainingSec <= 15 && remainingSec > 0;

  const leaderLabel =
    momentum.leader === 'USER'
      ? `You lead (${userPct}%)`
      : momentum.leader === 'GEMINI'
        ? `Gemini leads (${geminiPct}%)`
        : 'Dead even';

  return (
    <div className={isFinalFifteen ? 'stage-enter live-stage is-final-fifteen-stage' : 'stage-enter live-stage'}>
      <div className="live-centerpiece">
        <section className="scoreboard" aria-label="Round scoreboard">
          <div className="scoreboard-top">
            <div className="live-corner is-left">
              <div className="live-corner-name is-you">YOU</div>
              <div className="live-corner-stance">{config.userStance}</div>
              {!connectionLost ? (
                <PeakMeter
                  level={meter.youLevel}
                  peak={meter.youPeak}
                  segments={segments}
                  color="you"
                />
              ) : null}
            </div>

            <div className="clock-wrap">
              {isFinalFifteen ? (
                <div className="final-fifteen-badge" role="status">
                  FINAL 15 SECONDS
                </div>
              ) : null}
              <ClockCells remainingSec={remainingSec} />
            </div>

            <div className="live-corner is-right">
              <div className="live-corner-name is-gemini">GEMINI</div>
              <div className="live-corner-stance">{config.geminiStance}</div>
              {!connectionLost ? (
                <PeakMeter
                  level={meter.geminiLevel}
                  peak={meter.geminiPeak}
                  segments={segments}
                  color="gemini"
                  alignRight
                  flashFull={meter.bargeFlash}
                />
              ) : null}
            </div>
          </div>

          <div
            className={[
              'floor-line',
              momentumPending ? 'is-thinking' : '',
              scoreFlash ? 'is-score-flash' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            role="img"
            aria-label={`Argument edge: ${userPct}% you, ${geminiPct}% Gemini. ${momentum.reason}`}
          >
            <div className="floor-pct-row" aria-hidden="true">
              <span className="floor-pct is-you-text tabular">YOU {userPct}%</span>
              <span className="floor-pct is-gemini-text tabular">{geminiPct}% GEMINI</span>
            </div>
            <div className="floor-track-wrap">
              <div className="floor-track">
                <div
                  className={
                    momentum.leader === 'USER'
                      ? 'floor-half is-you is-active'
                      : 'floor-half is-you'
                  }
                  style={{ width: seamPercent }}
                />
                <div
                  className={
                    momentum.leader === 'GEMINI'
                      ? 'floor-half is-gemini is-active'
                      : 'floor-half is-gemini'
                  }
                  style={{ width: `calc(100% - ${seamPercent})` }}
                />
                <div className="floor-shimmer" aria-hidden="true" />
              </div>
              <div className="floor-seam" style={{ left: seamPercent }} />
            </div>
          </div>

          <div className="momentum-meta">
            <span className="momentum-call">
              <strong
                className={
                  momentum.leader === 'USER'
                    ? 'is-you-text'
                    : momentum.leader === 'GEMINI'
                      ? 'is-gemini-text'
                      : 'momentum-even'
                }
              >
                {leaderLabel}
              </strong>
              {momentum.reason ? ` · ${momentum.reason}` : null}
            </span>
            <span className={momentumPending ? 'model-tag is-weighing' : 'model-tag'}>
              <span className="judge-thinking-dot" aria-hidden="true" />
              {momentumPending
                ? `${getJudgeModelLabel(config.judgeModel)} weighing argument…`
                : `Live judge · ${getJudgeModelLabel(config.judgeModel)}`}
            </span>
          </div>
        </section>
      </div>

      {connectionLost ? (
        <div className="connection-banner" role="alert">
          <span>
            {keyError
              ? 'API key error. Select another key, then reconnect. Your transcript is saved.'
              : 'Connection lost. Your transcript is saved.'}
          </span>
          <div className="banner-actions-group">
            {keyError && onChangeApiKey ? (
              <button
                type="button"
                className="secondary-btn banner-action-btn"
                onClick={onChangeApiKey}
              >
                Change API key
              </button>
            ) : null}
            <button type="button" className="secondary-btn reconnect-btn" onClick={onReconnect}>
              Reconnect
            </button>
          </div>
        </div>
      ) : null}

      <div className="live-captions-wrap">
        <RollingCaptions state={captions} />
      </div>
    </div>
  );
}

interface LiveDockProps {
  muted: boolean;
  onToggleMute: () => void;
  onEndAndJudge: () => void;
}

export function LiveDock({
  muted,
  onToggleMute,
  onEndAndJudge,
}: LiveDockProps) {
  return (
    <footer className="live-dock" aria-label="Round controls">
      <button
        type="button"
        className={muted ? 'dock-btn is-pressed' : 'dock-btn'}
        aria-pressed={muted}
        aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
        onClick={onToggleMute}
      >
        {muted ? <MicOffIcon /> : <MicIcon />}
        <span className="dock-label">{muted ? 'Unmute' : 'Mute'}</span>
      </button>

      <span className="dock-divider" aria-hidden="true" />

      <button
        type="button"
        className="dock-btn dock-end-btn"
        onClick={onEndAndJudge}
      >
        <StopJudgeIcon />
        <span>End &amp; judge</span>
      </button>
    </footer>
  );
}
