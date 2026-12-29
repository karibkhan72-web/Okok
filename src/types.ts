/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
export type Stage = 'setup' | 'live' | 'post';
export type Speaker = 'YOU' | 'GEMINI';
export type Winner = 'USER' | 'GEMINI' | 'DRAW';
export type MomentumLeader = 'USER' | 'GEMINI' | 'EVEN';

export interface TopicPreset {
  id: string;
  title: string;
  sideA: string;
  sideB: string;
}

export interface MomentumState {
  userShare: number; // 15..85 semantic argument edge for the user
  leader: MomentumLeader;
  reason: string;
}

export interface ScorecardRow {
  dimension: string;
  userScore: number;
  geminiScore: number;
  note: string;
}

export interface ArgumentCrack {
  timestampSec: number;
  moment: string;
  counter: string;
}

export interface SpiciestExchange {
  startSec: number;
  endSec: number;
  userQuote: string;
  geminiQuote: string;
  caption: string;
}

export interface JudgeVerdict {
  winner: Winner;
  headline: string;
  ruling: string;
  scorecard: ScorecardRow[];
  cracks: ArgumentCrack[];
  spiciestExchange: SpiciestExchange;
  talkingPoints: string[];
}

export interface RoundConfig {
  topic: string;
  userStance: string;
  geminiStance: string;
  voiceName: string;
  judgeModel?: string;
}

export interface TranscriptLine {
  speaker: Speaker;
  text: string;
  timestampSec: number;
}

export interface UserPreferences {
  voiceName: string;
  judgeModel: string;
  autoSaveHistory: boolean;
  saveTranscript: boolean;
}

export type DebateWinnerFilter = 'ALL' | Winner;

export interface DebateSummary {
  id: string;
  ownerUid: string;
  topic: string;
  userStance: string;
  geminiStance: string;
  winner: Winner;
  headline: string;
  userAvg: number;
  geminiAvg: number;
  voiceName: string;
  judgeModel: string;
  durationSec: number;
  hasTranscript: boolean;
  createdAtMs: number;
  /** Optional inline legacy fields for documents written before split storage. */
  verdict?: JudgeVerdict;
  transcript?: TranscriptLine[];
}

export interface DebateDetail {
  ownerUid: string;
  verdict: JudgeVerdict;
  transcript?: TranscriptLine[];
  createdAtMs: number;
}

export interface UserDebateStats {
  totalDebates: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface SavedDebate {
  id: string;
  ownerUid: string;
  topic: string;
  userStance: string;
  geminiStance: string;
  voiceName: string;
  judgeModel: string;
  durationSec: number;
  verdict: JudgeVerdict;
  transcript?: TranscriptLine[];
  createdAtMs: number;
}

export interface ClipTranscriptHint {
  speaker: 'ME' | 'GEMINI';
  text: string;
  startSec: number; // relative to clip start (0..durationSec)
  endSec: number;
}

export interface AlignedCaptionSegment {
  speaker: 'ME' | 'GEMINI';
  startSec: number;
  endSec: number;
  text: string;
}

export interface HighlightAudioClip {
  url: string;
  bytes: Uint8Array;
  durationSec: number;
  clipStartSec: number;
  clipEndSec: number;
  rmsStepSec: number;
  userRms: number[];
  geminiRms: number[];
  transcriptHints: ClipTranscriptHint[];
}
