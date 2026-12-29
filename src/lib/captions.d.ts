/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
export type CaptionSpeaker = 'YOU' | 'GEMINI';

export interface CaptionRow {
  id: number;
  speaker: CaptionSpeaker;
  text: string;
  rawText: string;
  startedAtMs: number;
  updatedAtMs: number;
  timestampSec: number;
  wordsSinceCovered: number;
  revision: number;
}

export interface CaptionEngineState {
  rows: CaptionRow[];
  nextId: number;
  activeRowIndexBySpeaker: Record<CaptionSpeaker, number | null>;
  completedRowIds: number[];
}

export const OVERLAP_SILENCE_MS: number;
export const OVERLAP_WORD_LIMIT: number;
export const MAX_VISIBLE_ROWS: number;

export function createCaptionState(): CaptionEngineState;
export function countWords(text: string): number;
export function pushCaptionChunk(
  state: CaptionEngineState,
  input: {
    speaker: CaptionSpeaker;
    text: string;
    nowMs: number;
    roundStartMs?: number;
  },
): CaptionEngineState;
export function getVisibleCaptionRows(state: CaptionEngineState): CaptionRow[];
export function getCompletedCaptionRows(state: CaptionEngineState): CaptionRow[];
export function toJudgeTranscript(
  state: CaptionEngineState,
): Array<{ speaker: CaptionSpeaker; text: string; timestampSec: number }>;
