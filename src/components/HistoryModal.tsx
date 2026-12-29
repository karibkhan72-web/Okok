/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { useEffect, useRef } from 'react';
import { getJudgeModelLabel } from '../lib/prompts';
import type { DebateSummary, DebateWinnerFilter, UserDebateStats } from '../types';
import { CloseIcon, HistoryIcon, TrashIcon, UserIcon } from './Icons';

interface HistoryModalProps {
  open: boolean;
  signedIn: boolean;
  authBusy: boolean;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  openingDebateId: string | null;
  error: string | null;
  stats: UserDebateStats;
  winnerFilter: DebateWinnerFilter;
  items: DebateSummary[];
  onClose: () => void;
  onSignIn: () => void;
  onChangeFilter: (next: DebateWinnerFilter) => void;
  onLoadMore: () => void;
  onSelectDebate: (debate: DebateSummary) => void;
  onDeleteDebate: (debate: DebateSummary) => void;
}

const FILTERS: Array<{ value: DebateWinnerFilter; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'USER', label: 'Won' },
  { value: 'GEMINI', label: 'Lost' },
  { value: 'DRAW', label: 'Draw' },
];

function formatDate(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

export function HistoryModal({
  open,
  signedIn,
  authBusy,
  loading,
  loadingMore,
  hasMore,
  openingDebateId,
  error,
  stats,
  winnerFilter,
  items,
  onClose,
  onSignIn,
  onChangeFilter,
  onLoadMore,
  onSelectDebate,
  onDeleteDebate,
}: HistoryModalProps) {
  const backdropPointerDownRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const badgeCount = stats.totalDebates > 0 ? stats.totalDebates : items.length;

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
        aria-labelledby="hotseat-history-title"
      >
        <div className="key-modal-header">
          <div className="key-modal-title-group">
            <span className="key-status-pill is-neutral-stone">
              <HistoryIcon width={13} height={13} />
              <span>
                {signedIn
                  ? `${badgeCount} saved round${badgeCount === 1 ? '' : 's'}`
                  : 'Account history'}
              </span>
            </span>
            <h2 id="hotseat-history-title" className="key-modal-title">
              Debate History
            </h2>
          </div>
          <button
            type="button"
            className="key-modal-close"
            onClick={onClose}
            aria-label="Close debate history"
          >
            <CloseIcon />
          </button>
        </div>

        {signedIn ? (
          <div className="history-controls">
            <div className="history-filter-row" role="tablist" aria-label="Filter debates by result">
              {FILTERS.map((f) => {
                const active = winnerFilter === f.value;
                return (
                  <button
                    key={f.value}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={active ? 'history-filter-pill is-active' : 'history-filter-pill'}
                    onClick={() => onChangeFilter(f.value)}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>
            {stats.totalDebates > 0 ? (
              <div className="history-stats-strip tabular" aria-label="Lifetime record">
                <span className="is-win">{stats.wins}W</span>
                <span aria-hidden="true">·</span>
                <span className="is-loss">{stats.losses}L</span>
                <span aria-hidden="true">·</span>
                <span className="is-draw">{stats.draws}D</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="modal-scroll-body">
          {!signedIn ? (
            <div className="history-empty-state">
              <p className="key-modal-copy">
                Sign in with Google to save your scorecards, transcripts, and voice/model settings
                privately across sessions.
              </p>
              <button
                type="button"
                className="primary-btn"
                disabled={authBusy}
                onClick={onSignIn}
              >
                <UserIcon />
                <span>{authBusy ? 'Signing in…' : 'Sign in with Google'}</span>
              </button>
            </div>
          ) : loading ? (
            <div className="history-empty-state">
              <p className="key-modal-hint">Loading your saved debates…</p>
            </div>
          ) : error ? (
            <div className="system-banner on-stone" role="alert">
              <span>{error}</span>
            </div>
          ) : items.length === 0 ? (
            <div className="history-empty-state">
              <p className="key-modal-copy">
                {winnerFilter === 'ALL'
                  ? 'No saved debates yet.'
                  : 'No debates match this filter yet.'}
              </p>
              <p className="key-modal-hint">
                {winnerFilter === 'ALL'
                  ? 'Finish a 90-second round while signed in and your verdict will appear here.'
                  : 'Try another result filter or finish another round.'}
              </p>
            </div>
          ) : (
            <div className="history-list">
              {items.map((item) => {
                const badgeClass =
                  item.winner === 'USER'
                    ? 'is-win'
                    : item.winner === 'GEMINI'
                      ? 'is-loss'
                      : 'is-draw';
                const badgeText =
                  item.winner === 'USER'
                    ? 'Won'
                    : item.winner === 'GEMINI'
                      ? 'Lost'
                      : 'Draw';
                const isOpening = openingDebateId === item.id;

                return (
                  <article key={item.id} className="history-item">
                    <button
                      type="button"
                      className="history-item-main"
                      disabled={isOpening}
                      onClick={() => onSelectDebate(item)}
                    >
                      <div className="history-item-top">
                        <span className={`history-result-pill ${badgeClass}`}>{badgeText}</span>
                        <span className="history-item-date">
                          {isOpening ? 'Opening…' : formatDate(item.createdAtMs)}
                        </span>
                      </div>
                      <h3 className="history-item-topic">{item.topic}</h3>
                      <p className="history-item-headline">{item.headline}</p>
                      <div className="history-item-meta">
                        <span className="tabular">
                          Avg {item.userAvg}–{item.geminiAvg}
                        </span>
                        <span>{item.voiceName}</span>
                        <span>{getJudgeModelLabel(item.judgeModel)}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="history-delete-btn"
                      aria-label={`Delete debate: ${item.topic}`}
                      title="Delete debate"
                      disabled={isOpening}
                      onClick={() => onDeleteDebate(item)}
                    >
                      <TrashIcon />
                    </button>
                  </article>
                );
              })}

              {hasMore ? (
                <button
                  type="button"
                  className="card-secondary-btn history-load-more-btn"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore ? 'Loading more…' : 'Load more rounds'}
                </button>
              ) : null}
            </div>
          )}
        </div>

        <div className="key-modal-footer">
          <span className="settings-footer-note">
            Only you can view or delete your saved rounds.
          </span>
          <button type="button" className="card-secondary-btn key-modal-done-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
