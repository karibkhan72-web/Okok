/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  getCompletedCaptionRows,
  getVisibleCaptionRows,
  type CaptionEngineState,
  type CaptionRow,
} from '../lib/captions';

interface RollingCaptionsProps {
  state: CaptionEngineState;
}

function CaptionLineText({ text }: { text: string }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const measure = () => {
      setOverflows(content.scrollWidth > viewport.clientWidth + 1);
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [text]);

  return (
    <div
      ref={viewportRef}
      className={overflows ? 'caption-text-viewport is-overflowing' : 'caption-text-viewport'}
    >
      <span ref={contentRef} className="caption-text-inner">
        {text}
      </span>
    </div>
  );
}

export const RollingCaptions = memo(function RollingCaptions({ state }: RollingCaptionsProps) {
  const visibleRows = getVisibleCaptionRows(state);
  const completedRows = getCompletedCaptionRows(state);
  const lastRowId = visibleRows.length > 0 ? visibleRows[visibleRows.length - 1].id : 0;

  const prevRowIdsRef = useRef<number[]>([]);
  const [exitingRow, setExitingRow] = useState<CaptionRow | null>(null);
  const [rolling, setRolling] = useState(false);
  const rollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const prevIds = prevRowIdsRef.current;
    const currIds = visibleRows.map((r) => r.id);
    const spawnedNewBottom =
      currIds.length > 0 &&
      prevIds.length > 0 &&
      currIds[currIds.length - 1] !== prevIds[prevIds.length - 1];

    if (spawnedNewBottom) {
      const evictedId = prevIds.length === 3 && !currIds.includes(prevIds[0]) ? prevIds[0] : null;
      const evicted = evictedId ? state.rows.find((r) => r.id === evictedId) ?? null : null;
      setExitingRow(evicted);
      setRolling(true);
      if (rollTimerRef.current !== null) {
        window.clearTimeout(rollTimerRef.current);
      }
      rollTimerRef.current = window.setTimeout(() => {
        setRolling(false);
        setExitingRow(null);
      }, 190);
    }

    prevRowIdsRef.current = currIds;
  }, [lastRowId, visibleRows, state.rows]);

  useEffect(() => {
    return () => {
      if (rollTimerRef.current !== null) {
        window.clearTimeout(rollTimerRef.current);
      }
    };
  }, []);

  const latestCompleted = completedRows.length > 0 ? completedRows[completedRows.length - 1] : null;

  return (
    <section className="captions-box" aria-label="Live captions">
      <div className="captions-stage">
        {visibleRows.length === 0 ? (
          <div className="caption-empty">Captions appear here.</div>
        ) : (
          <div className={rolling ? 'captions-track is-rolling' : 'captions-track'}>
            {exitingRow ? (
              <div key={`exit-${exitingRow.id}`} className="caption-row is-exiting" aria-hidden="true">
                <span
                  className={
                    exitingRow.speaker === 'YOU'
                      ? 'caption-speaker is-you'
                      : 'caption-speaker is-gemini'
                  }
                >
                  {exitingRow.speaker === 'YOU' ? 'You' : 'Gemini'}
                </span>
                <CaptionLineText text={exitingRow.text} />
              </div>
            ) : null}
            {visibleRows.map((row, idx) => {
              const isOldestOfThree = visibleRows.length === 3 && idx === 0;
              return (
                <div
                  key={row.id}
                  className={isOldestOfThree ? 'caption-row is-older' : 'caption-row'}
                >
                  <span
                    className={
                      row.speaker === 'YOU'
                        ? 'caption-speaker is-you'
                        : 'caption-speaker is-gemini'
                    }
                  >
                    {row.speaker === 'YOU' ? 'You' : 'Gemini'}
                  </span>
                  <CaptionLineText text={row.text} />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Visually hidden polite live region receiving completed utterances only */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {latestCompleted
          ? `${latestCompleted.speaker === 'YOU' ? 'You' : 'Gemini'}: ${latestCompleted.text}`
          : ''}
      </div>
    </section>
  );
});
