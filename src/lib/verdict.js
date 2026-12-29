/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Deterministic verdict normalization and empty-transcript fallback shared by
// server.js and unit tests.

export const EXPECTED_DIMENSIONS = ['Logic', 'Evidence', 'Persuasion', 'Composure'];

/** @param {unknown} text */
export function sanitizeNoEmDash(text) {
  return String(text ?? '')
    .replace(/\s*\u2014\s*/g, ', ')
    .replace(/\s+\u2013\s+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** @param {unknown} value @param {number} maxLen */
export function clampString(value, maxLen) {
  return String(value ?? '').replace(/\0/g, '').trim().slice(0, maxLen);
}

/** @param {unknown} value @param {number} fallback */
export function safeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Deterministic fallback when no spoken transcript was recorded during a round.
 */
export function buildEmptyTranscriptVerdict() {
  return {
    winner: 'DRAW',
    headline: 'No speech captured',
    ruling:
      'No spoken exchanges were recorded during this round. Start a rematch and make sure your microphone is active before the clock starts.',
    scorecard: [
      {
        dimension: 'Logic',
        userScore: 0,
        geminiScore: 0,
        note: 'No arguments were spoken to evaluate.',
      },
      {
        dimension: 'Evidence',
        userScore: 0,
        geminiScore: 0,
        note: 'No examples or proof points were recorded.',
      },
      {
        dimension: 'Persuasion',
        userScore: 0,
        geminiScore: 0,
        note: 'Speak through the round to score momentum and framing.',
      },
      {
        dimension: 'Composure',
        userScore: 0,
        geminiScore: 0,
        note: 'No live exchanges occurred under clock pressure.',
      },
    ],
    cracks: [],
    spiciestExchange: {
      startSec: 0,
      endSec: 0,
      userQuote: 'No spoken line recorded.',
      geminiQuote: 'No spoken reply recorded.',
      caption: 'No exchange recorded in this round.',
    },
    talkingPoints: [],
  };
}

/**
 * Validates, clamps, and sanitizes raw model judge output so every numeric field
 * is finite and bounded inside [0, 100] or [0, durationSec].
 * @param {any} raw
 * @param {number} durationSec
 */
export function normalizeVerdict(raw, durationSec) {
  const winner =
    raw?.winner === 'USER' || raw?.winner === 'GEMINI' || raw?.winner === 'DRAW'
      ? raw.winner
      : 'DRAW';

  const byDim = new Map();
  if (Array.isArray(raw?.scorecard)) {
    for (const row of raw.scorecard) {
      const name = String(row?.dimension || '').trim().toLowerCase();
      if (name) byDim.set(name, row);
    }
  }

  const scorecard = EXPECTED_DIMENSIONS.map((dimension) => {
    const match = byDim.get(dimension.toLowerCase());
    const userScore = Math.max(0, Math.min(100, Math.round(safeNumber(match?.userScore, 50))));
    const geminiScore = Math.max(0, Math.min(100, Math.round(safeNumber(match?.geminiScore, 50))));
    const note = sanitizeNoEmDash(clampString(match?.note || 'Evenly contested on this axis.', 160));
    return { dimension, userScore, geminiScore, note };
  });

  const maxSec = Math.max(1, Math.round(safeNumber(durationSec, 90)));

  const cracks = Array.isArray(raw?.cracks)
    ? raw.cracks.slice(0, 3).map((item) => ({
        timestampSec: Math.max(0, Math.min(maxSec, Math.round(safeNumber(item?.timestampSec, 0)))),
        moment: sanitizeNoEmDash(clampString(item?.moment || 'Claim went unsupported under follow-up.', 240)),
        counter: sanitizeNoEmDash(clampString(item?.counter || 'Anchor the claim with one concrete example.', 240)),
      }))
    : [];

  const rawStart = Math.max(
    0,
    Math.min(maxSec, Math.round(safeNumber(raw?.spiciestExchange?.startSec, 0))),
  );
  const defaultEnd = Math.min(maxSec, rawStart + 8);
  const rawEnd = Math.max(
    rawStart,
    Math.min(maxSec, Math.round(safeNumber(raw?.spiciestExchange?.endSec, defaultEnd))),
  );

  const spiciestExchange = {
    startSec: rawStart,
    endSec: rawEnd,
    userQuote: sanitizeNoEmDash(clampString(raw?.spiciestExchange?.userQuote || 'No clear user quote recorded.', 240)),
    geminiQuote: sanitizeNoEmDash(clampString(raw?.spiciestExchange?.geminiQuote || 'No clear Gemini quote recorded.', 240)),
    caption: sanitizeNoEmDash(clampString(raw?.spiciestExchange?.caption || 'Sharpest clash of the round.', 160)),
  };

  const talkingPoints = Array.isArray(raw?.talkingPoints)
    ? raw.talkingPoints
        .map((pt) => sanitizeNoEmDash(clampString(pt, 240)))
        .filter(Boolean)
        .slice(0, 5)
    : [];

  return {
    winner,
    headline: sanitizeNoEmDash(clampString(raw?.headline || 'Round complete', 90)),
    ruling: sanitizeNoEmDash(clampString(raw?.ruling || 'Both corners traded sharp points across the round.', 360)),
    scorecard,
    cracks,
    spiciestExchange,
    talkingPoints,
  };
}
