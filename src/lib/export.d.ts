/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
export interface VerdictMarkdownInput {
  winner: 'USER' | 'GEMINI' | 'DRAW';
  headline: string;
  ruling: string;
  scorecard: Array<{
    dimension: string;
    userScore: number;
    geminiScore: number;
    note: string;
  }>;
  cracks: Array<{
    timestampSec: number;
    moment: string;
    counter: string;
  }>;
  spiciestExchange: {
    startSec: number;
    endSec: number;
    userQuote: string;
    geminiQuote: string;
    caption: string;
  };
  talkingPoints: string[];
}

export interface VerdictMetaInput {
  topic: string;
  userStance: string;
  geminiStance: string;
}

export function formatClock(totalSeconds: number): string;
export function slugifyTopic(topic: string): string;
export function verdictCardFilename(topic: string): string;
export function verdictVideoFilename(topic: string, ext?: 'mp4' | 'webm'): string;
export function audioClipFilename(topic: string): string;
export function notesFilename(topic: string): string;
export function scorecardPdfFilename(topic: string): string;
export function computeScorecardSeam(
  scorecard: Array<{ userScore: number; geminiScore: number }>,
): number;
export function formatVerdictMarkdown(
  verdict: VerdictMarkdownInput,
  meta: VerdictMetaInput,
): string;
