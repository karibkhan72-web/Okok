/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useEffect, useRef, useState } from 'react';
import { JUDGE_MODEL_LABEL } from '../lib/prompts';
import { CloseIcon, ExternalLinkIcon, KeyIcon } from './Icons';

interface ApiKeyModalProps {
  open: boolean;
  hasKey: boolean;
  onClose: () => void;
  onOpenKeyPicker: () => Promise<boolean>;
}

export function ApiKeyModal({
  open,
  hasKey,
  onClose,
  onOpenKeyPicker,
}: ApiKeyModalProps) {
  const backdropPointerDownRef = useRef(false);
  const [standaloneHint, setStandaloneHint] = useState(false);

  useEffect(() => {
    if (!open) {
      setStandaloneHint(false);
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
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const handleOpenPickerClick = async () => {
    const opened = await onOpenKeyPicker();
    if (!opened) {
      setStandaloneHint(true);
    }
  };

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
        className="stone-card key-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hotseat-key-modal-title"
      >
        <div className="key-modal-header">
          <div className="key-modal-title-group">
            <span className={hasKey ? 'key-status-pill is-connected' : 'key-status-pill is-missing'}>
              <span className="key-status-dot" aria-hidden="true" />
              <span>{hasKey ? 'API key connected' : 'No API key added'}</span>
            </span>
            <h2 id="hotseat-key-modal-title" className="key-modal-title">
              {hasKey ? 'Gemini API key' : 'Link your Gemini API key'}
            </h2>
          </div>
          <button
            type="button"
            className="key-modal-close"
            onClick={onClose}
            aria-label="Close API key dialog"
          >
            <CloseIcon />
          </button>
        </div>

        <div className="key-modal-body">
          <p className="key-modal-copy">
            Use a <strong>Gemini API key</strong> from a Google Cloud project with{' '}
            <strong>billing enabled</strong> and access to <strong>Gemini Live</strong> (real-time
            voice debate) and <strong>{JUDGE_MODEL_LABEL}</strong> (live judge &amp; verdict).
          </p>
          <p className="key-modal-hint">
            Free-tier keys without billing or Gemini Live access won&rsquo;t be able to start a
            round.
          </p>

          {standaloneHint ? (
            <div className="key-modal-fallback" role="status">
              <span>
                The built-in key picker opens when running inside AI Studio. Outside AI Studio, set{' '}
                <code className="key-modal-code">GEMINI_API_KEY</code> in{' '}
                <strong>Settings &rarr; Secrets</strong> or create a key in{' '}
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="key-modal-inline-link"
                >
                  AI Studio
                  <ExternalLinkIcon width={13} height={13} />
                </a>
                .
              </span>
            </div>
          ) : null}
        </div>

        <div className="key-modal-footer">
          <button
            type="button"
            className="primary-btn"
            onClick={() => void handleOpenPickerClick()}
          >
            <KeyIcon />
            <span>{hasKey ? 'Change API key' : 'Select API key'}</span>
          </button>

          <button type="button" className="card-secondary-btn key-modal-done-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
