/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import { isApiKeyError } from './apiKeyError';

export { isApiKeyError };

declare global {
  interface Window {
    aistudio?: {
      hasSelectedApiKey?: () => Promise<boolean>;
      openSelectKey?: () => Promise<void>;
    };
  }
}

const AUTO_OPEN_STORAGE_KEY = 'hot_seat_ais_key_picker_auto_opened';
const PICKER_COOLDOWN_MS = 1500;
const POLL_INTERVAL_MS = 450;
const MAX_KEY_POLLS = 240;

// Module-level singleton guards (safe across React StrictMode, HMR, and warmup reloads).
let initialCheckDone = false;
let initialCheckValue = false;
let lastPickerOpenedAt = 0;
let inFlightHasKeyCheck: Promise<boolean> | null = null;

const SHOWCASE_RUN_APP_HOST_RE = /^[a-z0-9-]+-853813963450\.[a-z0-9-]+\.run\.app$/;

export function isAiStudioEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  if (SHOWCASE_RUN_APP_HOST_RE.test(window.location.hostname.toLowerCase())) {
    return false;
  }
  return (
    typeof window.aistudio?.hasSelectedApiKey === 'function' &&
    typeof window.aistudio?.openSelectKey === 'function'
  );
}

export function canOpenKeyPicker(): boolean {
  return (
    isAiStudioEnvironment() &&
    typeof window !== 'undefined' &&
    typeof window.aistudio?.openSelectKey === 'function'
  );
}

function clearAutoOpenFlag(): void {
  try {
    window.sessionStorage.removeItem(AUTO_OPEN_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

async function queryHasSelectedApiKey(): Promise<boolean> {
  if (!isAiStudioEnvironment()) return false;
  if (inFlightHasKeyCheck) return inFlightHasKeyCheck;

  inFlightHasKeyCheck = Promise.resolve()
    .then(() => window.aistudio!.hasSelectedApiKey!())
    .then((result) => Boolean(result))
    .catch(() => false)
    .finally(() => {
      inFlightHasKeyCheck = null;
    });

  return inFlightHasKeyCheck;
}

export interface UseAiStudioKeyOptions {
  qaMode: string | null;
  onUnlocked?: () => void;
}

export interface UseAiStudioKeyResult {
  isAiStudioHost: boolean;
  hasKey: boolean;
  checkingKey: boolean;
  openKeyPicker: (force?: boolean) => Promise<boolean>;
  markKeyMissing: () => void;
}

export function useAiStudioKey({
  qaMode,
  onUnlocked,
}: UseAiStudioKeyOptions): UseAiStudioKeyResult {
  const isAiStudioHost = qaMode ? false : isAiStudioEnvironment();

  const [hasKey, setHasKey] = useState<boolean>(() => {
    if (qaMode === 'missing-key' || qaMode === 'missing-key-modal') return false;
    if (qaMode) return true;
    if (isAiStudioHost) {
      return initialCheckDone ? initialCheckValue : false;
    }
    return true;
  });

  const [checkingKey, setCheckingKey] = useState<boolean>(() => {
    if (qaMode) return false;
    if (isAiStudioHost) return !initialCheckDone;
    return false;
  });

  const onUnlockedRef = useRef(onUnlocked);
  onUnlockedRef.current = onUnlocked;

  const markKeyMissing = useCallback(() => {
    initialCheckValue = false;
    setHasKey(false);
  }, []);

  const openKeyPicker = useCallback(async (force = false): Promise<boolean> => {
    if (!canOpenKeyPicker()) return false;
    const openSelectKey = window.aistudio!.openSelectKey!;

    const now = Date.now();
    if (now - lastPickerOpenedAt < PICKER_COOLDOWN_MS) {
      return initialCheckValue;
    }

    if (!force && typeof window.aistudio?.hasSelectedApiKey === 'function') {
      const alreadySelected = await Promise.resolve()
        .then(() => window.aistudio!.hasSelectedApiKey!())
        .then((result) => Boolean(result))
        .catch(() => false);
      if (alreadySelected) {
        clearAutoOpenFlag();
        initialCheckDone = true;
        initialCheckValue = true;
        setHasKey(true);
        onUnlockedRef.current?.();
        return true;
      }
    }

    lastPickerOpenedAt = Date.now();
    try {
      await openSelectKey();
    } catch {
      // Picker closed or rejected.
    }

    if (typeof window.aistudio?.hasSelectedApiKey === 'function') {
      const linkedAfter = await Promise.resolve()
        .then(() => window.aistudio!.hasSelectedApiKey!())
        .then((result) => Boolean(result))
        .catch(() => false);
      if (linkedAfter) {
        clearAutoOpenFlag();
        initialCheckDone = true;
        initialCheckValue = true;
        setHasKey(true);
        onUnlockedRef.current?.();
      }
    }
    return true;
  }, []);

  // Initial key check on mount: inside AI Studio Build check window.aistudio.hasSelectedApiKey()
  // silently (never auto-opening the picker); outside AI Studio the server proxy manages credentials.
  useEffect(() => {
    if (qaMode) return;
    if (!isAiStudioHost) {
      setHasKey(true);
      setCheckingKey(false);
      return;
    }
    let cancelled = false;
    void queryHasSelectedApiKey().then((linked) => {
      if (cancelled) return;
      initialCheckDone = true;
      initialCheckValue = linked;
      setHasKey(linked);
      setCheckingKey(false);
      if (linked) {
        onUnlockedRef.current?.();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isAiStudioHost, qaMode]);

  // Auto-unlock polling + focus/visibility listeners while unlinked inside AI Studio.
  useEffect(() => {
    if (qaMode || !isAiStudioHost || hasKey) return;

    let cancelled = false;
    let pollCount = 0;

    const probe = async () => {
      if (cancelled) return;
      const linked = await queryHasSelectedApiKey();
      if (cancelled) return;
      if (linked) {
        clearAutoOpenFlag();
        lastPickerOpenedAt = 0;
        initialCheckDone = true;
        initialCheckValue = true;
        setHasKey(true);
        onUnlockedRef.current?.();
      }
    };

    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (pollCount >= MAX_KEY_POLLS) return;
      pollCount += 1;
      void probe();
    }, POLL_INTERVAL_MS);

    const handleFocus = () => {
      pollCount = 0;
      void probe();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        pollCount = 0;
        void probe();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [hasKey, isAiStudioHost, qaMode]);

  return {
    isAiStudioHost,
    hasKey,
    checkingKey,
    openKeyPicker,
    markKeyMissing,
  };
}
