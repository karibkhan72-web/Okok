/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Shared Live Interactions API (iAPI) wire helpers for the Gemini Live Duplex audio-only
// model (`models/gemini-live-duplex-1`).
// Used symmetrically by both `server.js` (Node `ws`) and `src/lib/browserGemini.ts`
// (browser `WebSocket`, intercepted by the AI Studio iframe proxy).

export const LIVE_API_VERSION = 'v1beta';
export const LIVE_API_DEFAULT_HOST = 'generativelanguage.googleapis.com';
export const LIVE_THINKING_LEVEL = null;
export const LIVE_HANDSHAKE_TIMEOUT_MS = 20_000;

/**
 * Returns true if a base64 PCM16 buffer contains only digital silence (`[-threshold, threshold]`),
 * filtering Gemini Live Duplex's continuous 24 kHz silence stream so playback queues do not drift.
 * @param {string} b64
 * @param {number} [threshold]
 * @returns {boolean}
 */
export function isSilentBase64Pcm16(b64, threshold = 2) {
  if (!b64) return true;
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    const len = buf.length & ~1;
    if (len === 0) return true;
    for (let i = 0; i < len; i += 2) {
      const sample = buf.readInt16LE(i);
      if (sample > threshold || sample < -threshold) return false;
    }
    return true;
  }
  const bin = atob(b64);
  const len = bin.length & ~1;
  if (len === 0) return true;
  for (let i = 0; i < len; i += 2) {
    const u16 = bin.charCodeAt(i) | (bin.charCodeAt(i + 1) << 8);
    const sample = u16 >= 0x8000 ? u16 - 0x10000 : u16;
    if (sample > threshold || sample < -threshold) return false;
  }
  return true;
}

const TRANSCRIPT_MARKER_RE = /[\u{1F4AC}\u{1F4DD}]/gu;
const EDGE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const textDecoder = new TextDecoder();

/**
 * Strips Gemini Live Duplex live transcript emoji markers without discarding leading spaces.
 * @param {unknown} text
 * @returns {string}
 */
export function stripLiveTranscriptMarkers(text) {
  return String(text ?? '').replace(TRANSCRIPT_MARKER_RE, '');
}

/**
 * Normalizes a `step.start` payload into a speaker/channel role.
 * Supports both `ContentStep` and wrapper step shapes.
 * @param {Record<string, unknown> | null | undefined} step
 * @returns {'' | 'user' | 'model' | 'transcription' | 'thinker'}
 */
export function inferStepRole(step) {
  if (!step || typeof step !== 'object') return '';
  if (step.role === 'user' || step.type === 'user_input') return 'user';
  if (step.role === 'model' || step.type === 'model_output') return 'model';
  if (step.type === 'transcription') return 'transcription';
  if (step.type === 'thinker_invocation' || step.type === 'thought') return 'thinker';
  return '';
}

/**
 * Builds the initial `interaction.create` wire payload for full-duplex Gemini Live Duplex.
 * Intentionally omits `audio_config` / `vad_mode` and sets `store: false`.
 * @param {{
 *   model: string;
 *   systemInstruction?: string;
 *   voiceName?: string;
 *   thinkingLevel?: string | null;
 * }} options
 * @returns {Record<string, unknown>}
 */
export function buildInteractionCreateEvent({
  model,
  systemInstruction = '',
  voiceName = '',
  thinkingLevel = LIVE_THINKING_LEVEL,
}) {
  /** @type {Record<string, unknown>} */
  const payload = {
    event_type: 'interaction.create',
    model: String(model || '').trim(),
    store: false,
  };

  const cleanInstruction = typeof systemInstruction === 'string' ? systemInstruction.trim() : '';
  if (cleanInstruction) {
    payload.system_instruction = cleanInstruction;
  }

  /** @type {Record<string, unknown>} */
  const generationConfig = {};
  if (typeof thinkingLevel === 'string' && thinkingLevel.trim()) {
    generationConfig.thinking_level = thinkingLevel.trim();
  }
  if (typeof voiceName === 'string' && voiceName.trim()) {
    generationConfig.speech_config = [{ voice: voiceName.trim() }];
  }
  if (Object.keys(generationConfig).length > 0) {
    payload.generation_config = generationConfig;
  }

  return payload;
}

/**
 * Builds a mid-session `interaction.update` event to update live system instructions
 * without sending discrete `input` turns (which trigger 1007 on full-duplex streams).
 * @param {string} systemInstruction
 * @returns {{ event_type: 'interaction.update'; system_instruction: string }}
 */
export function buildInteractionUpdateEvent(systemInstruction) {
  return {
    event_type: 'interaction.update',
    system_instruction: String(systemInstruction ?? ''),
  };
}

/**
 * Builds a streaming 16 kHz PCM16 base64 microphone audio frame (`input.audio.append`).
 * @param {string} base64Pcm16
 * @returns {{ event_type: 'input.audio.append'; data: string }}
 */
export function buildAudioAppendEvent(base64Pcm16) {
  return {
    event_type: 'input.audio.append',
    data: base64Pcm16,
  };
}

/**
 * Builds a graceful `interaction.disconnect` teardown event.
 * @returns {{ event_type: 'interaction.disconnect' }}
 */
export function buildInteractionDisconnectEvent() {
  return { event_type: 'interaction.disconnect' };
}

/**
 * Appends live round cues into the base system instruction for `interaction.update`.
 * @param {string} baseInstruction
 * @param {readonly string[]} cues
 * @returns {string}
 */
export function appendCuesToSystemInstruction(baseInstruction, cues) {
  const clean = (Array.isArray(cues) ? cues : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(-6);
  if (clean.length === 0) return baseInstruction;
  return `${baseInstruction}\n\nActive round cues (latest first matters most; act naturally without repeating cues verbatim):\n${clean.map((line) => `- ${line}`).join('\n')}`;
}

/**
 * Decodes browser or Node WebSocket message payloads into a UTF-8 JSON string.
 * @param {unknown} raw
 * @returns {Promise<string | null>}
 */
export async function decodeLiveSocketMessage(raw) {
  if (typeof raw === 'string') return raw;
  if (raw instanceof ArrayBuffer) {
    return textDecoder.decode(new Uint8Array(raw));
  }
  if (ArrayBuffer.isView(raw)) {
    return textDecoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  }
  if (raw && typeof Blob !== 'undefined' && raw instanceof Blob) {
    return await raw.text();
  }
  if (Array.isArray(raw)) {
    const parts = raw.map((chunk) =>
      ArrayBuffer.isView(chunk)
        ? textDecoder.decode(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        : String(chunk ?? ''),
    );
    return parts.join('');
  }
  return null;
}

function normWord(word) {
  return String(word || '').toLowerCase().replace(EDGE_PUNCT_RE, '');
}

/**
 * Extracts only the newly appended fragment when ASR delivers cumulative interim/final
 * hypotheses so append-only caption state never repeats earlier words.
 * @param {string} prev
 * @param {string} next
 * @returns {{ emit: string; nextState: string }}
 */
export function diffUserAsrText(prev, next) {
  const prevTrim = prev.trim();
  const nextTrim = next.trim();
  if (!nextTrim) return { emit: '', nextState: prev };
  if (!prevTrim) return { emit: next, nextState: nextTrim };

  const lowerPrev = prevTrim.toLowerCase();
  const lowerNext = nextTrim.toLowerCase();
  if (lowerNext === lowerPrev) {
    return { emit: '', nextState: nextTrim };
  }
  if (lowerNext.startsWith(lowerPrev)) {
    const tail = nextTrim.slice(prevTrim.length);
    return { emit: tail, nextState: nextTrim };
  }

  const prevWords = prevTrim.split(/\s+/);
  const nextWords = nextTrim.split(/\s+/);
  const firstPrev = normWord(prevWords[0]);
  const firstNext = normWord(nextWords[0]);
  const looksCumulative = Boolean(
    firstPrev && firstNext && (firstNext.startsWith(firstPrev) || firstPrev.startsWith(firstNext)),
  );
  if (looksCumulative) {
    if (nextWords.length <= prevWords.length) {
      return { emit: '', nextState: nextTrim };
    }
    const added = nextWords.slice(prevWords.length).join(' ');
    return { emit: ` ${added}`, nextState: nextTrim };
  }

  return { emit: next, nextState: `${prevTrim} ${nextTrim}`.trim() };
}

/**
 * Creates a stateful inbound Live Interactions event normalizer for one WebSocket session.
 * @param {{
 *   onReady?: (interactionId: string | null) => void;
 *   onAudio?: (base64Pcm24k: string, sampleRate: number) => void;
 *   onUserTranscript?: (text: string, finished: boolean) => void;
 *   onModelTranscript?: (text: string, finished: boolean) => void;
 *   onInterrupted?: () => void;
 *   onTurnComplete?: () => void;
 *   onError?: (err: { code?: number | string; message: string; raw: unknown }) => void;
 *   onCompleted?: (eventType: string) => void;
 * }} callbacks
 */
export function createLiveEventNormalizer(callbacks = {}) {
  /** @type {Map<number, { role: string; type: string; hasAudio: boolean }>} */
  const steps = new Map();
  /** @type {Map<string | number, string>} */
  const asrBuffers = new Map();
  /** @type {Map<string, { sampleRate: number }>} */
  const outputAudioStreams = new Map();
  /** @type {Map<string, 'user' | 'model'>} */
  const transcriptSources = new Map();
  /** @type {Map<string, string>} */
  const transcriptBuffers = new Map();
  /** @type {Set<string>} */
  const activeModelTranscriptIds = new Set();
  /** @type {Set<string>} */
  const interruptedTranscriptIds = new Set();
  let activeModelStep = -1;
  let readyEmitted = false;
  let sawExplicitAsr = false;

  /**
   * @param {unknown} mimeType
   * @param {number} fallback
   */
  function parsePcmSampleRate(mimeType, fallback = 24000) {
    if (typeof mimeType === 'string') {
      const match = mimeType.match(/;\s*rate\s*=\s*(\d+)/i);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    return fallback;
  }

  /**
   * @param {Record<string, unknown>} event
   * @returns {'user' | 'model'}
   */
  function inferTranscriptSource(event) {
    const raw = String(event.source || event.role || event.speaker || '').toLowerCase();
    if (raw === 'user' || raw === 'human' || raw === 'client') return 'user';
    if (raw === 'model' || raw === 'assistant') return 'model';
    const streamId = typeof event.stream_id === 'string' ? event.stream_id.toLowerCase() : '';
    if (streamId === 'mic' || streamId.startsWith('in_')) return 'user';
    return 'model';
  }

  /** @param {unknown} payload */
  function handleEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    const event = /** @type {Record<string, unknown>} */ (payload);
    const eventType = typeof event.event_type === 'string' ? event.event_type : '';

    switch (eventType) {
      case 'interaction.created':
      case 'interaction.connected': {
        if (!readyEmitted) {
          readyEmitted = true;
          const id =
            typeof event.interaction_id === 'string'
              ? event.interaction_id
              : typeof event.id === 'string'
                ? event.id
                : null;
          callbacks.onReady?.(id);
        }
        return;
      }

      case 'step.start': {
        const index = typeof event.index === 'number' ? event.index : -1;
        const step =
          event.step && typeof event.step === 'object'
            ? /** @type {Record<string, unknown>} */ (event.step)
            : {};
        const role = inferStepRole(step);
        const type = typeof step.type === 'string' ? step.type : '';
        if (index >= 0) {
          steps.set(index, { role, type, hasAudio: false });
          if (type === 'content' && role === 'model') {
            activeModelStep = index;
          }
        }
        return;
      }

      case 'step.delta': {
        const index = typeof event.index === 'number' ? event.index : -1;
        const delta =
          event.delta && typeof event.delta === 'object'
            ? /** @type {Record<string, unknown>} */ (event.delta)
            : null;
        if (!delta) return;

        let info = steps.get(index);
        if (!info) {
          info = { role: '', type: '', hasAudio: false };
          if (index >= 0) steps.set(index, info);
        }

        // Handle interruption before forwarding any audio delta so stale buffers clear first.
        if (delta.playback_interruption || delta.interrupted) {
          callbacks.onInterrupted?.();
        }

        const deltaType = typeof delta.type === 'string' ? delta.type : '';

        if (deltaType === 'audio') {
          const transcript = stripLiveTranscriptMarkers(delta.transcript);
          if (info.role === 'user') {
            // Never echo replayed user mic audio back through the speaker.
            if (transcript && !sawExplicitAsr) {
              callbacks.onUserTranscript?.(transcript, false);
            }
            return;
          }

          const hasData = typeof delta.data === 'string' && delta.data.length > 0;
          if (hasData) {
            if (!info.role) info.role = 'model';
            info.hasAudio = true;
            if (index >= 0) activeModelStep = index;
            if (!isSilentBase64Pcm16(/** @type {string} */ (delta.data), 2)) {
              const rate = typeof delta.sample_rate === 'number' && delta.sample_rate > 0 ? delta.sample_rate : 24000;
              callbacks.onAudio?.(/** @type {string} */ (delta.data), rate);
            }
          }

          if (transcript) {
            // Over WebRTC, model audio arrives on the RTP track rather than delta.data,
            // so default audio deltas without an explicit user role to 'model'.
            const effectiveRole = info.role || 'model';
            if (effectiveRole === 'user') {
              if (!sawExplicitAsr) {
                callbacks.onUserTranscript?.(transcript, false);
              }
            } else {
              callbacks.onModelTranscript?.(transcript, false);
            }
          }
          return;
        }

        if (deltaType === 'transcription') {
          // Do NOT fire onInterrupted() on voice_activity speech_started:
          // full-duplex Gemini Live Duplex intentionally overlaps backchannels without cutoff.
          if (typeof delta.text !== 'string' || !delta.text) return;
          const cleaned = stripLiveTranscriptMarkers(delta.text);
          if (!cleaned) return;
          sawExplicitAsr = true;

          const rawKind = typeof delta.transcription_type === 'string'
            ? delta.transcription_type.toLowerCase()
            : '';
          const isFinal = rawKind === 'final' || delta.is_final === true;
          const key = index >= 0 ? index : 'default';
          const prev = asrBuffers.get(key) || '';
          const { emit, nextState } = diffUserAsrText(prev, cleaned);
          if (isFinal) {
            asrBuffers.delete(key);
          } else {
            asrBuffers.set(key, nextState);
          }
          if (emit.trim()) {
            callbacks.onUserTranscript?.(emit, isFinal);
          }
          return;
        }

        if (deltaType === 'text') {
          const text = stripLiveTranscriptMarkers(delta.text);
          if (!text) return;
          if (info.role === 'thinker') return;
          if (info.role === 'user') {
            if (!sawExplicitAsr) callbacks.onUserTranscript?.(text, false);
            return;
          }
          if (info.role === 'model') {
            callbacks.onModelTranscript?.(text, false);
          }
          return;
        }

        // Thought / thought_summary deltas stay internal and do not enter spoken captions.
        return;
      }

      case 'step.stop': {
        const index = typeof event.index === 'number' ? event.index : -1;
        asrBuffers.delete(index);
        if (index >= 0 && index === activeModelStep) {
          activeModelStep = -1;
          callbacks.onTurnComplete?.();
        }
        return;
      }

      case 'output.audio.start': {
        const streamId = typeof event.stream_id === 'string' && event.stream_id ? event.stream_id : 'default';
        const fallbackRate =
          typeof event.sample_rate === 'number' && event.sample_rate > 0 ? event.sample_rate : 24000;
        outputAudioStreams.set(streamId, {
          sampleRate: parsePcmSampleRate(event.mime_type, fallbackRate),
        });
        return;
      }

      case 'output.audio.append': {
        const streamId = typeof event.stream_id === 'string' && event.stream_id ? event.stream_id : 'default';
        const data = typeof event.data === 'string' ? event.data : '';
        if (data && !isSilentBase64Pcm16(data, 2)) {
          const rate =
            (typeof event.sample_rate === 'number' && event.sample_rate > 0
              ? event.sample_rate
              : outputAudioStreams.get(streamId)?.sampleRate) || 24000;
          callbacks.onAudio?.(data, rate);
        }
        return;
      }

      case 'output.audio.stop':
      case 'output.audio.end': {
        const streamId = typeof event.stream_id === 'string' && event.stream_id ? event.stream_id : 'default';
        const hadStream = outputAudioStreams.delete(streamId);
        if (hadStream && outputAudioStreams.size === 0 && activeModelTranscriptIds.size === 0) {
          callbacks.onTurnComplete?.();
        }
        return;
      }

      case 'output.transcript.start': {
        const tid = typeof event.transcript_id === 'string' && event.transcript_id ? event.transcript_id : 'default';
        const source = inferTranscriptSource(event);
        transcriptSources.set(tid, source);
        transcriptBuffers.delete(tid);
        interruptedTranscriptIds.delete(tid);
        if (source === 'model') {
          activeModelTranscriptIds.add(tid);
        }
        return;
      }

      case 'output.transcript.delta': {
        const tid = typeof event.transcript_id === 'string' && event.transcript_id ? event.transcript_id : 'default';
        if (interruptedTranscriptIds.has(tid)) return;
        const cleaned = stripLiveTranscriptMarkers(event.text);
        if (!cleaned) return;

        const source = transcriptSources.get(tid) || inferTranscriptSource(event);
        if (!transcriptSources.has(tid)) {
          transcriptSources.set(tid, source);
        }
        const rawKind =
          typeof event.transcription_type === 'string' ? event.transcription_type.toLowerCase() : '';
        const isFinal = rawKind === 'final' || event.is_final === true;
        const prev = transcriptBuffers.get(tid) || '';
        const { emit, nextState } = diffUserAsrText(prev, cleaned);
        transcriptBuffers.set(tid, nextState);

        if (source === 'user') {
          sawExplicitAsr = true;
          if (emit.trim()) {
            callbacks.onUserTranscript?.(emit, isFinal);
          }
        } else {
          activeModelTranscriptIds.add(tid);
          if (emit.trim()) {
            callbacks.onModelTranscript?.(emit, isFinal);
          }
        }
        return;
      }

      case 'output.transcript.stop': {
        const tid = typeof event.transcript_id === 'string' && event.transcript_id ? event.transcript_id : 'default';
        transcriptSources.delete(tid);
        transcriptBuffers.delete(tid);
        interruptedTranscriptIds.delete(tid);
        const wasActiveModel = activeModelTranscriptIds.delete(tid);
        if (wasActiveModel && activeModelTranscriptIds.size === 0) {
          callbacks.onTurnComplete?.();
        }
        return;
      }

      case 'output.interrupted': {
        for (const tid of activeModelTranscriptIds) {
          interruptedTranscriptIds.add(tid);
        }
        activeModelTranscriptIds.clear();
        callbacks.onInterrupted?.();
        return;
      }

      case 'playback_interruption':
      case 'audio_truncation': {
        callbacks.onInterrupted?.();
        return;
      }

      case 'error': {
        const errObj =
          event.error && typeof event.error === 'object'
            ? /** @type {Record<string, unknown>} */ (event.error)
            : {};
        const code =
          typeof errObj.code === 'number' || typeof errObj.code === 'string'
            ? errObj.code
            : undefined;
        const message = String(errObj.message || event.message || 'Live voice connection interrupted.');
        callbacks.onError?.({ code, message, raw: event.error ?? event });
        return;
      }

      case 'interaction.completed':
      case 'interaction.cancelled': {
        callbacks.onCompleted?.(eventType);
        return;
      }

      default:
        return;
    }
  }

  return {
    handleEvent,
    isReady() {
      return readyEmitted;
    },
  };
}
