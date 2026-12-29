/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useEffect, useRef, useState } from 'react';
import { TOPIC_PRESETS } from '../data/presets';
import { JUDGE_MODEL_LABEL } from '../lib/prompts';
import { CheckIcon, ChevronDownIcon, SlidersIcon, SwapIcon } from './Icons';

interface SetupStageProps {
  selectedTopicId: string;
  onSelectTopic: (topicId: string) => void;
  customTopic: string;
  onCustomTopicChange: (value: string) => void;
  userSide: 'A' | 'B';
  onUserSideChange: (side: 'A' | 'B') => void;
  onSwapSides: () => void;
  canStart: boolean;
  startDisabledReason: string | null;
  systemBanner: string | null;
  bannerActionLabel?: string | null;
  onBannerAction?: () => void;
  onStartRound: () => void;
  voiceName: string;
  judgeModelLabel: string;
  onOpenSettings: () => void;
}

export function SetupStage({
  selectedTopicId,
  onSelectTopic,
  customTopic,
  onCustomTopicChange,
  userSide,
  onSwapSides,
  canStart,
  startDisabledReason,
  systemBanner,
  bannerActionLabel,
  onBannerAction,
  onStartRound,
  voiceName,
  judgeModelLabel,
  onOpenSettings,
}: SetupStageProps) {
  const [swapAnimKey, setSwapAnimKey] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  const activePreset = TOPIC_PRESETS.find((t) => t.id === selectedTopicId);
  const sideALabel = activePreset ? activePreset.sideA : 'For';
  const sideBLabel = activePreset ? activePreset.sideB : 'Against';
  const userStance = userSide === 'A' ? sideALabel : sideBLabel;
  const geminiStance = userSide === 'A' ? sideBLabel : sideALabel;
  const isCustom = selectedTopicId === 'custom';
  const displayTopicTitle = activePreset ? activePreset.title : customTopic.trim();

  const handleSwap = () => {
    setSwapAnimKey((k) => k + 1);
    onSwapSides();
  };

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const handlePickTopic = (topicId: string) => {
    onSelectTopic(topicId);
    setMenuOpen(false);
    if (topicId === 'custom') {
      window.requestAnimationFrame(() => customInputRef.current?.focus());
    }
  };

  return (
    <div className="stage-enter setup-stage">
      <div className="setup-grid">
        <div className="setup-hero">
          <h1 className="display-h1 setup-title">
            Step into the
            <br />
            <span className="setup-title-accent">Hot Seat</span>
          </h1>
          <p className="setup-sub">
            Pick a hot take and go toe-to-toe in a 90-second live voice debate against Gemini.
          </p>
        </div>

        <aside className="setup-card-column" aria-label="Debate setup">
          <div className="stone-card setup-card">
            <div className="setup-card-inner">
              <div className="topic-picker" ref={pickerRef}>
                {isCustom ? (
                  <div className="topic-inline-edit">
                    <label htmlFor="custom-topic-input" className="sr-only">
                      Type your prompt here
                    </label>
                    <input
                      ref={customInputRef}
                      id="custom-topic-input"
                      type="text"
                      className="topic-inline-input"
                      value={customTopic}
                      maxLength={140}
                      placeholder="Type your prompt here"
                      onFocus={() => setMenuOpen(false)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && canStart) {
                          e.preventDefault();
                          onStartRound();
                        }
                      }}
                      onChange={(e) => onCustomTopicChange(e.target.value)}
                    />
                    <button
                      type="button"
                      className={menuOpen ? 'topic-chevron-btn is-open' : 'topic-chevron-btn'}
                      aria-haspopup="listbox"
                      aria-expanded={menuOpen}
                      aria-label="Choose a preset debate topic"
                      onClick={() => setMenuOpen((open) => !open)}
                    >
                      <ChevronDownIcon className="topic-trigger-chevron" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={menuOpen ? 'topic-trigger is-open' : 'topic-trigger'}
                    aria-haspopup="listbox"
                    aria-expanded={menuOpen}
                    aria-label="Choose a debate topic"
                    onClick={() => setMenuOpen((open) => !open)}
                  >
                    <span className="topic-trigger-label">{displayTopicTitle}</span>
                    <ChevronDownIcon className="topic-trigger-chevron" />
                  </button>
                )}

                {menuOpen ? (
                  <div className="topic-menu" role="listbox" aria-label="Debate topics">
                    {TOPIC_PRESETS.map((topic) => {
                      const selected = selectedTopicId === topic.id;
                      return (
                        <button
                          key={topic.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={selected ? 'topic-option is-selected' : 'topic-option'}
                          onClick={() => handlePickTopic(topic.id)}
                        >
                          <span className="topic-option-main">
                            <span className="topic-option-title">{topic.title}</span>
                            <span className="topic-option-sides">
                              {topic.sideA} vs. {topic.sideB}
                            </span>
                          </span>
                          {selected ? <CheckIcon className="topic-option-check" /> : null}
                        </button>
                      );
                    })}
                    <div className="topic-menu-divider" aria-hidden="true" />
                    <button
                      type="button"
                      role="option"
                      aria-selected={isCustom}
                      className={isCustom ? 'topic-option is-selected' : 'topic-option'}
                      onClick={() => handlePickTopic('custom')}
                    >
                      <span className="topic-option-main">
                        <span className="topic-option-title">Type your own prompt…</span>
                        <span className="topic-option-sides">Enter any hot take</span>
                      </span>
                      {isCustom ? <CheckIcon className="topic-option-check" /> : null}
                    </button>
                  </div>
                ) : null}
              </div>

              <div className="matchup-row" role="group" aria-label="Debate sides">
                <button
                  type="button"
                  className="corner-tile"
                  onClick={handleSwap}
                  aria-label={`You are ${userStance}. Click to swap sides.`}
                >
                  <span className="corner-tile-role">You are</span>
                  <span
                    key={`you-${swapAnimKey}`}
                    className={
                      swapAnimKey > 0
                        ? 'corner-tile-stance swap-from-right'
                        : 'corner-tile-stance'
                    }
                  >
                    {userStance}
                  </span>
                </button>

                <button
                  type="button"
                  className="swap-icon-btn"
                  onClick={handleSwap}
                  aria-label="Swap sides"
                  title="Swap sides"
                >
                  <SwapIcon
                    key={`swap-${swapAnimKey}`}
                    className={swapAnimKey > 0 ? 'swap-icon-spin' : undefined}
                  />
                </button>

                <button
                  type="button"
                  className="corner-tile"
                  onClick={handleSwap}
                  aria-label={`Gemini is ${geminiStance}. Click to swap sides.`}
                >
                  <span className="corner-tile-role">Gemini is</span>
                  <span
                    key={`gemini-${swapAnimKey}`}
                    className={
                      swapAnimKey > 0
                        ? 'corner-tile-stance swap-from-left'
                        : 'corner-tile-stance'
                    }
                  >
                    {geminiStance}
                  </span>
                </button>
              </div>

              {systemBanner ? (
                <div
                  className={
                    bannerActionLabel
                      ? 'system-banner on-stone has-action'
                      : 'system-banner on-stone'
                  }
                  role="alert"
                >
                  <span>{systemBanner}</span>
                  {bannerActionLabel && onBannerAction ? (
                    <button
                      type="button"
                      className="card-secondary-btn banner-action-btn"
                      onClick={onBannerAction}
                    >
                      {bannerActionLabel}
                    </button>
                  ) : null}
                </div>
              ) : null}

              <button
                type="button"
                className="primary-btn start-round-btn"
                disabled={!canStart}
                title={startDisabledReason || undefined}
                onClick={onStartRound}
              >
                <span>Start 1:30 round</span>
              </button>

              <p className="setup-disclaimer">Do not share personal or sensitive information.</p>
            </div>
          </div>

          <div className="setup-footnote-row">
            <span className="setup-footnote">
              Voice: <strong>{voiceName}</strong> · Judge: <strong>{judgeModelLabel || JUDGE_MODEL_LABEL}</strong>
            </span>
            <button
              type="button"
              className="setup-settings-link"
              onClick={onOpenSettings}
            >
              <SlidersIcon width={13} height={13} />
              <span>Customize</span>
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
