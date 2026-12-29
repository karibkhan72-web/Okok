/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
export const LIVE_API_VERSION: string;
export const LIVE_API_DEFAULT_HOST: string;
export const LIVE_THINKING_LEVEL: string | null;
export const LIVE_HANDSHAKE_TIMEOUT_MS: number;

export function stripLiveTranscriptMarkers(text: unknown): string;
export function inferStepRole(
  step: Record<string, unknown> | null | undefined,
): '' | 'user' | 'model' | 'transcription' | 'thinker';

export function buildInteractionCreateEvent(options: {
  model: string;
  systemInstruction?: string;
  voiceName?: string;
  thinkingLevel?: string | null;
}): Record<string, unknown>;

export function buildInteractionUpdateEvent(systemInstruction: string): {
  event_type: 'interaction.update';
  system_instruction: string;
};

export function buildAudioAppendEvent(base64Pcm16: string): {
  event_type: 'input.audio.append';
  data: string;
};

export function buildInteractionDisconnectEvent(): {
  event_type: 'interaction.disconnect';
};

export function appendCuesToSystemInstruction(
  baseInstruction: string,
  cues: readonly string[],
): string;

export function decodeLiveSocketMessage(raw: unknown): Promise<string | null>;

export function diffUserAsrText(
  prev: string,
  next: string,
): { emit: string; nextState: string };

export interface LiveEventNormalizerCallbacks {
  onReady?: (interactionId: string | null) => void;
  onAudio?: (base64Pcm24k: string, sampleRate: number) => void;
  onUserTranscript?: (text: string, finished: boolean) => void;
  onModelTranscript?: (text: string, finished: boolean) => void;
  onInterrupted?: () => void;
  onTurnComplete?: () => void;
  onError?: (err: { code?: number | string; message: string; raw: unknown }) => void;
  onCompleted?: (eventType: string) => void;
}

export function createLiveEventNormalizer(callbacks?: LiveEventNormalizerCallbacks): {
  handleEvent: (payload: unknown) => void;
  isReady: () => boolean;
};
