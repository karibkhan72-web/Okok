/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useRef, useState } from 'react';
import {
  ALLOWED_VOICES,
  JUDGE_MODEL_OPTIONS,
  LIVE_MODEL,
  VOICE_OPTIONS,
} from '../lib/prompts';
import type { UserPreferences } from '../types';
import {
  CheckIcon,
  CloseIcon,
  MicIcon,
  ShieldIcon,
  SlidersIcon,
} from './Icons';

interface SettingsModalProps {
  open: boolean;
  preferences: UserPreferences;
  signedIn: boolean;
  saving: boolean;
  onClose: () => void;
  onChangePreferences: (next: UserPreferences) => void;
}

type SettingsTab = 'models' | 'permissions';
type MicStatus = 'unknown' | 'granted' | 'denied' | 'prompt' | 'unsupported';

const ALL_VOICES = Array.from(ALLOWED_VOICES).sort();

export function SettingsModal({
  open,
  preferences,
  signedIn,
  saving,
  onClose,
  onChangePreferences,
}: SettingsModalProps) {
  const backdropPointerDownRef = useRef(false);
  const [tab, setTab] = useState<SettingsTab>('models');
  const [micStatus, setMicStatus] = useState<MicStatus>('unknown');
  const [testingMic, setTestingMic] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [micMessage, setMicMessage] = useState<string | null>(null);

  const testStreamRef = useRef<MediaStream | null>(null);
  const testCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);

  const stopMicTest = () => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (testStreamRef.current) {
      for (const track of testStreamRef.current.getTracks()) {
        track.stop();
      }
      testStreamRef.current = null;
    }
    if (testCtxRef.current) {
      void testCtxRef.current.close().catch(() => {});
      testCtxRef.current = null;
    }
    setTestingMic(false);
    setMicLevel(0);
  };

  useEffect(() => {
    if (!open) {
      stopMicTest();
      setMicMessage(null);
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);

    // Query live microphone permission state when supported.
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      void navigator.permissions
        .query({ name: 'microphone' as PermissionName })
        .then((status) => {
          setMicStatus(status.state as MicStatus);
          status.onchange = () => setMicStatus(status.state as MicStatus);
        })
        .catch(() => setMicStatus('unknown'));
    } else if (!navigator.mediaDevices?.getUserMedia) {
      setMicStatus('unsupported');
    }

    return () => {
      stopMicTest();
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const handleToggleMicTest = async () => {
    if (testingMic) {
      stopMicTest();
      return;
    }
    setMicMessage(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicStatus('unsupported');
      setMicMessage('This browser does not support microphone capture.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      testStreamRef.current = stream;
      setMicStatus('granted');
      setTestingMic(true);

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      testCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        if (!testStreamRef.current) return;
        analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i += 1) {
          const v = (data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / data.length);
        setMicLevel(Math.min(1, rms * 3.8));
        rafRef.current = window.requestAnimationFrame(tick);
      };
      tick();
    } catch (err) {
      const name = (err as Error)?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setMicStatus('denied');
        setMicMessage('Microphone access is blocked. Allow it in your browser site settings.');
      } else {
        setMicMessage('Could not access a microphone. Check your audio device.');
      }
      stopMicTest();
    }
  };

  const micStatusLabel =
    micStatus === 'granted'
      ? 'Allowed'
      : micStatus === 'denied'
        ? 'Blocked'
        : micStatus === 'prompt'
          ? 'Ask on start'
          : micStatus === 'unsupported'
            ? 'Unavailable'
            : 'Checked on start';

  const micStatusClass =
    micStatus === 'granted'
      ? 'is-allowed'
      : micStatus === 'denied' || micStatus === 'unsupported'
        ? 'is-blocked'
        : 'is-neutral';

  const curatedIds = new Set(VOICE_OPTIONS.map((v) => v.id));
  const extraVoices = ALL_VOICES.filter((v) => !curatedIds.has(v));

  return (
    <div
      className="key-modal-backdrop"
      role="presentation"
      onPointerDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) {
          onClose();
        }
        backdropPointerDownRef.current = false;
      }}
    >
      <div
        className="stone-card app-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hotseat-settings-title"
      >
        <div className="key-modal-header">
          <div className="key-modal-title-group">
            <span className="key-status-pill is-neutral-stone">
              <span>{signedIn ? (saving ? 'Syncing…' : 'Synced to account') : 'Session preferences'}</span>
            </span>
            <h2 id="hotseat-settings-title" className="key-modal-title">
              Studio Settings
            </h2>
          </div>
          <button
            type="button"
            className="key-modal-close"
            onClick={onClose}
            aria-label="Close settings dialog"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="modal-tabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'models'}
            className={tab === 'models' ? 'modal-tab is-active' : 'modal-tab'}
            onClick={() => setTab('models')}
          >
            <SlidersIcon />
            <span>Model &amp; Voice</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'permissions'}
            className={tab === 'permissions' ? 'modal-tab is-active' : 'modal-tab'}
            onClick={() => setTab('permissions')}
          >
            <ShieldIcon />
            <span>Permissions &amp; Privacy</span>
          </button>
        </div>

        {tab === 'models' ? (
          <div className="modal-scroll-body">
            <div className="settings-group">
              <div className="settings-group-head">
                <h3 className="settings-label">Live debate model</h3>
                <span className="settings-chip">{LIVE_MODEL.replace('models/', '')}</span>
              </div>
              <p className="settings-help">
                Full-duplex real-time voice debate over WebRTC. Sessions run with{' '}
                <code className="key-modal-code">store: false</code> so audio is not retained upstream.
              </p>
            </div>

            <div className="settings-group">
              <h3 className="settings-label">Judge &amp; momentum model</h3>
              <div className="model-option-list" role="radiogroup" aria-label="Judge model">
                {JUDGE_MODEL_OPTIONS.map((option) => {
                  const active = preferences.judgeModel === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={active ? 'model-option-card is-selected' : 'model-option-card'}
                      onClick={() =>
                        onChangePreferences({
                          ...preferences,
                          judgeModel: option.id,
                        })
                      }
                    >
                      <span className="model-option-main">
                        <span className="model-option-title">{option.label}</span>
                        <span className="model-option-desc">{option.description}</span>
                      </span>
                      {active ? <CheckIcon className="topic-option-check" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="settings-group">
              <div className="settings-group-head">
                <h3 className="settings-label">Gemini voice</h3>
                <span className="settings-chip">{preferences.voiceName}</span>
              </div>
              <div className="voice-grid" role="radiogroup" aria-label="Gemini voice">
                {VOICE_OPTIONS.map((voice) => {
                  const active = preferences.voiceName === voice.id;
                  return (
                    <button
                      key={voice.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={active ? 'voice-pill is-selected' : 'voice-pill'}
                      onClick={() =>
                        onChangePreferences({
                          ...preferences,
                          voiceName: voice.id,
                        })
                      }
                    >
                      <span className="voice-pill-name">{voice.id}</span>
                      <span className="voice-pill-tone">{voice.tone}</span>
                    </button>
                  );
                })}
              </div>

              <label className="settings-select-row" htmlFor="extra-voice-select">
                <span>All available voices</span>
                <select
                  id="extra-voice-select"
                  className="settings-select"
                  value={preferences.voiceName}
                  onChange={(e) =>
                    onChangePreferences({
                      ...preferences,
                      voiceName: e.target.value,
                    })
                  }
                >
                  {VOICE_OPTIONS.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.id} ({v.tone})
                    </option>
                  ))}
                  {extraVoices.length > 0 ? (
                    <optgroup label="More voices">
                      {extraVoices.map((voice) => (
                        <option key={voice} value={voice}>
                          {voice}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                </select>
              </label>
            </div>
          </div>
        ) : (
          <div className="modal-scroll-body">
            <div className="settings-group">
              <div className="settings-group-head">
                <h3 className="settings-label">Microphone test</h3>
                <span className={`perm-badge ${micStatusClass}`}>{micStatusLabel}</span>
              </div>
              <p className="settings-help">
                Test your input level before stepping into the round. Audio stops immediately when
                you end the test or close this window.
              </p>
              <div className="mic-test-row">
                <button
                  type="button"
                  className={testingMic ? 'card-secondary-btn is-testing' : 'primary-btn'}
                  onClick={() => void handleToggleMicTest()}
                >
                  <MicIcon />
                  <span>{testingMic ? 'Stop test' : 'Test microphone'}</span>
                </button>
                <div className="mic-meter" aria-label="Microphone level" role="progressbar" aria-valuenow={Math.round(micLevel * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div className="mic-meter-fill" style={{ width: `${Math.round(micLevel * 100)}%` }} />
                </div>
              </div>
              {micMessage ? (
                <p className="settings-inline-alert" role="alert">
                  {micMessage}
                </p>
              ) : null}
            </div>

            <div className="settings-group">
              <h3 className="settings-label">Browser &amp; server access policy</h3>
              <div className="perm-list">
                <div className="perm-row">
                  <div>
                    <div className="perm-name">Microphone</div>
                    <div className="perm-desc">Used only during live rounds &amp; highlight clip capture</div>
                  </div>
                  <span className={`perm-badge ${micStatusClass}`}>{micStatusLabel}</span>
                </div>
                <div className="perm-row">
                  <div>
                    <div className="perm-name">Clipboard</div>
                    <div className="perm-desc">Optional, used when clicking &ldquo;Copy notes&rdquo;</div>
                  </div>
                  <span className="perm-badge is-neutral">On action</span>
                </div>
                <div className="perm-row">
                  <div>
                    <div className="perm-name">Camera</div>
                    <div className="perm-desc">Enforced off by server Permissions-Policy</div>
                  </div>
                  <span className="perm-badge is-blocked">Blocked</span>
                </div>
                <div className="perm-row">
                  <div>
                    <div className="perm-name">Geolocation</div>
                    <div className="perm-desc">Enforced off by server Permissions-Policy</div>
                  </div>
                  <span className="perm-badge is-blocked">Blocked</span>
                </div>
              </div>
            </div>

            <div className="settings-group">
              <h3 className="settings-label">Debate history &amp; privacy</h3>
              <label className="toggle-row">
                <span className="toggle-text">
                  <span className="perm-name">Auto-save verdicts</span>
                  <span className="perm-desc">
                    Automatically save completed scorecards to your private history when signed in
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={preferences.autoSaveHistory}
                  onChange={(e) =>
                    onChangePreferences({
                      ...preferences,
                      autoSaveHistory: e.target.checked,
                    })
                  }
                />
              </label>
              <label className="toggle-row">
                <span className="toggle-text">
                  <span className="perm-name">Save spoken transcript</span>
                  <span className="perm-desc">
                    Include text transcript lines alongside saved verdicts (audio is never uploaded to history)
                  </span>
                </span>
                <input
                  type="checkbox"
                  checked={preferences.saveTranscript}
                  onChange={(e) =>
                    onChangePreferences({
                      ...preferences,
                      saveTranscript: e.target.checked,
                    })
                  }
                />
              </label>
            </div>
          </div>
        )}

        <div className="key-modal-footer">
          <span className="settings-footer-note">
            Changes apply to the next round.
          </span>
          <button type="button" className="card-secondary-btn key-modal-done-btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
