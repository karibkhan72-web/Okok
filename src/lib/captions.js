/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Broadcast CEA-708 3-row rolling caption state machine.
// Rules:
// 1. Initial row creation at the bottom on first utterance.
// 2. In-place continuation when speaker's active row is already bottom-most.
// 3. Concurrent streaming during overlaps: Speaker B opens below Speaker A
//    while Speaker A continues appending to their upper row.
// 4. Spawn a fresh bottom row for Speaker A once another speaker has a row
//    below them AND either (a) Speaker A was silent >= 900ms since their last
//    word OR (b) Speaker A has spoken 15 words since the other row opened.
// 5. Expose the 3 most recent rows for display while retaining the full
//    timestamped transcript in memory.

export const OVERLAP_SILENCE_MS = 900;
export const OVERLAP_WORD_LIMIT = 15;
export const MAX_VISIBLE_ROWS = 3;

/**
 * @typedef {'YOU' | 'GEMINI'} CaptionSpeaker
 * @typedef {{
 *   id: number;
 *   speaker: CaptionSpeaker;
 *   text: string;
 *   rawText: string;
 *   startedAtMs: number;
 *   updatedAtMs: number;
 *   timestampSec: number;
 *   wordsSinceCovered: number;
 *   revision: number;
 * }} CaptionRow
 * @typedef {{
 *   rows: CaptionRow[];
 *   nextId: number;
 *   activeRowIndexBySpeaker: Record<CaptionSpeaker, number | null>;
 *   completedRowIds: number[];
 * }} CaptionEngineState
 */

/** @returns {CaptionEngineState} */
export function createCaptionState() {
  return {
    rows: [],
    nextId: 1,
    activeRowIndexBySpeaker: {
      YOU: null,
      GEMINI: null,
    },
    completedRowIds: [],
  };
}

/** @param {string} raw */
function cleanText(raw) {
  return String(raw ?? '')
    .replace(/\u2014/g, ', ')
    .replace(/\s+\u2013\s+/g, ', ');
}

/** @param {string} text */
export function countWords(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

/**
 * Joins an incremental transcription fragment onto an existing raw string.
 * @param {string} existingRaw
 * @param {string} fragment
 */
function joinRawText(existingRaw, fragment) {
  if (!existingRaw) return fragment.trimStart();
  const prevEndsSpace = /\s$/.test(existingRaw);
  const nextStartsSpace = /^\s/.test(fragment);
  const nextStartsPunct = /^[.,!?;:)\]'’]/.test(fragment);
  if (prevEndsSpace || nextStartsSpace || nextStartsPunct) {
    return existingRaw + fragment;
  }
  return `${existingRaw} ${fragment}`;
}

/** @param {string} rawText */
function normalizeDisplayText(rawText) {
  return rawText.replace(/\s+/g, ' ').trim();
}

/**
 * Marks any existing active row of the other speaker as covered (resets its
 * covered word count only when it transitions from bottom-most to covered).
 * @param {CaptionRow[]} rows
 * @param {Record<CaptionSpeaker, number | null>} activeBySpeaker
 * @param {CaptionSpeaker} spawningSpeaker
 * @param {number[]} completedRowIds
 */
function markPreviousRowCovered(rows, activeBySpeaker, spawningSpeaker, completedRowIds) {
  const prevBottomIdx = rows.length - 1;
  if (prevBottomIdx < 0) return;
  const prevBottom = rows[prevBottomIdx];
  if (prevBottom.speaker !== spawningSpeaker) {
    rows[prevBottomIdx] = {
      ...prevBottom,
      wordsSinceCovered: 0,
    };
    return;
  }
  const existingIdx = activeBySpeaker[spawningSpeaker];
  if (existingIdx !== null && rows[existingIdx]) {
    const oldId = rows[existingIdx].id;
    if (!completedRowIds.includes(oldId)) {
      completedRowIds.push(oldId);
    }
  }
}

/**
 * Appends a speech transcript chunk and returns the updated immutable state.
 * @param {CaptionEngineState} state
 * @param {{ speaker: CaptionSpeaker; text: string; nowMs: number; roundStartMs?: number }} input
 * @returns {CaptionEngineState}
 */
export function pushCaptionChunk(state, { speaker, text, nowMs, roundStartMs = 0 }) {
  const cleaned = cleanText(text);
  const trimmed = cleaned.trim();
  if (!trimmed) return state;

  const rows = state.rows.slice();
  const activeRowIndexBySpeaker = { ...state.activeRowIndexBySpeaker };
  const completedRowIds = state.completedRowIds.slice();
  let nextId = state.nextId;

  const timestampSec = Math.max(0, (nowMs - roundStartMs) / 1000);

  /** @param {string} chunkRaw */
  const spawnRow = (chunkRaw) => {
    const prevSpeakerIdx = activeRowIndexBySpeaker[speaker];
    if (prevSpeakerIdx !== null && rows[prevSpeakerIdx]) {
      const oldId = rows[prevSpeakerIdx].id;
      if (!completedRowIds.includes(oldId)) {
        completedRowIds.push(oldId);
      }
    }
    markPreviousRowCovered(rows, activeRowIndexBySpeaker, speaker, completedRowIds);
    const rawText = chunkRaw.trimStart();
    const newRow = {
      id: nextId++,
      speaker,
      rawText,
      text: normalizeDisplayText(rawText),
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
      timestampSec,
      wordsSinceCovered: 0,
      revision: 1,
    };
    rows.push(newRow);
    activeRowIndexBySpeaker[speaker] = rows.length - 1;
  };

  const activeIdx = activeRowIndexBySpeaker[speaker];

  // Rule 1: First utterance for this speaker spawns a row at the bottom.
  if (activeIdx === null || !rows[activeIdx]) {
    spawnRow(cleaned);
    return { rows, nextId, activeRowIndexBySpeaker, completedRowIds };
  }

  const isBottomRow = activeIdx === rows.length - 1;
  const activeRow = rows[activeIdx];

  // Rule 2: Speaker's active row is already bottom-most -> append in place.
  if (isBottomRow) {
    const rawText = joinRawText(activeRow.rawText, cleaned);
    rows[activeIdx] = {
      ...activeRow,
      rawText,
      text: normalizeDisplayText(rawText),
      updatedAtMs: nowMs,
      revision: activeRow.revision + 1,
    };
    return { rows, nextId, activeRowIndexBySpeaker, completedRowIds };
  }

  // Another speaker has a row below this speaker's active row.
  const silenceMs = nowMs - activeRow.updatedAtMs;

  // Rule 4a: Silent >= 900ms while covered -> spawn a fresh bottom row.
  // Rule 4b: Already hit 15 words while covered -> next word spawns a fresh row.
  if (silenceMs >= OVERLAP_SILENCE_MS || activeRow.wordsSinceCovered >= OVERLAP_WORD_LIMIT) {
    spawnRow(cleaned);
    return { rows, nextId, activeRowIndexBySpeaker, completedRowIds };
  }

  // Rule 3 & Rule 4b mid-chunk boundary: append up to remaining word budget to
  // the upper row, then spill word 16+ onto a fresh bottom row.
  const remainingWords = OVERLAP_WORD_LIMIT - activeRow.wordsSinceCovered;
  const chunkWords = countWords(trimmed);

  if (chunkWords <= remainingWords) {
    const rawText = joinRawText(activeRow.rawText, cleaned);
    rows[activeIdx] = {
      ...activeRow,
      rawText,
      text: normalizeDisplayText(rawText),
      updatedAtMs: nowMs,
      wordsSinceCovered: activeRow.wordsSinceCovered + chunkWords,
      revision: activeRow.revision + 1,
    };
    return { rows, nextId, activeRowIndexBySpeaker, completedRowIds };
  }

  const tokens = trimmed.split(/\s+/);
  const keepPart = tokens.slice(0, remainingWords).join(' ');
  const spillPart = tokens.slice(remainingWords).join(' ');

  if (keepPart) {
    const rawText = joinRawText(activeRow.rawText, keepPart);
    rows[activeIdx] = {
      ...activeRow,
      rawText,
      text: normalizeDisplayText(rawText),
      updatedAtMs: nowMs,
      wordsSinceCovered: OVERLAP_WORD_LIMIT,
      revision: activeRow.revision + 1,
    };
  }

  if (spillPart) {
    spawnRow(spillPart);
  }

  return { rows, nextId, activeRowIndexBySpeaker, completedRowIds };
}

/**
 * Returns the 3 most recent caption rows for the live stage.
 * @param {CaptionEngineState} state
 * @returns {CaptionRow[]}
 */
export function getVisibleCaptionRows(state) {
  return state.rows.slice(-MAX_VISIBLE_ROWS);
}

/**
 * Returns completed rows for accessible polite announcements.
 * @param {CaptionEngineState} state
 * @returns {CaptionRow[]}
 */
export function getCompletedCaptionRows(state) {
  const byId = new Map(state.rows.map((r) => [r.id, r]));
  return state.completedRowIds
    .map((id) => byId.get(id))
    .filter(Boolean);
}

/**
 * Converts full caption history to a clean timestamped transcript for the Judge.
 * @param {CaptionEngineState} state
 */
export function toJudgeTranscript(state) {
  return state.rows
    .filter((row) => row.text.trim().length > 0)
    .map((row) => ({
      speaker: row.speaker,
      text: row.text,
      timestampSec: Math.round(row.timestampSec),
    }));
}
