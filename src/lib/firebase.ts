/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  increment,
  limit,
  orderBy,
  query,
  setDoc,
  startAfter,
  where,
  writeBatch,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  DebateDetail,
  DebateSummary,
  DebateWinnerFilter,
  JudgeVerdict,
  SavedDebate,
  TranscriptLine,
  UserDebateStats,
  UserPreferences,
  Winner,
} from '../types';
import { ALLOWED_VOICES, DEFAULT_VOICE, JUDGE_MODEL, resolveJudgeModel } from './prompts';

export const HISTORY_PAGE_SIZE = 10;

export const DEFAULT_PREFERENCES: UserPreferences = {
  voiceName: DEFAULT_VOICE,
  judgeModel: JUDGE_MODEL,
  autoSaveHistory: true,
  saveTranscript: true,
};

export const EMPTY_STATS: UserDebateStats = {
  totalDebates: 0,
  wins: 0,
  losses: 0,
  draws: 0,
};

export interface DebateHistoryPage {
  items: DebateSummary[];
  nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function subscribeToAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

function clampText(value: unknown, maxLen: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function computeAvgScore(
  scorecard: Array<{ userScore: number; geminiScore: number }>,
  side: 'user' | 'gemini',
): number {
  if (!Array.isArray(scorecard) || scorecard.length === 0) return 0;
  const total = scorecard.reduce(
    (sum, row) => sum + Math.max(0, Math.min(100, Number(side === 'user' ? row.userScore : row.geminiScore) || 0)),
    0,
  );
  return Math.max(0, Math.min(100, Math.round(total / scorecard.length)));
}

function winnerStatsField(winner: Winner): 'wins' | 'losses' | 'draws' {
  if (winner === 'USER') return 'wins';
  if (winner === 'GEMINI') return 'losses';
  return 'draws';
}

export function sanitizePreferences(raw: Partial<UserPreferences> | null | undefined): UserPreferences {
  const rawVoice = typeof raw?.voiceName === 'string' ? raw.voiceName.trim() : '';
  return {
    voiceName: ALLOWED_VOICES.has(rawVoice) ? rawVoice : DEFAULT_VOICE,
    judgeModel: resolveJudgeModel(raw?.judgeModel),
    autoSaveHistory: typeof raw?.autoSaveHistory === 'boolean' ? raw.autoSaveHistory : true,
    saveTranscript: typeof raw?.saveTranscript === 'boolean' ? raw.saveTranscript : true,
  };
}

export async function loadUserPreferences(uid: string): Promise<UserPreferences | null> {
  const ref = doc(db, 'users', uid, 'preferences', 'default');
  const snap = await getDoc(ref);
  if (!snap.exists()) return null;
  return sanitizePreferences(snap.data() as Partial<UserPreferences>);
}

export async function saveUserPreferences(
  uid: string,
  prefs: UserPreferences,
): Promise<UserPreferences> {
  const clean = sanitizePreferences(prefs);
  const ref = doc(db, 'users', uid, 'preferences', 'default');
  await setDoc(ref, {
    ...clean,
    updatedAtMs: Date.now(),
  });
  return clean;
}

/** Reads the single tiny aggregate counter doc for badge counts & win/loss/draw totals. */
export async function loadUserStats(uid: string): Promise<UserDebateStats> {
  const ref = doc(db, 'users', uid, 'meta', 'stats');
  const snap = await getDoc(ref);
  if (!snap.exists()) return EMPTY_STATS;
  const data = snap.data() as Partial<UserDebateStats>;
  return {
    totalDebates: Math.max(0, Math.floor(Number(data.totalDebates) || 0)),
    wins: Math.max(0, Math.floor(Number(data.wins) || 0)),
    losses: Math.max(0, Math.floor(Number(data.losses) || 0)),
    draws: Math.max(0, Math.floor(Number(data.draws) || 0)),
  };
}

function normalizeDebateSummary(id: string, raw: DocumentData): DebateSummary {
  const legacyVerdict = raw.verdict as JudgeVerdict | undefined;
  const rawWinner = raw.winner ?? legacyVerdict?.winner;
  const winner: Winner =
    rawWinner === 'USER' || rawWinner === 'GEMINI' || rawWinner === 'DRAW'
      ? rawWinner
      : 'DRAW';

  const userAvg =
    typeof raw.userAvg === 'number'
      ? Math.max(0, Math.min(100, Math.round(raw.userAvg)))
      : legacyVerdict
        ? computeAvgScore(legacyVerdict.scorecard, 'user')
        : 0;
  const geminiAvg =
    typeof raw.geminiAvg === 'number'
      ? Math.max(0, Math.min(100, Math.round(raw.geminiAvg)))
      : legacyVerdict
        ? computeAvgScore(legacyVerdict.scorecard, 'gemini')
        : 0;

  return {
    id,
    ownerUid: String(raw.ownerUid || ''),
    topic: clampText(raw.topic, 240) || 'Untitled round',
    userStance: clampText(raw.userStance, 120) || 'For',
    geminiStance: clampText(raw.geminiStance, 120) || 'Against',
    winner,
    headline: clampText(raw.headline ?? legacyVerdict?.headline ?? '', 240),
    userAvg,
    geminiAvg,
    voiceName: ALLOWED_VOICES.has(String(raw.voiceName || '')) ? String(raw.voiceName) : DEFAULT_VOICE,
    judgeModel: resolveJudgeModel(raw.judgeModel),
    durationSec: Math.max(0, Math.min(300, Math.round(Number(raw.durationSec) || 0))),
    hasTranscript:
      typeof raw.hasTranscript === 'boolean'
        ? raw.hasTranscript
        : Array.isArray(raw.transcript) && raw.transcript.length > 0,
    createdAtMs: Math.max(0, Number(raw.createdAtMs) || 0),
    ...(legacyVerdict ? { verdict: legacyVerdict } : {}),
    ...(Array.isArray(raw.transcript) ? { transcript: raw.transcript as TranscriptLine[] } : {}),
  };
}

/**
 * Atomically saves a lightweight summary doc, a full detail doc, and updates
 * aggregate user stats in a single Firestore writeBatch.
 */
export async function saveDebateToHistory(params: {
  uid: string;
  debateId?: string;
  topic: string;
  userStance: string;
  geminiStance: string;
  voiceName: string;
  judgeModel: string;
  durationSec: number;
  verdict: JudgeVerdict;
  transcript?: TranscriptLine[];
  includeTranscript: boolean;
}): Promise<{ summary: DebateSummary; full: SavedDebate }> {
  const now = Date.now();
  const safeVoice = ALLOWED_VOICES.has(params.voiceName) ? params.voiceName : DEFAULT_VOICE;
  const safeModel = resolveJudgeModel(params.judgeModel);
  const safeWinner: Winner =
    params.verdict.winner === 'USER' ||
    params.verdict.winner === 'GEMINI' ||
    params.verdict.winner === 'DRAW'
      ? params.verdict.winner
      : 'DRAW';

  const safeVerdict: JudgeVerdict = {
    winner: safeWinner,
    headline: clampText(params.verdict.headline, 240),
    ruling: clampText(params.verdict.ruling, 1500),
    scorecard: (params.verdict.scorecard || []).slice(0, 8).map((row) => ({
      dimension: clampText(row.dimension, 60),
      userScore: Math.max(0, Math.min(100, Math.round(Number(row.userScore) || 0))),
      geminiScore: Math.max(0, Math.min(100, Math.round(Number(row.geminiScore) || 0))),
      note: clampText(row.note, 260),
    })),
    cracks: (params.verdict.cracks || []).slice(0, 8).map((c) => ({
      timestampSec: Math.max(0, Math.min(300, Number(c.timestampSec) || 0)),
      moment: clampText(c.moment, 300),
      counter: clampText(c.counter, 300),
    })),
    spiciestExchange: {
      startSec: Math.max(0, Math.min(300, Number(params.verdict.spiciestExchange?.startSec) || 0)),
      endSec: Math.max(0, Math.min(300, Number(params.verdict.spiciestExchange?.endSec) || 0)),
      userQuote: clampText(params.verdict.spiciestExchange?.userQuote, 400),
      geminiQuote: clampText(params.verdict.spiciestExchange?.geminiQuote, 400),
      caption: clampText(params.verdict.spiciestExchange?.caption, 200),
    },
    talkingPoints: (params.verdict.talkingPoints || [])
      .slice(0, 8)
      .map((pt) => clampText(pt, 300))
      .filter(Boolean),
  };

  const cleanTranscript: TranscriptLine[] | undefined =
    params.includeTranscript && Array.isArray(params.transcript) && params.transcript.length > 0
      ? params.transcript.slice(0, 200).map((line) => ({
          speaker: line.speaker === 'GEMINI' ? 'GEMINI' : 'YOU',
          text: clampText(line.text, 500),
          timestampSec: Math.max(0, Math.min(300, Number(line.timestampSec) || 0)),
        }))
      : undefined;

  const summaryRef = params.debateId
    ? doc(db, 'users', params.uid, 'debates', params.debateId)
    : doc(collection(db, 'users', params.uid, 'debates'));
  const detailRef = doc(db, 'users', params.uid, 'debateDetails', summaryRef.id);
  const statsRef = doc(db, 'users', params.uid, 'meta', 'stats');

  const topic = clampText(params.topic, 240) || 'Untitled round';
  const userStance = clampText(params.userStance, 120) || 'For';
  const geminiStance = clampText(params.geminiStance, 120) || 'Against';
  const durationSec = Math.max(0, Math.min(300, Math.round(Number(params.durationSec) || 0)));

  const summaryData = {
    ownerUid: params.uid,
    topic,
    userStance,
    geminiStance,
    winner: safeWinner,
    headline: safeVerdict.headline,
    userAvg: computeAvgScore(safeVerdict.scorecard, 'user'),
    geminiAvg: computeAvgScore(safeVerdict.scorecard, 'gemini'),
    voiceName: safeVoice,
    judgeModel: safeModel,
    durationSec,
    hasTranscript: Boolean(cleanTranscript && cleanTranscript.length > 0),
    createdAtMs: now,
  };

  const detailData: DebateDetail = {
    ownerUid: params.uid,
    verdict: safeVerdict,
    createdAtMs: now,
    ...(cleanTranscript ? { transcript: cleanTranscript } : {}),
  };

  const bucket = winnerStatsField(safeWinner);
  const batch = writeBatch(db);
  batch.set(summaryRef, summaryData);
  batch.set(detailRef, detailData);
  batch.set(
    statsRef,
    {
      totalDebates: increment(1),
      [bucket]: increment(1),
      updatedAtMs: now,
    },
    { merge: true },
  );
  await batch.commit();

  const summary: DebateSummary = { id: summaryRef.id, ...summaryData };
  const full: SavedDebate = {
    id: summaryRef.id,
    ownerUid: params.uid,
    topic,
    userStance,
    geminiStance,
    voiceName: safeVoice,
    judgeModel: safeModel,
    durationSec,
    verdict: safeVerdict,
    createdAtMs: now,
    ...(cleanTranscript ? { transcript: cleanTranscript } : {}),
  };

  return { summary, full };
}

/**
 * Fetches one page of lightweight debate summaries using cursor pagination
 * and an N+1 limit probe so `hasMore` never requires an extra count query.
 */
export async function listDebateHistoryPage(
  uid: string,
  options: {
    pageSize?: number;
    cursor?: QueryDocumentSnapshot<DocumentData> | null;
    winnerFilter?: DebateWinnerFilter;
  } = {},
): Promise<DebateHistoryPage> {
  const pageSize = Math.max(1, Math.min(25, options.pageSize ?? HISTORY_PAGE_SIZE));
  const constraints: QueryConstraint[] = [];

  if (options.winnerFilter && options.winnerFilter !== 'ALL') {
    constraints.push(where('winner', '==', options.winnerFilter));
  }
  constraints.push(orderBy('createdAtMs', 'desc'));
  if (options.cursor) {
    constraints.push(startAfter(options.cursor));
  }
  constraints.push(limit(pageSize + 1));

  const q = query(collection(db, 'users', uid, 'debates'), ...constraints);
  const snap = await getDocs(q);
  const hasMore = snap.docs.length > pageSize;
  const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;

  return {
    items: pageDocs.map((d) => normalizeDebateSummary(d.id, d.data())),
    nextCursor: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
    hasMore,
  };
}

/** Loads the full verdict/transcript for a single saved round (supports legacy inline docs). */
export async function loadDebateDetail(
  uid: string,
  summary: DebateSummary,
): Promise<SavedDebate> {
  if (summary.verdict) {
    return {
      id: summary.id,
      ownerUid: summary.ownerUid || uid,
      topic: summary.topic,
      userStance: summary.userStance,
      geminiStance: summary.geminiStance,
      voiceName: summary.voiceName,
      judgeModel: summary.judgeModel,
      durationSec: summary.durationSec,
      verdict: summary.verdict,
      createdAtMs: summary.createdAtMs,
      ...(summary.transcript ? { transcript: summary.transcript } : {}),
    };
  }

  const detailRef = doc(db, 'users', uid, 'debateDetails', summary.id);
  const snap = await getDoc(detailRef);
  if (!snap.exists()) {
    throw new Error('This debate report could not be found.');
  }
  const detail = snap.data() as DebateDetail;
  return {
    id: summary.id,
    ownerUid: summary.ownerUid || uid,
    topic: summary.topic,
    userStance: summary.userStance,
    geminiStance: summary.geminiStance,
    voiceName: summary.voiceName,
    judgeModel: summary.judgeModel,
    durationSec: summary.durationSec,
    verdict: detail.verdict,
    createdAtMs: summary.createdAtMs,
    ...(detail.transcript ? { transcript: detail.transcript } : {}),
  };
}

/**
 * Atomically deletes both the summary and detail docs and decrements `meta/stats`
 * when counters are known to be positive.
 */
export async function deleteDebateFromHistory(
  uid: string,
  summary: DebateSummary,
  currentStats: UserDebateStats,
): Promise<void> {
  const summaryRef = doc(db, 'users', uid, 'debates', summary.id);
  const detailRef = doc(db, 'users', uid, 'debateDetails', summary.id);
  const batch = writeBatch(db);
  batch.delete(summaryRef);
  batch.delete(detailRef);

  const bucket = winnerStatsField(summary.winner);
  if (currentStats.totalDebates > 0 && currentStats[bucket] > 0) {
    const statsRef = doc(db, 'users', uid, 'meta', 'stats');
    batch.update(statsRef, {
      totalDebates: increment(-1),
      [bucket]: increment(-1),
      updatedAtMs: Date.now(),
    });
  }

  await batch.commit();
}
