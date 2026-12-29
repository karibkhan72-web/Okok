/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { ApiKeyModal } from './components/ApiKeyModal';
import { HistoryModal } from './components/HistoryModal';
import {
  HistoryIcon,
  HotSeatIcon,
  KeyIcon,
  SignOutIcon,
  SlidersIcon,
  UserIcon,
} from './components/Icons';
import { LiveDock, LiveStage } from './components/LiveStage';
import { PostStage } from './components/PostStage';
import { SettingsModal } from './components/SettingsModal';
import { SetupStage } from './components/SetupStage';
import {
  DEFAULT_TOPIC_ID,
  ROUND_DURATION_SECONDS,
  TOPIC_PRESETS,
} from './data/presets';
import {
  createQaCaptionState,
  QA_MOMENTUM,
  QA_ROUND_CONFIG,
  QA_VERDICT,
  readQaMode,
} from './data/qaFixtures';
import { canOpenKeyPicker, isApiKeyError, useAiStudioKey } from './lib/aistudioKey';
import { LiveAudioEngine } from './lib/audio';
import {
  createBrowserLiveTransport,
  type LiveTransportHandle,
} from './lib/browserGemini';
import {
  createCaptionState,
  pushCaptionChunk,
  toJudgeTranscript,
  type CaptionEngineState,
} from './lib/captions';
import type { DocumentData, QueryDocumentSnapshot } from 'firebase/firestore';
import {
  DEFAULT_PREFERENCES,
  deleteDebateFromHistory,
  EMPTY_STATS,
  HISTORY_PAGE_SIZE,
  listDebateHistoryPage,
  loadDebateDetail,
  loadUserPreferences,
  loadUserStats,
  sanitizePreferences,
  saveDebateToHistory,
  saveUserPreferences,
  signInWithGoogle,
  signOutUser,
  subscribeToAuth,
} from './lib/firebase';
import { getJudgeModelLabel, resolveJudgeModel } from './lib/prompts';
import { createSyntheticPreviewWav } from './lib/wav';
import type {
  DebateSummary,
  DebateWinnerFilter,
  HighlightAudioClip,
  JudgeVerdict,
  MomentumState,
  RoundConfig,
  SavedDebate,
  Stage,
  TranscriptLine,
  UserDebateStats,
  UserPreferences,
} from './types';

const PREFS_STORAGE_KEY = 'hot_seat_preferences_v1';

function readStoredPreferences(): UserPreferences {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    return sanitizePreferences(JSON.parse(raw) as Partial<UserPreferences>);
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function writeStoredPreferences(prefs: UserPreferences): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

const INITIAL_MOMENTUM: MomentumState = {
  userShare: 50,
  leader: 'EVEN',
  reason: 'Listening for the opening exchange',
};

export function App() {
  const qaMode = useMemo(() => readQaMode(), []);

  // Scroll state for header bottom 1px rule (none at rest).
  const [scrolled, setScrolled] = useState(false);

  // Setup state
  const [selectedTopicId, setSelectedTopicId] = useState<string>(DEFAULT_TOPIC_ID);
  const [customTopic, setCustomTopic] = useState<string>('');
  const [userSide, setUserSide] = useState<'A' | 'B'>('A');

  // System state
  const [micBlocked, setMicBlocked] = useState<boolean>(() => qaMode === 'mic-blocked');
  const [setupError, setSetupError] = useState<string | null>(null);
  const [setupKeyError, setSetupKeyError] = useState<boolean>(false);
  const [keyModalOpen, setKeyModalOpen] = useState<boolean>(() => qaMode === 'missing-key-modal');

  // Stage & active round state
  const [stage, setStage] = useState<Stage>(() => {
    if (qaMode === 'live' || qaMode === 'live-urgent') return 'live';
    if (qaMode === 'post' || qaMode === 'loading') return 'post';
    return 'setup';
  });
  const [activeConfig, setActiveConfig] = useState<RoundConfig>(() => QA_ROUND_CONFIG);
  const [remainingSec, setRemainingSec] = useState<number>(() => {
    if (qaMode === 'live') return 64; // 1:04
    if (qaMode === 'live-urgent') return 18; // 0:18
    return ROUND_DURATION_SECONDS;
  });
  const [captions, setCaptions] = useState<CaptionEngineState>(() =>
    qaMode === 'live' || qaMode === 'live-urgent'
      ? createQaCaptionState()
      : createCaptionState(),
  );
  const [momentum, setMomentum] = useState<MomentumState>(() =>
    qaMode === 'live' || qaMode === 'live-urgent' ? QA_MOMENTUM : INITIAL_MOMENTUM,
  );
  const [momentumPending, setMomentumPending] = useState<boolean>(false);
  const [momentumTick, setMomentumTick] = useState<number>(0);
  const [muted, setMuted] = useState(false);
  const [connectionLost, setConnectionLost] = useState(false);
  const [liveKeyError, setLiveKeyError] = useState(false);
  const [bargeInTick, setBargeInTick] = useState(0);

  // Post-session state
  const [judgeLoading, setJudgeLoading] = useState<boolean>(() => qaMode === 'loading');
  const [judgeError, setJudgeError] = useState<string | null>(null);
  const [judgeKeyError, setJudgeKeyError] = useState<boolean>(false);
  const [verdict, setVerdict] = useState<JudgeVerdict | null>(() =>
    qaMode === 'post' ? QA_VERDICT : null,
  );
  const [highlightClip, setHighlightClip] = useState<HighlightAudioClip | null>(null);
  const [lastDurationSec, setLastDurationSec] = useState<number>(ROUND_DURATION_SECONDS);
  const [lastTranscript, setLastTranscript] = useState<TranscriptLine[]>([]);
  const [viewingSavedDebate, setViewingSavedDebate] = useState<SavedDebate | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  // Auth, synced preferences & debate history state
  const [user, setUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [preferences, setPreferences] = useState<UserPreferences>(() => readStoredPreferences());
  const [prefsSaving, setPrefsSaving] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<DebateSummary[]>([]);
  const [historyLoadedFilter, setHistoryLoadedFilter] = useState<DebateWinnerFilter | null>(null);
  const [winnerFilter, setWinnerFilter] = useState<DebateWinnerFilter>('ALL');
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [openingDebateId, setOpeningDebateId] = useState<string | null>(null);
  const [stats, setStats] = useState<UserDebateStats>(EMPTY_STATS);

  const userRef = useRef<User | null>(user);
  userRef.current = user;
  const preferencesRef = useRef<UserPreferences>(preferences);
  preferencesRef.current = preferences;
  const statsRef = useRef<UserDebateStats>(stats);
  statsRef.current = stats;
  const winnerFilterRef = useRef<DebateWinnerFilter>(winnerFilter);
  winnerFilterRef.current = winnerFilter;
  const historyCursorRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);
  const detailCacheRef = useRef<Map<string, SavedDebate>>(new Map());
  const roundSavedIdRef = useRef<string | null>(null);

  // AI Studio native key picker & health hook
  const handleKeyUnlocked = useCallback(() => {
    setSetupError(null);
    setSetupKeyError(false);
  }, []);

  const { isAiStudioHost, hasKey, checkingKey, openKeyPicker, markKeyMissing } = useAiStudioKey({
    qaMode,
    onUnlocked: handleKeyUnlocked,
  });

  // Refs for live audio, transport, timers, and latest state
  const audioRef = useRef<LiveAudioEngine | null>(null);
  const transportRef = useRef<LiveTransportHandle | null>(null);
  const mountedRef = useRef<boolean>(true);
  const roundStartMsRef = useRef<number>(0);
  const captionsRef = useRef<CaptionEngineState>(captions);
  captionsRef.current = captions;
  const activeConfigRef = useRef<RoundConfig>(activeConfig);
  activeConfigRef.current = activeConfig;
  const remainingSecRef = useRef<number>(remainingSec);
  remainingSecRef.current = remainingSec;
  const startingRef = useRef<boolean>(false);
  const endingRoundRef = useRef<boolean>(false);
  const cue30SentRef = useRef<boolean>(false);
  const cue15SentRef = useRef<boolean>(false);
  const endSfxTimerRef = useRef<number | null>(null);
  const clipUrlRef = useRef<string | null>(null);
  const momentumInFlightRef = useRef<boolean>(false);
  const lastScoredWordsRef = useRef<number>(0);

  // Initialize synthetic preview clip for ?qa=post
  useEffect(() => {
    if (qaMode !== 'post') return;
    const wavBytes = createSyntheticPreviewWav(9);
    const url = URL.createObjectURL(
      new Blob([wavBytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }),
    );
    clipUrlRef.current = url;
    setHighlightClip({
      url,
      bytes: wavBytes,
      durationSec: 9,
      clipStartSec: 40,
      clipEndSec: 49,
      rmsStepSec: 0.02,
      userRms: [],
      geminiRms: [],
      transcriptHints: [],
    });
    return () => {
      URL.revokeObjectURL(url);
      if (clipUrlRef.current === url) clipUrlRef.current = null;
    };
  }, [qaMode]);

  // Header scroll divider listener
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const fetchHistoryPage = useCallback(
    async (
      uid: string,
      options: { filter: DebateWinnerFilter; append?: boolean },
    ) => {
      const isAppend = Boolean(options.append);
      if (isAppend) {
        setHistoryLoadingMore(true);
      } else {
        setHistoryLoading(true);
      }
      setHistoryError(null);
      try {
        const page = await listDebateHistoryPage(uid, {
          pageSize: HISTORY_PAGE_SIZE,
          cursor: isAppend ? historyCursorRef.current : null,
          winnerFilter: options.filter,
        });
        if (!mountedRef.current || userRef.current?.uid !== uid) return;
        historyCursorRef.current = page.nextCursor;
        setHistoryHasMore(page.hasMore);
        setHistoryLoadedFilter(options.filter);
        setHistoryItems((prev) => {
          if (!isAppend) return page.items;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
        });
      } catch {
        if (mountedRef.current) {
          setHistoryError('Could not load saved debates. Check your connection and try again.');
        }
      } finally {
        if (mountedRef.current) {
          setHistoryLoading(false);
          setHistoryLoadingMore(false);
        }
      }
    },
    [],
  );

  // Subscribe to Firebase Auth and load only lightweight preferences + stats on sign-in.
  // Debate history pages are fetched lazily when the History modal opens.
  useEffect(() => {
    if (qaMode) return;
    return subscribeToAuth((nextUser) => {
      if (!mountedRef.current) return;
      setUser(nextUser);
      setAuthNotice(null);
      historyCursorRef.current = null;
      detailCacheRef.current.clear();
      setHistoryItems([]);
      setHistoryLoadedFilter(null);
      setHistoryHasMore(false);
      setHistoryError(null);
      if (!nextUser) {
        setStats(EMPTY_STATS);
        return;
      }
      void loadUserPreferences(nextUser.uid)
        .then((remote) => {
          if (!mountedRef.current || userRef.current?.uid !== nextUser.uid) return;
          if (remote) {
            setPreferences(remote);
            writeStoredPreferences(remote);
          }
        })
        .catch(() => {
          // Keep current local preferences if remote fetch fails.
        });
      void loadUserStats(nextUser.uid)
        .then((remoteStats) => {
          if (!mountedRef.current || userRef.current?.uid !== nextUser.uid) return;
          setStats(remoteStats);
        })
        .catch(() => {
          // Leave default zero stats on transient error.
        });
    });
  }, [qaMode]);

  const handleChangePreferences = useCallback(async (next: UserPreferences) => {
    const clean = sanitizePreferences(next);
    setPreferences(clean);
    writeStoredPreferences(clean);
    const currentUser = userRef.current;
    if (!currentUser) return;
    setPrefsSaving(true);
    try {
      await saveUserPreferences(currentUser.uid, clean);
    } catch {
      // Local preference remains applied even if remote sync temporarily fails.
    } finally {
      if (mountedRef.current) setPrefsSaving(false);
    }
  }, []);

  const handleSignIn = useCallback(async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const code = String((err as { code?: string })?.code || '');
      if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        setAuthNotice('Google sign-in could not complete. Allow popups and try again.');
      }
    } finally {
      if (mountedRef.current) setAuthBusy(false);
    }
  }, [authBusy]);

  const handleSignOut = useCallback(async () => {
    try {
      await signOutUser();
      setViewingSavedDebate(null);
      roundSavedIdRef.current = null;
      setSaveState('idle');
    } catch {
      setAuthNotice('Could not sign out right now.');
    }
  }, []);

  const persistRound = useCallback(
    async (params: {
      config: RoundConfig;
      verdict: JudgeVerdict;
      durationSec: number;
      transcript: TranscriptLine[];
    }) => {
      const currentUser = userRef.current;
      if (!currentUser || roundSavedIdRef.current) return;
      setSaveState('saving');
      try {
        const { summary, full } = await saveDebateToHistory({
          uid: currentUser.uid,
          topic: params.config.topic,
          userStance: params.config.userStance,
          geminiStance: params.config.geminiStance,
          voiceName: params.config.voiceName,
          judgeModel: resolveJudgeModel(params.config.judgeModel),
          durationSec: params.durationSec,
          verdict: params.verdict,
          transcript: params.transcript,
          includeTranscript: preferencesRef.current.saveTranscript,
        });
        if (!mountedRef.current) return;
        roundSavedIdRef.current = summary.id;
        detailCacheRef.current.set(summary.id, full);
        setSaveState('saved');
        setStats((prev) => ({
          totalDebates: prev.totalDebates + 1,
          wins: prev.wins + (summary.winner === 'USER' ? 1 : 0),
          losses: prev.losses + (summary.winner === 'GEMINI' ? 1 : 0),
          draws: prev.draws + (summary.winner === 'DRAW' ? 1 : 0),
        }));
        const activeFilter = winnerFilterRef.current;
        if (activeFilter === 'ALL' || activeFilter === summary.winner) {
          setHistoryItems((prev) => [summary, ...prev.filter((i) => i.id !== summary.id)]);
        }
      } catch {
        if (mountedRef.current) setSaveState('error');
      }
    },
    [],
  );

  const handleManualSave = useCallback(() => {
    if (!verdict || viewingSavedDebate) return;
    if (!userRef.current) {
      void handleSignIn();
      return;
    }
    void persistRound({
      config: activeConfigRef.current,
      verdict,
      durationSec: lastDurationSec,
      transcript: lastTranscript,
    });
  }, [handleSignIn, lastDurationSec, lastTranscript, persistRound, verdict, viewingSavedDebate]);

  const handleOpenHistory = useCallback(() => {
    setHistoryModalOpen(true);
    const currentUser = userRef.current;
    if (!currentUser) return;
    // Reuse cached page in memory instead of re-reading Firestore on every modal open.
    if (historyLoadedFilter !== winnerFilterRef.current) {
      historyCursorRef.current = null;
      void fetchHistoryPage(currentUser.uid, { filter: winnerFilterRef.current, append: false });
    }
  }, [fetchHistoryPage, historyLoadedFilter]);

  const handleChangeWinnerFilter = useCallback(
    (next: DebateWinnerFilter) => {
      if (next === winnerFilterRef.current) return;
      setWinnerFilter(next);
      historyCursorRef.current = null;
      setHistoryHasMore(false);
      const currentUser = userRef.current;
      if (currentUser) {
        void fetchHistoryPage(currentUser.uid, { filter: next, append: false });
      }
    },
    [fetchHistoryPage],
  );

  const handleLoadMoreHistory = useCallback(() => {
    const currentUser = userRef.current;
    if (!currentUser || !historyHasMore || historyLoadingMore) return;
    void fetchHistoryPage(currentUser.uid, {
      filter: winnerFilterRef.current,
      append: true,
    });
  }, [fetchHistoryPage, historyHasMore, historyLoadingMore]);

  const handleDeleteSavedDebate = useCallback(async (summary: DebateSummary) => {
    const currentUser = userRef.current;
    if (!currentUser) return;
    try {
      await deleteDebateFromHistory(currentUser.uid, summary, statsRef.current);
      if (!mountedRef.current) return;
      detailCacheRef.current.delete(summary.id);
      setHistoryItems((prev) => prev.filter((item) => item.id !== summary.id));
      setViewingSavedDebate((prev) => (prev?.id === summary.id ? null : prev));
      setStats((prev) => {
        if (prev.totalDebates <= 0) return prev;
        return {
          totalDebates: Math.max(0, prev.totalDebates - 1),
          wins: summary.winner === 'USER' ? Math.max(0, prev.wins - 1) : prev.wins,
          losses: summary.winner === 'GEMINI' ? Math.max(0, prev.losses - 1) : prev.losses,
          draws: summary.winner === 'DRAW' ? Math.max(0, prev.draws - 1) : prev.draws,
        };
      });
    } catch {
      if (mountedRef.current) {
        setHistoryError('Could not delete that debate. Please try again.');
      }
    }
  }, []);

  const teardownLiveTransport = useCallback((stopAudio = true) => {
    const active = transportRef.current;
    transportRef.current = null;
    if (active) {
      active.close();
    }
    if (stopAudio) {
      audioRef.current?.stop();
    }
    if (endSfxTimerRef.current !== null) {
      window.clearTimeout(endSfxTimerRef.current);
      endSfxTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardownLiveTransport(true);
      if (clipUrlRef.current) {
        URL.revokeObjectURL(clipUrlRef.current);
        clipUrlRef.current = null;
      }
    };
  }, [teardownLiveTransport]);

  const replaceHighlightClip = useCallback((next: HighlightAudioClip | null) => {
    if (clipUrlRef.current) {
      URL.revokeObjectURL(clipUrlRef.current);
      clipUrlRef.current = null;
    }
    if (next) {
      clipUrlRef.current = next.url;
    }
    setHighlightClip(next);
  }, []);

  const handleSelectSavedDebate = useCallback(
    async (summary: DebateSummary) => {
      const currentUser = userRef.current;
      if (!currentUser) return;
      setHistoryError(null);
      let full = detailCacheRef.current.get(summary.id) ?? null;
      if (!full) {
        setOpeningDebateId(summary.id);
        try {
          full = await loadDebateDetail(currentUser.uid, summary);
          detailCacheRef.current.set(summary.id, full);
        } catch {
          if (mountedRef.current) {
            setHistoryError('Could not open that debate report. Please try again.');
          }
          return;
        } finally {
          if (mountedRef.current) setOpeningDebateId(null);
        }
      }
      if (!mountedRef.current) return;
      teardownLiveTransport(true);
      replaceHighlightClip(null);
      setJudgeLoading(false);
      setJudgeError(null);
      setJudgeKeyError(false);
      setViewingSavedDebate(full);
      setSaveState('saved');
      setActiveConfig({
        topic: full.topic,
        userStance: full.userStance,
        geminiStance: full.geminiStance,
        voiceName: full.voiceName,
        judgeModel: full.judgeModel,
      });
      setVerdict(full.verdict);
      setLastDurationSec(full.durationSec);
      setLastTranscript(full.transcript || []);
      setHistoryModalOpen(false);
      setStage('post');
    },
    [replaceHighlightClip, teardownLiveTransport],
  );

  const attachHighlightClip = useCallback(
    (nextVerdict: JudgeVerdict) => {
      const engine = audioRef.current;
      if (!engine || engine.recordedDurationSec <= 0.5) return;
      const nonEmptyRows = captionsRef.current.rows.filter((row) => row.text.trim().length > 0);
      if (nonEmptyRows.length === 0) return;
      const roundStartMs = roundStartMsRef.current;
      const timedRows = nonEmptyRows.map((row) => {
        const absStart = row.timestampSec;
        const wordCount = row.text.trim().split(/\s+/).length;
        const estDur = Math.max(0.8, wordCount / 2.8);
        const rawEnd =
          roundStartMs > 0
            ? (row.updatedAtMs - roundStartMs) / 1000
            : absStart + estDur;
        const absEnd =
          row.updatedAtMs === row.startedAtMs
            ? Math.max(absStart + estDur, rawEnd)
            : Math.max(absStart + 0.6, rawEnd);
        return {
          speaker: (row.speaker === 'GEMINI' ? 'GEMINI' : 'ME') as 'ME' | 'GEMINI',
          text: row.text.trim(),
          absStart,
          absEnd,
        };
      });

      // Because toJudgeTranscript only sends each row's start time, extend endSec to finish
      // the reply row that begins near spiciestExchange.endSec (capped at 16s total clip).
      const reqStart = Math.max(0, nextVerdict.spiciestExchange.startSec);
      let reqEnd = Math.min(reqStart + 16, nextVerdict.spiciestExchange.endSec);
      for (const r of timedRows) {
        if (r.absStart >= reqEnd - 0.6 && r.absStart <= reqEnd + 1.2 && r.absEnd > reqEnd) {
          reqEnd = Math.max(reqEnd, Math.min(reqStart + 16, r.absEnd + 0.35));
        }
      }
      if (reqEnd - reqStart < 3.0) {
        reqEnd = Math.min(engine.recordedDurationSec, reqStart + 8.0);
      }

      const sliced = engine.sliceHighlightWav(reqStart, reqEnd, 0.55);
      if (sliced.durationSec > 0.2) {
        const url = URL.createObjectURL(
          new Blob([sliced.wavBytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }),
        );
        // Strictly intersect rows with [clipStartSec, clipEndSec] and proportionally slice
        // partial edge rows so pre/post-clip turns NEVER get crammed into 0.0–0.2s or end stubs.
        const transcriptHints = timedRows
          .map((r) => {
            const overlapStart = Math.max(sliced.clipStartSec, r.absStart);
            const overlapEnd = Math.min(sliced.clipEndSec, r.absEnd);
            const overlapDur = overlapEnd - overlapStart;
            if (overlapDur < 0.55) return null;

            const words = r.text.split(/\s+/).filter(Boolean);
            const fullDur = Math.max(0.5, r.absEnd - r.absStart);
            const startFrac = Math.max(0, (overlapStart - r.absStart) / fullDur);
            const endFrac = Math.min(1, (overlapEnd - r.absStart) / fullDur);
            const i0 = Math.min(words.length - 1, Math.floor(startFrac * words.length));
            const i1 = Math.max(i0 + 1, Math.ceil(endFrac * words.length));
            let kept = words.slice(i0, i1);

            // Hard cap at ~4.8 words/sec so edge rows can never race past faster than speech.
            const maxWords = Math.max(1, Math.round(overlapDur * 4.8));
            if (kept.length > maxWords) {
              if (r.absStart < sliced.clipStartSec && r.absEnd <= sliced.clipEndSec) {
                kept = kept.slice(-maxWords);
              } else {
                kept = kept.slice(0, maxWords);
              }
            }

            return {
              speaker: r.speaker,
              text: kept.join(' '),
              startSec: Math.max(0, overlapStart - sliced.clipStartSec),
              endSec: Math.min(sliced.durationSec, overlapEnd - sliced.clipStartSec),
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null && item.text.length > 0);

        replaceHighlightClip({
          url,
          bytes: sliced.wavBytes,
          durationSec: sliced.durationSec,
          clipStartSec: sliced.clipStartSec,
          clipEndSec: sliced.clipEndSec,
          rmsStepSec: sliced.rmsStepSec,
          userRms: sliced.userRms,
          geminiRms: sliced.geminiRms,
          transcriptHints,
        });
      }
    },
    [replaceHighlightClip],
  );

  const judgeReqIdRef = useRef(0);

  const requestJudgeVerdict = useCallback(
    async (config: RoundConfig, captionState: CaptionEngineState, durationSec: number) => {
      const reqId = ++judgeReqIdRef.current;
      setStage('post');
      setJudgeLoading(true);
      setJudgeError(null);
      setJudgeKeyError(false);
      setVerdict(null);
      setViewingSavedDebate(null);
      roundSavedIdRef.current = null;
      setSaveState('idle');
      replaceHighlightClip(null);

      const transcript = toJudgeTranscript(captionState);
      setLastDurationSec(durationSec);
      setLastTranscript(transcript);

      try {
        const response = await fetch('/api/judge', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            topic: config.topic,
            userStance: config.userStance,
            geminiStance: config.geminiStance,
            durationSec,
            judgeModel: config.judgeModel,
            transcript,
          }),
        });
        if (!mountedRef.current || reqId !== judgeReqIdRef.current) return;

        const contentType = response.headers.get('content-type') || '';
        const payload = contentType.includes('application/json')
          ? await response.json().catch(() => null)
          : null;
        if (!mountedRef.current || reqId !== judgeReqIdRef.current) return;
        if (!response.ok || !payload?.verdict) {
          const message = payload?.error || 'Could not score this round. Try again.';
          const keyIssue = canOpenKeyPicker() && isApiKeyError(message, response.status);
          setJudgeKeyError(keyIssue);
          setJudgeError(message);
          setJudgeLoading(false);
          return;
        }

        const nextVerdict = payload.verdict as JudgeVerdict;
        setVerdict(nextVerdict);
        setJudgeLoading(false);
        attachHighlightClip(nextVerdict);
        if (userRef.current && preferencesRef.current.autoSaveHistory) {
          void persistRound({
            config,
            verdict: nextVerdict,
            durationSec,
            transcript,
          });
        }
      } catch {
        if (!mountedRef.current || reqId !== judgeReqIdRef.current) return;
        setJudgeError('Could not reach the judge. Check your connection and try again.');
        setJudgeLoading(false);
      }
    },
    [attachHighlightClip, persistRound, replaceHighlightClip],
  );

  const endAndJudge = useCallback(() => {
    if (endingRoundRef.current) return;
    endingRoundRef.current = true;
    const elapsedSec = roundStartMsRef.current
      ? Math.max(
          1,
          Math.min(
            ROUND_DURATION_SECONDS,
            Math.round((Date.now() - roundStartMsRef.current) / 1000),
          ),
        )
      : ROUND_DURATION_SECONDS - remainingSecRef.current;

    audioRef.current?.playRoundEndSfx();
    teardownLiveTransport(true);
    setConnectionLost(false);
    setLiveKeyError(false);
    void requestJudgeVerdict(activeConfigRef.current, captionsRef.current, elapsedSec);
  }, [requestJudgeVerdict, teardownLiveTransport]);

  const openLiveTransport = useCallback(
    (config: RoundConfig, isReconnect: boolean) => {
      teardownLiveTransport(false);
      setLiveKeyError(false);

      const handleReady = () => {
        setConnectionLost(false);
        setLiveKeyError(false);
        if (!isReconnect) {
          audioRef.current?.playStartBell();
        }
        if (isReconnect && captionsRef.current.rows.length > 0) {
          const recent = captionsRef.current.rows
            .slice(-4)
            .map((r) => `${r.speaker === 'YOU' ? 'You' : 'Gemini'}: ${r.text}`)
            .join(' | ');
          transportRef.current?.sendContext(
            `Reconnected mid-round with ${remainingSecRef.current}s remaining. Recent exchange: ${recent.slice(0, 300)}`,
          );
        }
      };

      const handleAudio = (base64Pcm: string) => {
        audioRef.current?.enqueueOutputPcm(base64Pcm);
      };

      const handleInterrupted = () => {
        audioRef.current?.interruptPlayback();
        setBargeInTick((t) => t + 1);
      };

      const handleTranscript = (speaker: 'YOU' | 'GEMINI', text: string) => {
        setCaptions((prev) =>
          pushCaptionChunk(prev, {
            speaker,
            text,
            nowMs: Date.now(),
            roundStartMs: roundStartMsRef.current,
          }),
        );
      };

      const handle = createBrowserLiveTransport(config, isReconnect, {
        micTrack: audioRef.current?.getMicTrack() ?? null,
        onRemoteStream: (stream) => {
          audioRef.current?.attachRemoteStream(stream);
        },
        onReady: handleReady,
        onAudio: handleAudio,
        onTranscript: handleTranscript,
        onInterrupted: handleInterrupted,
        onError(err, message, code) {
          if (code === 'MISSING_KEY') {
            markKeyMissing();
            teardownLiveTransport(true);
            setStage('setup');
            setKeyModalOpen(true);
            return;
          }
          if (endingRoundRef.current || transportRef.current !== handle) return;
          const keyIssue =
            canOpenKeyPicker() &&
            (code === 'API_KEY_ERROR' || isApiKeyError(err) || isApiKeyError(message));
          if (keyIssue) {
            setLiveKeyError(true);
          }
          setConnectionLost(true);
        },
        onClose() {
          if (endingRoundRef.current || transportRef.current !== handle) return;
          setConnectionLost(true);
        },
      });
      transportRef.current = handle;
    },
    [markKeyMissing, teardownLiveTransport],
  );

  const buildCurrentConfig = useCallback((): RoundConfig => {
    const preset = TOPIC_PRESETS.find((t) => t.id === selectedTopicId);
    const topic = preset ? preset.title : customTopic.trim();
    const sideA = preset ? preset.sideA : 'For';
    const sideB = preset ? preset.sideB : 'Against';
    return {
      topic,
      userStance: userSide === 'A' ? sideA : sideB,
      geminiStance: userSide === 'A' ? sideB : sideA,
      voiceName: preferences.voiceName,
      judgeModel: preferences.judgeModel,
    };
  }, [customTopic, preferences.judgeModel, preferences.voiceName, selectedTopicId, userSide]);

  const startRoundWithConfig = useCallback(
    async (config: RoundConfig, options?: { flipUserSide?: boolean }) => {
      if (startingRef.current) return;
      startingRef.current = true;
      try {
        if (!hasKey) {
          setKeyModalOpen(true);
          return;
        }

        setSetupError(null);
        setSetupKeyError(false);
        setMicBlocked(false);

        if (!audioRef.current) {
          audioRef.current = new LiveAudioEngine();
        }

        // Acquire microphone BEFORE clearing the current post-stage verdict so a mic
        // failure on Rematch/Swap never destroys the verdict or hides the error.
        try {
          await audioRef.current.start();
        } catch (err) {
          if (!mountedRef.current) return;
          const name = (err as Error)?.name || '';
          if (
            name === 'NotAllowedError' ||
            name === 'PermissionDeniedError' ||
            name === 'NotFoundError'
          ) {
            setMicBlocked(true);
          } else {
            setSetupError('Microphone could not start. Check your audio device and try again.');
          }
          setStage('setup');
          return;
        }
        if (!mountedRef.current) {
          audioRef.current.stop();
          return;
        }

        judgeReqIdRef.current += 1;
        endingRoundRef.current = false;
        cue30SentRef.current = false;
        cue15SentRef.current = false;
        momentumInFlightRef.current = false;
        lastScoredWordsRef.current = 0;
        if (options?.flipUserSide) {
          setUserSide((s) => (s === 'A' ? 'B' : 'A'));
        }
        setMuted(false);
        setConnectionLost(false);
        setLiveKeyError(false);
        setVerdict(null);
        setViewingSavedDebate(null);
        roundSavedIdRef.current = null;
        setSaveState('idle');
        setJudgeError(null);
        setJudgeKeyError(false);
        setMomentum(INITIAL_MOMENTUM);
        setMomentumPending(false);
        setMomentumTick(0);
        replaceHighlightClip(null);

        roundStartMsRef.current = Date.now();
        setActiveConfig(config);
        setCaptions(createCaptionState());
        setRemainingSec(ROUND_DURATION_SECONDS);
        setStage('live');
        openLiveTransport(config, false);
      } finally {
        startingRef.current = false;
      }
    },
    [hasKey, isAiStudioHost, openKeyPicker, openLiveTransport, replaceHighlightClip],
  );

  // Live semantic momentum evaluation via Gemini 4 Hydrogen (substance, not speaking time).
  useEffect(() => {
    if (stage !== 'live' || qaMode === 'live' || qaMode === 'live-urgent') return;

    let cancelled = false;
    let inFlight = false;
    const abortController = new AbortController();

    const evaluateMomentum = async () => {
      if (cancelled || endingRoundRef.current || inFlight) return;
      const transcript = toJudgeTranscript(captionsRef.current);
      if (transcript.length < 2) return;
      const wordCount = transcript.reduce(
        (acc, row) => acc + row.text.trim().split(/\s+/).filter(Boolean).length,
        0,
      );
      if (wordCount < 14 || wordCount - lastScoredWordsRef.current < 8) return;

      inFlight = true;
      momentumInFlightRef.current = true;
      setMomentumPending(true);
      lastScoredWordsRef.current = wordCount;
      try {
        const cfg = activeConfigRef.current;
        const resp = await fetch('/api/momentum', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: abortController.signal,
          body: JSON.stringify({
            topic: cfg.topic,
            userStance: cfg.userStance,
            geminiStance: cfg.geminiStance,
            judgeModel: cfg.judgeModel,
            transcript,
          }),
        });
        const contentType = resp.headers.get('content-type') || '';
        const data = contentType.includes('application/json')
          ? await resp.json().catch(() => null)
          : null;
        if (!cancelled && !endingRoundRef.current && resp.ok && data?.momentum) {
          setMomentum(data.momentum as MomentumState);
          setMomentumTick((t) => t + 1);
        }
      } catch {
        // Ignore transient momentum errors; keep previous score cleanly.
      } finally {
        inFlight = false;
        if (!cancelled) {
          momentumInFlightRef.current = false;
          setMomentumPending(false);
        }
      }
    };

    const interval = window.setInterval(() => {
      void evaluateMomentum();
    }, 5500);

    return () => {
      cancelled = true;
      abortController.abort();
      window.clearInterval(interval);
    };
  }, [qaMode, stage]);

  // Countdown clock during Live stage (skipped in static QA snapshots).
  useEffect(() => {
    if (stage !== 'live' || qaMode === 'live' || qaMode === 'live-urgent') return;

    const interval = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - roundStartMsRef.current) / 1000);
      const next = Math.max(0, ROUND_DURATION_SECONDS - elapsed);
      setRemainingSec(next);

      if (next <= 30 && !cue30SentRef.current) {
        cue30SentRef.current = true;
        transportRef.current?.sendContext(
          'Clock update: 0:30 left in the round. Press harder on the user weakest claim.',
        );
      }
      if (next <= 15 && !cue15SentRef.current) {
        cue15SentRef.current = true;
        audioRef.current?.playWarningDing();
        transportRef.current?.sendContext(
          'Clock update: 0:15 left. Deliver your closing knockout point now.',
        );
      }

      if (next === 0 && !endingRoundRef.current) {
        endingRoundRef.current = true;
        window.clearInterval(interval);
        teardownLiveTransport(false);
        audioRef.current?.stop();
        audioRef.current?.playRoundEndSfx();
        endSfxTimerRef.current = window.setTimeout(() => {
          void requestJudgeVerdict(
            activeConfigRef.current,
            captionsRef.current,
            ROUND_DURATION_SECONDS,
          );
        }, 900);
      }
    }, 200);

    return () => window.clearInterval(interval);
  }, [qaMode, requestJudgeVerdict, stage, teardownLiveTransport]);

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      audioRef.current?.setMuted(next);
      if (next) {
        transportRef.current?.sendAudioStreamEnd();
      }
      return next;
    });
  }, []);

  const handleReconnect = useCallback(() => {
    openLiveTransport(activeConfigRef.current, true);
  }, [openLiveTransport]);

  const getLiveLevels = useCallback(() => {
    if (qaMode === 'live' || qaMode === 'live-urgent') {
      const t = performance.now() / 1000;
      return {
        you: 0.58 + 0.16 * Math.sin(t * 4.2) + 0.08 * Math.cos(t * 7.1),
        gemini: 0.24 + 0.12 * Math.sin(t * 3.1 + 1.4),
      };
    }
    return {
      you: audioRef.current?.getMicRms() ?? 0,
      gemini: audioRef.current?.getGeminiRms() ?? 0,
    };
  }, [qaMode]);

  const handleRematch = useCallback(() => {
    const prev = activeConfigRef.current;
    void startRoundWithConfig({
      ...prev,
      voiceName: preferences.voiceName,
      judgeModel: preferences.judgeModel,
    });
  }, [preferences.judgeModel, preferences.voiceName, startRoundWithConfig]);

  const handleSwapAndRematch = useCallback(() => {
    const prev = activeConfigRef.current;
    const swapped: RoundConfig = {
      ...prev,
      userStance: prev.geminiStance,
      geminiStance: prev.userStance,
      voiceName: preferences.voiceName,
      judgeModel: preferences.judgeModel,
    };
    void startRoundWithConfig(swapped, { flipUserSide: true });
  }, [preferences.judgeModel, preferences.voiceName, startRoundWithConfig]);

  const handleNewTopic = useCallback(() => {
    teardownLiveTransport(true);
    setViewingSavedDebate(null);
    setStage('setup');
  }, [teardownLiveTransport]);

  const handleRetryJudge = useCallback(() => {
    const elapsed = Math.max(1, ROUND_DURATION_SECONDS - remainingSecRef.current);
    void requestJudgeVerdict(activeConfigRef.current, captionsRef.current, elapsed);
  }, [requestJudgeVerdict]);

  const hasValidInput = selectedTopicId !== 'custom' || customTopic.trim().length > 0;

  const handleOpenNativePicker = useCallback(async (): Promise<boolean> => {
    if (!canOpenKeyPicker()) return false;
    setKeyModalOpen(false);
    await openKeyPicker(hasKey);
    return true;
  }, [hasKey, openKeyPicker]);

  let systemBanner: string | null = null;
  let bannerActionLabel: string | null = null;
  let onBannerAction: (() => void) | undefined;

  if (micBlocked) {
    systemBanner = 'Microphone is blocked. Allow it in your browser, then try again.';
  } else if (setupError) {
    systemBanner = setupError;
    if (setupKeyError) {
      bannerActionLabel = 'API key';
      onBannerAction = () => setKeyModalOpen(true);
    }
  } else if (authNotice) {
    systemBanner = authNotice;
  }

  const canStart = hasValidInput;
  const startDisabledReason = !hasValidInput
    ? 'Type your prompt or select a topic from the list.'
    : null;

  const isFinalFifteen = stage === 'live' && remainingSec <= 15 && remainingSec > 0;

  return (
    <div className={isFinalFifteen ? 'app-shell is-final-fifteen' : 'app-shell'}>
      {isFinalFifteen ? <div className="final-fifteen-vignette" aria-hidden="true" /> : null}
      <header className={scrolled ? 'app-header is-scrolled' : 'app-header'}>
        <div className="app-header-inner">
          <div className="wordmark">
            <HotSeatIcon className="wordmark-icon" />
            <span>The Hot Seat</span>
          </div>
          <div className="header-status">
            {stage === 'setup' || stage === 'post' ? (
              <>
                <button
                  type="button"
                  className="header-tool-btn"
                  onClick={handleOpenHistory}
                  aria-label="Debate history"
                  title="Debate history"
                >
                  <HistoryIcon />
                  <span className="header-tool-label">History</span>
                  {user && stats.totalDebates > 0 ? (
                    <span className="header-count-badge tabular">{stats.totalDebates}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="header-tool-btn"
                  onClick={() => setSettingsModalOpen(true)}
                  aria-label="Studio settings"
                  title="Models, voice & permissions"
                >
                  <SlidersIcon />
                  <span className="header-tool-label">Settings</span>
                </button>
              </>
            ) : null}
            {stage === 'setup' ? (
              <button
                type="button"
                className={hasKey ? 'header-key-btn is-connected' : 'header-key-btn is-missing'}
                onClick={() => setKeyModalOpen(true)}
              >
                {hasKey ? (
                  <>
                    <span className="header-key-dot" aria-hidden="true" />
                    <span className="header-tool-label">API key</span>
                  </>
                ) : (
                  <>
                    <KeyIcon />
                    <span className="header-tool-label">Add API key</span>
                  </>
                )}
              </button>
            ) : null}
            {stage === 'setup' || stage === 'post' ? (
              user ? (
                <button
                  type="button"
                  className="header-account-btn"
                  onClick={() => void handleSignOut()}
                  title={`Signed in as ${user.email || user.displayName || 'user'}. Click to sign out.`}
                  aria-label="Sign out"
                >
                  {user.photoURL ? (
                    <img
                      src={user.photoURL}
                      alt=""
                      className="header-avatar"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span className="header-avatar-fallback" aria-hidden="true">
                      {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <SignOutIcon />
                </button>
              ) : (
                <button
                  type="button"
                  className="header-tool-btn is-signin"
                  disabled={authBusy}
                  onClick={() => void handleSignIn()}
                >
                  <UserIcon />
                  <span className="header-tool-label">{authBusy ? 'Signing in…' : 'Sign in'}</span>
                </button>
              )
            ) : null}
            {stage === 'live' ? (
              <span className="header-topic" title={activeConfig.topic}>
                {activeConfig.topic}
              </span>
            ) : null}
          </div>
        </div>
      </header>

      <main className="app-stage">
        {stage === 'setup' ? (
          <SetupStage
            selectedTopicId={selectedTopicId}
            onSelectTopic={(id) => {
              if (id !== selectedTopicId) {
                setSelectedTopicId(id);
                setUserSide('A');
              }
            }}
            customTopic={customTopic}
            onCustomTopicChange={setCustomTopic}
            userSide={userSide}
            onUserSideChange={setUserSide}
            onSwapSides={() => setUserSide((s) => (s === 'A' ? 'B' : 'A'))}
            canStart={canStart}
            startDisabledReason={startDisabledReason}
            systemBanner={systemBanner}
            bannerActionLabel={bannerActionLabel}
            onBannerAction={onBannerAction}
            onStartRound={() => void startRoundWithConfig(buildCurrentConfig())}
            voiceName={preferences.voiceName}
            judgeModelLabel={getJudgeModelLabel(preferences.judgeModel)}
            onOpenSettings={() => setSettingsModalOpen(true)}
          />
        ) : null}

        {stage === 'live' ? (
          <LiveStage
            config={activeConfig}
            remainingSec={remainingSec}
            captions={captions}
            momentum={momentum}
            momentumPending={momentumPending}
            momentumTick={momentumTick}
            muted={muted}
            connectionLost={connectionLost}
            keyError={liveKeyError && isAiStudioHost}
            bargeInTick={bargeInTick}
            getLevels={getLiveLevels}
            onToggleMute={handleToggleMute}
            onReconnect={handleReconnect}
            onChangeApiKey={isAiStudioHost ? () => void openKeyPicker(true) : undefined}
            onEndAndJudge={endAndJudge}
          />
        ) : null}

        {stage === 'post' ? (
          <PostStage
            config={activeConfig}
            verdict={verdict}
            loading={judgeLoading}
            error={judgeError}
            keyError={judgeKeyError && isAiStudioHost}
            highlightClip={highlightClip}
            onRetryJudge={handleRetryJudge}
            onChangeApiKey={isAiStudioHost ? () => void openKeyPicker(true) : undefined}
            onRematch={handleRematch}
            onSwapAndRematch={handleSwapAndRematch}
            onNewTopic={handleNewTopic}
            savedTranscript={viewingSavedDebate?.transcript}
            roundTranscript={lastTranscript}
            durationSec={lastDurationSec}
            createdAtMs={viewingSavedDebate?.createdAtMs}
            isViewingSaved={Boolean(viewingSavedDebate)}
            saveState={saveState}
            signedIn={Boolean(user)}
            onSaveToHistory={handleManualSave}
            onOpenHistory={handleOpenHistory}
          />
        ) : null}
      </main>

      {stage === 'live' ? (
        <LiveDock
          muted={muted}
          onToggleMute={handleToggleMute}
          onEndAndJudge={endAndJudge}
        />
      ) : (
        <div className="dock-empty" aria-hidden="true" />
      )}
      <ApiKeyModal
        open={keyModalOpen}
        hasKey={hasKey}
        onClose={() => setKeyModalOpen(false)}
        onOpenKeyPicker={handleOpenNativePicker}
      />
      <SettingsModal
        open={settingsModalOpen}
        preferences={preferences}
        signedIn={Boolean(user)}
        saving={prefsSaving}
        onClose={() => setSettingsModalOpen(false)}
        onChangePreferences={(next) => void handleChangePreferences(next)}
      />
      <HistoryModal
        open={historyModalOpen}
        signedIn={Boolean(user)}
        authBusy={authBusy}
        loading={historyLoading}
        loadingMore={historyLoadingMore}
        hasMore={historyHasMore}
        openingDebateId={openingDebateId}
        error={historyError}
        stats={stats}
        winnerFilter={winnerFilter}
        items={historyItems}
        onClose={() => setHistoryModalOpen(false)}
        onSignIn={() => void handleSignIn()}
        onChangeFilter={handleChangeWinnerFilter}
        onLoadMore={handleLoadMoreHistory}
        onSelectDebate={(summary) => void handleSelectSavedDebate(summary)}
        onDeleteDebate={(summary) => void handleDeleteSavedDebate(summary)}
      />
    </div>
  );
}

export default App;
