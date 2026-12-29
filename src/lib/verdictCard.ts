/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import {
  computeScorecardSeam,
  formatClock,
  verdictVideoFilename,
} from './export';
import { JUDGE_MODEL_LABEL } from './prompts';
import { encodeWav, resampleFloat32 } from './wav';
import type {
  AlignedCaptionSegment,
  HighlightAudioClip,
  JudgeVerdict,
  RoundConfig,
} from '../types';

// Internal logical design grid (9:16). Scaled crisply to any preview or export size.
const DESIGN_WIDTH = 1080;
const DESIGN_HEIGHT = 1920;

// 720x1280 HD 9:16: razor-sharp on TikTok/Reels/X, 2.25x faster to encode than 1080p,
// and cleanly within H.264 Level 4.0 limits (avoids software encoder stalls).
export const EXPORT_WIDTH = 720;
export const EXPORT_HEIGHT = 1280;
export const PREVIEW_WIDTH = 540;
export const PREVIEW_HEIGHT = 960;
export const MAX_VIDEO_DURATION_SEC = 24;

const COLORS = {
  backdropTop: '#282624',
  backdropBottom: '#1F1D1B',
  cardBg: '#322F2C',
  cardStage: '#2A2725',
  border: '#47423D',
  textPrimary: '#FFEECC',
  textSecondary: '#CFC6BD',
  textMuted: '#A69D92',
  me: '#FFEECC',
  meBright: '#FFF5DF',
  meInk: '#2B231B',
  gemini: '#E63C0E',
  geminiBright: '#FF7752',
  geminiInk: '#FFFFFF',
};

function truncateSingleLine(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid).trimEnd() + ellipsis).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, Math.max(0, lo)).trimEnd() + ellipsis;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
        current = word;
      } else {
        lines.push(truncateSingleLine(ctx, word, maxWidth));
        current = '';
      }
      if (lines.length === maxLines) {
        const last = lines[maxLines - 1];
        lines[maxLines - 1] = truncateSingleLine(ctx, `${last}…`, maxWidth);
        return lines;
      }
    }
  }
  if (current) {
    if (lines.length === maxLines - 1) {
      lines.push(truncateSingleLine(ctx, current, maxWidth));
    } else if (lines.length < maxLines) {
      lines.push(current);
    }
  }
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** Loads display/body fonts with a 2.5s timeout so slow/offline networks never hang rendering. */
export async function ensureVerdictFontsLoaded(): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts) return;
  const loadPromise = Promise.allSettled([
    document.fonts.load('400 162px "Bebas Neue"'),
    document.fonts.load('400 44px "Bebas Neue"'),
    document.fonts.load('800 54px Archivo'),
    document.fonts.load('800 62px Archivo'),
    document.fonts.load('700 34px Archivo'),
    document.fonts.load('600 26px Archivo'),
  ]).then(() => undefined);

  await Promise.race([
    loadPromise,
    new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
  ]);
}

function pickVideoMimeType(): { mimeType: string; ext: 'mp4' | 'webm' } {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Video export is not supported in this browser.');
  }
  // Prefer H.264 Level 4.0+ (supports 720p/1080p); avoid avc1.42E01E (Level 3.0, max 480p).
  const candidates: Array<{ mimeType: string; ext: 'mp4' | 'webm' }> = [
    { mimeType: 'video/mp4;codecs=avc1.640028,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1.420028,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const option of candidates) {
    if (MediaRecorder.isTypeSupported(option.mimeType)) {
      return option;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Extracts mono Float32 PCM + sampleRate directly from a 16-bit PCM WAV byte buffer. */
function decodePcm16Wav(wavBytes: Uint8Array): { samples: Float32Array; sampleRate: number } | null {
  if (!wavBytes || wavBytes.byteLength <= 44) return null;
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
    return null;
  }
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  if (!sampleRate || bitsPerSample !== 16) return null;
  const numSamples = Math.floor((wavBytes.byteLength - 44) / 2);
  const samples = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    samples[i] = view.getInt16(44 + i * 2, true) / 0x8000;
  }
  return { samples, sampleRate };
}

/**
 * Downsamples & gently normalizes mono Float32 PCM for fast, reliable Gemini audio alignment.
 * Stays safely under default 1 MB reverse-proxy body limits even for max-length 24s clips.
 */
function encodeAlignmentWavBase64(
  samples: Float32Array,
  sampleRate: number,
  maxDurationSec: number,
): string {
  const maxSamples = Math.min(samples.length, Math.round(sampleRate * maxDurationSec));
  const clipped = samples.subarray(0, maxSamples);

  // Soft peak boost if the overall clip is quiet (does not touch the exported playback WAV).
  let peak = 0;
  for (let i = 0; i < clipped.length; i++) {
    const a = Math.abs(clipped[i]);
    if (a > peak) peak = a;
  }
  let normalized = clipped;
  if (peak > 0.002 && peak < 0.45) {
    const gain = Math.min(4.0, 0.78 / peak);
    normalized = new Float32Array(clipped.length);
    for (let i = 0; i < clipped.length; i++) {
      normalized[i] = Math.max(-1, Math.min(1, clipped[i] * gain));
    }
  }

  // 12 kHz fits 24s under ~770 KB base64; fall back to 8 kHz if ever larger.
  const targetRate = maxDurationSec > 18 ? 8000 : 12000;
  const resampled = resampleFloat32(normalized, sampleRate, targetRate);
  let b64 = uint8ToBase64(encodeWav(resampled, targetRate));
  if (b64.length > 880_000 && targetRate !== 8000) {
    b64 = uint8ToBase64(encodeWav(resampleFloat32(normalized, sampleRate, 8000), 8000));
  }
  return b64;
}

/** Computes a 50 Hz (20ms) RMS envelope directly from raw Float32 PCM samples. */
function computePcmRmsTrack(samples: Float32Array, sampleRate: number, stepSec = 0.02): number[] {
  if (!samples || samples.length === 0 || sampleRate <= 0) return [];
  const frameLen = Math.max(1, Math.round(sampleRate * stepSec));
  const numFrames = Math.ceil(samples.length / frameLen);
  const out = new Array<number>(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const start = f * frameLen;
    const end = Math.min(samples.length, start + frameLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sumSq += v * v;
    }
    out[f] = Math.sqrt(sumSq / Math.max(1, end - start));
  }
  return out;
}

/** Computes a 50 Hz RMS envelope from a HighlightAudioClip without requiring an AudioContext. */
function computeClipTotalRms(clip: HighlightAudioClip | null, stepSec = 0.02): number[] {
  if (!clip) return [];
  const decoded = decodePcm16Wav(clip.bytes);
  if (decoded) {
    return computePcmRmsTrack(decoded.samples, decoded.sampleRate, stepSec);
  }
  const len = Math.max(clip.userRms?.length || 0, clip.geminiRms?.length || 0);
  if (len === 0) return [];
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.max(clip.userRms?.[i] || 0, clip.geminiRms?.[i] || 0);
  }
  return out;
}

/**
 * Extracts contiguous voiced intervals [startSec, endSec] using an adaptive per-channel
 * threshold so quiet laptop mics (RMS ~0.006–0.018) are detected just as reliably as loud TTS.
 */
export function extractVoicedSpans(
  rms: number[],
  stepSec: number,
  maxBridgeGapSec = 0.38,
  minDurSec = 0.16,
): Array<{ startSec: number; endSec: number }> {
  if (!rms || rms.length === 0) return [];
  let peak = 0;
  for (let i = 0; i < rms.length; i++) {
    if (rms[i] > peak) peak = rms[i];
  }
  if (peak < 0.004) return [];

  const threshold = Math.max(0.004, Math.min(0.02, peak * 0.16));
  const raw: Array<{ startSec: number; endSec: number }> = [];
  let inVoice = false;
  let startFrame = 0;

  for (let i = 0; i < rms.length; i++) {
    const voiced = rms[i] >= threshold;
    if (voiced && !inVoice) {
      inVoice = true;
      startFrame = i;
    } else if (!voiced && inVoice) {
      inVoice = false;
      raw.push({ startSec: startFrame * stepSec, endSec: i * stepSec });
    }
  }
  if (inVoice) {
    raw.push({ startSec: startFrame * stepSec, endSec: rms.length * stepSec });
  }

  const merged: Array<{ startSec: number; endSec: number }> = [];
  for (const span of raw) {
    const prev = merged[merged.length - 1];
    if (prev && span.startSec - prev.endSec <= maxBridgeGapSec) {
      prev.endSec = span.endSec;
    } else {
      merged.push({ ...span });
    }
  }
  return merged.filter((s) => s.endSec - s.startSec >= minDurSec);
}

export interface TimedWord {
  text: string;
  startSec: number;
  endSec: number;
}

export interface TimedCaptionChunk {
  speaker: 'ME' | 'GEMINI';
  words: TimedWord[];
  startSec: number;
  endSec: number;
}

function wordSpeakWeight(word: string): number {
  const letters = word.replace(/[^a-z0-9]/gi, '').length;
  const punctPause = /[.,!?;:]$/.test(word) ? 1.8 : 0;
  return Math.max(2.2, letters + 1.4 + punctPause);
}

/**
 * Refines segment boundaries onto real vocal energy (without bleeding into adjacent phrases)
 * and paces words by phonetic length × cumulative voiced energy so captions pause across breaths.
 */
function buildWordTimingsForSegment(
  seg: AlignedCaptionSegment,
  speakerRms: number[],
  totalRms: number[],
  stepSec: number,
  durationSec: number,
): TimedWord[] {
  const rawWords = seg.text.trim().split(/\s+/).filter(Boolean);
  if (rawWords.length === 0) return [];

  const hasSpeakerEnergy = (track: number[], s: number, e: number) => {
    if (!track || track.length === 0) return false;
    const f0 = Math.max(0, Math.floor(s / stepSec));
    const f1 = Math.min(track.length, Math.ceil(e / stepSec));
    let peak = 0;
    for (let f = f0; f < f1; f++) {
      if (track[f] > peak) peak = track[f];
    }
    return peak >= 0.005;
  };

  const track = hasSpeakerEnergy(speakerRms, seg.startSec, seg.endSec)
    ? speakerRms
    : totalRms;

  let startSec = Math.max(0, Math.min(durationSec - 0.15, seg.startSec));
  let endSec = Math.max(startSec + 0.15, Math.min(durationSec, seg.endSec));

  if (track.length > 0) {
    const fSegStart = Math.max(0, Math.floor(startSec / stepSec));
    const fSegEnd = Math.min(track.length - 1, Math.ceil(endSec / stepSec));
    let localPeak = 0;
    for (let f = fSegStart; f <= fSegEnd; f++) {
      if (track[f] > localPeak) localPeak = track[f];
    }
    const thresh = Math.max(0.004, localPeak * 0.14);
    if (localPeak >= 0.005) {
      if ((track[fSegStart] ?? 0) < thresh) {
        const maxLeadTrim = Math.min(fSegEnd, fSegStart + Math.ceil(0.35 / stepSec));
        for (let f = fSegStart; f <= maxLeadTrim; f++) {
          if (track[f] >= thresh) {
            startSec = Math.max(startSec, f * stepSec);
            break;
          }
        }
      }
      if ((track[fSegEnd] ?? 0) < thresh) {
        const maxTailTrim = Math.max(fSegStart, fSegEnd - Math.ceil(0.35 / stepSec));
        for (let f = fSegEnd; f >= maxTailTrim; f--) {
          if (track[f] >= thresh) {
            endSec = Math.min(endSec, (f + 1) * stepSec);
            break;
          }
        }
      }
      if (endSec <= startSec + 0.15) {
        endSec = Math.min(durationSec, startSec + 0.25);
      }
    }
  }

  const totalWordWeight = rawWords.reduce((acc, w) => acc + wordSpeakWeight(w), 0);

  const fStart = Math.max(0, Math.floor(startSec / stepSec));
  const fEnd = Math.min(track.length, Math.ceil(endSec / stepSec));

  let mapFractionToTime: (frac: number) => number;
  if (fEnd <= fStart) {
    // Clean linear phonetic weighting when no RMS frames cover [startSec, endSec].
    mapFractionToTime = (frac: number) =>
      startSec + Math.max(0, Math.min(1, frac)) * (endSec - startSec);
  } else {
    let segPeak = 0;
    for (let f = fStart; f < fEnd; f++) {
      if ((track[f] ?? 0) > segPeak) segPeak = track[f] ?? 0;
    }
    const energyScale = segPeak > 0.005 ? 1 / segPeak : 12;

    const cumWeight: number[] = [0];
    for (let f = fStart; f < fEnd; f++) {
      const e = track[f] ?? 0;
      const frameW = 0.28 + Math.min(1, e * energyScale) * 0.72;
      cumWeight.push(cumWeight[cumWeight.length - 1] + frameW);
    }
    const totalEnergyWeight = cumWeight[cumWeight.length - 1] || 1;

    mapFractionToTime = (frac: number): number => {
      const target = Math.max(0, Math.min(1, frac)) * totalEnergyWeight;
      let lo = 0;
      let hi = cumWeight.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cumWeight[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      const idx = Math.max(1, lo);
      const prev = cumWeight[idx - 1];
      const curr = cumWeight[idx];
      const sub = curr > prev ? (target - prev) / (curr - prev) : 0;
      const t = (fStart + idx - 1 + sub) * stepSec;
      return Math.max(startSec, Math.min(endSec, t));
    };
  }

  const timedWords: TimedWord[] = [];
  let accW = 0;
  for (const w of rawWords) {
    const wWeight = wordSpeakWeight(w);
    const wStart = mapFractionToTime(accW / totalWordWeight);
    accW += wWeight;
    const wEnd = Math.max(wStart + 0.06, mapFractionToTime(accW / totalWordWeight));
    timedWords.push({ text: w, startSec: wStart, endSec: wEnd });
  }
  return timedWords;
}

/** Splits timed segments into energetic 3–4 word TikTok kinetic caption chunks. */
function buildTimedChunks(
  measureCtx: CanvasRenderingContext2D,
  segments: AlignedCaptionSegment[],
  userRms: number[],
  geminiRms: number[],
  totalRms: number[],
  stepSec: number,
  durationSec: number,
  maxLineWidth: number,
): TimedCaptionChunk[] {
  const chunks: TimedCaptionChunk[] = [];
  measureCtx.save();
  measureCtx.setTransform(1, 0, 0, 1, 0, 0);
  measureCtx.font = '800 62px Archivo, sans-serif';

  for (const seg of segments) {
    const speakerTrack = seg.speaker === 'ME' ? userRms : geminiRms;
    const words = buildWordTimingsForSegment(seg, speakerTrack, totalRms, stepSec, durationSec);
    if (words.length === 0) continue;

    let cursor = 0;
    while (cursor < words.length) {
      const group: TimedWord[] = [];
      let width = 0;
      while (cursor < words.length && group.length < 4) {
        const nextWord = words[cursor];
        const w = measureCtx.measureText(nextWord.text).width + (group.length > 0 ? 24 : 0);
        if (group.length > 0 && width + w > maxLineWidth) break;
        group.push(nextWord);
        width += w;
        cursor++;
      }
      if (group.length === 0) {
        group.push(words[cursor++]);
      }
      chunks.push({
        speaker: seg.speaker,
        words: group,
        startSec: group[0].startSec,
        endSec: group[group.length - 1].endSec,
      });
    }
  }

  measureCtx.restore();
  return chunks.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Fallback caption segments if multimodal audio alignment is still in flight or unavailable.
 * Guarantees BOTH speakers stay represented even if one speaker's mic was quieter than the other.
 */
export function buildFallbackSegments(
  verdict: JudgeVerdict,
  highlightClip: HighlightAudioClip | null,
  userSpans: Array<{ startSec: number; endSec: number }>,
  geminiSpans: Array<{ startSec: number; endSec: number }>,
  durationSec: number,
): AlignedCaptionSegment[] {
  const userText = verdict.spiciestExchange.userQuote?.trim() || '';
  const geminiText = verdict.spiciestExchange.geminiQuote?.trim() || '';

  if (highlightClip && highlightClip.transcriptHints.length > 0) {
    const valid: AlignedCaptionSegment[] = [];
    const sortedHints = highlightClip.transcriptHints
      .filter((h) => h.text.trim().length > 0)
      .slice()
      .sort((a, b) => a.startSec - b.startSec);

    for (const h of sortedHints) {
      const prevEnd = valid.length > 0 ? valid[valid.length - 1].endSec : 0;
      const startSec = Math.max(prevEnd, Math.max(0, h.startSec));
      const endSec = Math.min(durationSec, h.endSec);
      const dur = endSec - startSec;
      // Drop stub rows extending outside the clip so they never race past in 0.2s.
      if (dur < 0.45) continue;
      const words = h.text.trim().split(/\s+/).filter(Boolean);
      const maxWords = Math.max(1, Math.round(dur * 5.0));
      const trimmed =
        words.length > maxWords
          ? startSec < 0.25
            ? words.slice(-maxWords)
            : words.slice(0, maxWords)
          : words;
      valid.push({ speaker: h.speaker, startSec, endSec, text: trimmed.join(' ') });
    }

    if (valid.length > 0) {
      // If hints only cover the second half (e.g. >2.0s blank lead), anchor the missing opener.
      if (valid[0].startSec > 2.0) {
        const missingSpeaker: 'ME' | 'GEMINI' = valid[0].speaker === 'GEMINI' ? 'ME' : 'GEMINI';
        const missingText = missingSpeaker === 'ME' ? userText : geminiText;
        if (missingText) {
          const leadDur = Math.max(0.7, valid[0].startSec - 0.24);
          const words = missingText.split(/\s+/).filter(Boolean);
          const maxWords = Math.max(1, Math.round(leadDur * 4.5));
          valid.unshift({
            speaker: missingSpeaker,
            startSec: 0.12,
            endSec: 0.12 + leadDur,
            text: words.slice(-maxWords).join(' '),
          });
        }
      }
      return valid;
    }
  }

  const segs: AlignedCaptionSegment[] = [];
  const hasUser = Boolean(userText && userSpans.length > 0);
  const hasGemini = Boolean(geminiText && geminiSpans.length > 0);

  if (hasUser) {
    segs.push({
      speaker: 'ME',
      startSec: userSpans[0].startSec,
      endSec: Math.min(durationSec, userSpans[userSpans.length - 1].endSec),
      text: userText,
    });
  }
  if (hasGemini) {
    segs.push({
      speaker: 'GEMINI',
      startSec: geminiSpans[0].startSec,
      endSec: Math.min(durationSec, geminiSpans[geminiSpans.length - 1].endSec),
      text: geminiText,
    });
  }

  // Never drop the other speaker when only one speaker's RMS span crossed the floor.
  if (hasGemini && !hasUser && userText) {
    const gStart = geminiSpans[0].startSec;
    const gEnd = Math.min(durationSec, geminiSpans[geminiSpans.length - 1].endSec);
    if (gStart >= 1.2) {
      segs.unshift({ speaker: 'ME', startSec: 0.12, endSec: gStart - 0.12, text: userText });
    } else if (durationSec - gEnd >= 1.2) {
      segs.push({ speaker: 'ME', startSec: gEnd + 0.12, endSec: durationSec - 0.1, text: userText });
    }
  } else if (hasUser && !hasGemini && geminiText) {
    const uStart = userSpans[0].startSec;
    const uEnd = Math.min(durationSec, userSpans[userSpans.length - 1].endSec);
    if (durationSec - uEnd >= 1.2) {
      segs.push({ speaker: 'GEMINI', startSec: uEnd + 0.12, endSec: durationSec - 0.1, text: geminiText });
    } else if (uStart >= 1.2) {
      segs.unshift({ speaker: 'GEMINI', startSec: 0.12, endSec: uStart - 0.12, text: geminiText });
    }
  }

  if (segs.length > 0) {
    return segs.sort((a, b) => a.startSec - b.startSec);
  }

  // Proportional split across durationSec
  const geminiFirst = verdict.spiciestExchange.endSec < verdict.spiciestExchange.startSec;
  const raw: Array<{ speaker: 'ME' | 'GEMINI'; text: string }> = [];
  if (geminiFirst) {
    if (geminiText) raw.push({ speaker: 'GEMINI', text: geminiText });
    if (userText) raw.push({ speaker: 'ME', text: userText });
  } else {
    if (userText) raw.push({ speaker: 'ME', text: userText });
    if (geminiText) raw.push({ speaker: 'GEMINI', text: geminiText });
  }
  if (raw.length === 0) {
    return [{ speaker: 'ME', startSec: 0.1, endSec: durationSec - 0.1, text: verdict.headline }];
  }
  if (raw.length === 1) {
    return [{ ...raw[0], startSec: 0.1, endSec: durationSec - 0.1 }];
  }
  const w0 = raw[0].text.split(/\s+/).length;
  const w1 = raw[1].text.split(/\s+/).length;
  const split = Math.max(0.3, Math.min(0.7, w0 / Math.max(1, w0 + w1))) * durationSec;
  return [
    { ...raw[0], startSec: 0.12, endSec: Math.max(0.6, split - 0.08) },
    { ...raw[1], startSec: split, endSec: Math.max(split + 0.5, durationSec - 0.12) },
  ];
}

/**
 * Safety guard against alignment models occasionally skipping a quieter opening speaker:
 * if segments start >2.0s into the clip even though there is audible speech beforehand,
 * fill the leading region using the matching transcript hint or verdict quote.
 */
function ensureLeadingCoverage(
  segments: AlignedCaptionSegment[],
  verdict: JudgeVerdict,
  highlightClip: HighlightAudioClip | null,
  userSpans: Array<{ startSec: number; endSec: number }>,
  geminiSpans: Array<{ startSec: number; endSec: number }>,
  totalSpans: Array<{ startSec: number; endSec: number }>,
): AlignedCaptionSegment[] {
  if (segments.length === 0) return segments;
  const sorted = segments.slice().sort((a, b) => a.startSec - b.startSec);
  const firstStart = sorted[0].startSec;
  if (firstStart <= 2.0) return sorted;

  const missingSpeaker: 'ME' | 'GEMINI' = sorted[0].speaker === 'GEMINI' ? 'ME' : 'GEMINI';
  const candidateSpans =
    missingSpeaker === 'ME'
      ? userSpans.length > 0
        ? userSpans
        : totalSpans
      : geminiSpans.length > 0
        ? geminiSpans
        : totalSpans;
  const earlySpan = candidateSpans.find((s) => s.startSec < firstStart - 1.0);
  if (!earlySpan) return sorted;

  const hintMatch = highlightClip?.transcriptHints.find(
    (h) => h.speaker === missingSpeaker && h.text.trim().length > 0 && h.startSec < firstStart - 0.5,
  );
  const fallbackText =
    hintMatch?.text.trim() ||
    (missingSpeaker === 'ME'
      ? verdict.spiciestExchange.userQuote?.trim()
      : verdict.spiciestExchange.geminiQuote?.trim()) ||
    '';

  if (!fallbackText) return sorted;

  const leadStart = Math.max(0.08, Math.min(earlySpan.startSec, firstStart - 1.0));
  const leadEnd = Math.max(leadStart + 0.45, Math.min(firstStart - 0.1, earlySpan.endSec));
  const leadDur = leadEnd - leadStart;
  const leadWords = fallbackText.split(/\s+/).filter(Boolean);
  const maxLeadWords = Math.max(1, Math.round(leadDur * 4.8));
  const clippedText =
    leadWords.length > maxLeadWords ? leadWords.slice(-maxLeadWords).join(' ') : fallbackText;
  return [{ speaker: missingSpeaker, startSec: leadStart, endSec: leadEnd, text: clippedText }, ...sorted];
}

const alignmentCache = new Map<string, Promise<AlignedCaptionSegment[]>>();

async function requestAlignedSegments(params: {
  audioBase64: string;
  durationSec: number;
  config: RoundConfig;
  transcriptHints: HighlightAudioClip['transcriptHints'];
  userSpans: Array<{ startSec: number; endSec: number }>;
  geminiSpans: Array<{ startSec: number; endSec: number }>;
}): Promise<AlignedCaptionSegment[]> {
  if (!params.audioBase64 || params.audioBase64.length > 1_800_000) return [];

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 25_000);
  try {
    const resp = await fetch('/api/align-clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        audioBase64: params.audioBase64,
        durationSec: params.durationSec,
        topic: params.config.topic,
        userStance: params.config.userStance,
        geminiStance: params.config.geminiStance,
        judgeModel: params.config.judgeModel,
        transcriptHints: params.transcriptHints,
        userSpans: params.userSpans,
        geminiSpans: params.geminiSpans,
      }),
    });
    const contentType = resp.headers.get('content-type') || '';
    const data = (contentType.includes('application/json')
      ? await resp.json().catch(() => null)
      : null) as {
      segments?: AlignedCaptionSegment[];
    } | null;
    if (resp.ok && Array.isArray(data?.segments)) {
      return data.segments;
    }
  } catch {
    // Graceful fallback if alignment endpoint times out.
  } finally {
    window.clearTimeout(timeout);
  }
  return [];
}

/**
 * Eagerly aligns highlight audio to spoken captions in the background right when the
 * Verdict page loads (non-blocking), shared by both the live inline preview and MP4 export.
 */
export function prefetchVerdictCaptionAlignment(
  config: RoundConfig,
  highlightClip: HighlightAudioClip | null,
  decodedFallbackBuffer?: AudioBuffer | null,
): Promise<AlignedCaptionSegment[]> {
  if (!highlightClip || highlightClip.bytes.byteLength <= 44) {
    return Promise.resolve([]);
  }
  const cappedDuration = Math.max(2.0, Math.min(MAX_VIDEO_DURATION_SEC, highlightClip.durationSec));
  const stepSec = highlightClip.rmsStepSec || 0.02;
  const maxFrames = Math.ceil(cappedDuration / stepSec);
  const userSpans = extractVoicedSpans((highlightClip.userRms || []).slice(0, maxFrames), stepSec);
  const geminiSpans = extractVoicedSpans((highlightClip.geminiRms || []).slice(0, maxFrames), stepSec);
  if (
    userSpans.length === 0 &&
    geminiSpans.length === 0 &&
    highlightClip.transcriptHints.length === 0
  ) {
    return Promise.resolve([]);
  }

  const cached = alignmentCache.get(highlightClip.url);
  if (cached) return cached;

  let audioBase64 = '';
  const decoded = decodePcm16Wav(highlightClip.bytes);
  if (decoded) {
    audioBase64 = encodeAlignmentWavBase64(decoded.samples, decoded.sampleRate, cappedDuration);
  } else if (decodedFallbackBuffer) {
    audioBase64 = encodeAlignmentWavBase64(
      decodedFallbackBuffer.getChannelData(0),
      decodedFallbackBuffer.sampleRate,
      cappedDuration,
    );
  }
  if (!audioBase64) return Promise.resolve([]);

  const promise = requestAlignedSegments({
    audioBase64,
    durationSec: cappedDuration,
    config,
    transcriptHints: highlightClip.transcriptHints,
    userSpans,
    geminiSpans,
  }).then((segments) => {
    if (segments.length === 0) {
      alignmentCache.delete(highlightClip.url);
    }
    return segments;
  });

  if (alignmentCache.size >= 4) {
    const oldestKey = alignmentCache.keys().next().value;
    if (oldestKey) alignmentCache.delete(oldestKey);
  }
  alignmentCache.set(highlightClip.url, promise);
  return promise;
}

function easeOutBack(x: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const t = Math.max(0, Math.min(1, x));
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

export interface VerdictVideoRenderer {
  readonly width: number;
  readonly height: number;
  readonly durationSec: number;
  drawFrame: (
    ctx: CanvasRenderingContext2D,
    elapsedSec: number,
    options?: { idlePreview?: boolean },
  ) => void;
  setAlignedSegments: (segments: AlignedCaptionSegment[]) => void;
  rebakeStaticLayer: () => void;
}

/**
 * Shared 9:16 vertical social video renderer used identically by:
 * 1. The live interactive preview card on the Verdict page (~0ms load overhead), AND
 * 2. The downloadable MP4/WebM video exporter.
 *
 * Pre-bakes expensive static chrome (card shell, giant blurred hero title, debate box,
 * CTA footer) onto an offscreen canvas so every animation frame takes ~2–4ms.
 */
export function createVerdictVideoRenderer(params: {
  verdict: JudgeVerdict;
  config: RoundConfig;
  highlightClip: HighlightAudioClip | null;
  alignedSegments?: AlignedCaptionSegment[];
  width?: number;
  height?: number;
  durationOverrideSec?: number;
}): VerdictVideoRenderer {
  const { verdict, config, highlightClip } = params;
  const width = params.width ?? EXPORT_WIDTH;
  const height = params.height ?? EXPORT_HEIGHT;
  const scaleX = width / DESIGN_WIDTH;
  const scaleY = height / DESIGN_HEIGHT;

  const rawDuration =
    params.durationOverrideSec ??
    highlightClip?.durationSec ??
    6;
  const durationSec = Math.max(2.0, Math.min(MAX_VIDEO_DURATION_SEC, rawDuration));

  const stepSec = highlightClip?.rmsStepSec || 0.02;
  const totalRms = computeClipTotalRms(highlightClip, stepSec);
  const userRms = highlightClip?.userRms || [];
  const geminiRms = highlightClip?.geminiRms || [];
  const maxFrames = Math.ceil(durationSec / stepSec);
  const userSpans = extractVoicedSpans(userRms.slice(0, maxFrames), stepSec);
  const geminiSpans = extractVoicedSpans(geminiRms.slice(0, maxFrames), stepSec);
  const totalSpans = extractVoicedSpans(totalRms.slice(0, maxFrames), stepSec);

  let totalRmsPeak = 0.06;
  for (let i = 0; i < Math.min(totalRms.length, maxFrames); i++) {
    if (totalRms[i] > totalRmsPeak) totalRmsPeak = totalRms[i];
  }

  const cardX = 56;
  const cardY = 132;
  const cardW = DESIGN_WIDTH - cardX * 2; // 968
  const cardH = 1656;
  const padX = 58;
  const innerX = cardX + padX;
  const innerW = cardW - padX * 2; // 852
  const centerX = DESIGN_WIDTH / 2;

  const seamRatio = computeScorecardSeam(verdict.scorecard);
  const heroTitle =
    verdict.winner === 'USER'
      ? 'I BEAT GEMINI'
      : verdict.winner === 'GEMINI'
        ? 'GEMINI BEAT ME'
        : 'WE TIED GEMINI';

  const sparks = Array.from({ length: 18 }, (_, i) => ({
    x: (i * 197 + 83) % DESIGN_WIDTH,
    yBase: (i * 313 + 120) % DESIGN_HEIGHT,
    r: 2.2 + (i % 4),
    speed: 26 + (i % 5) * 14,
    isGold: i % 2 === 0,
  }));

  const staticCanvas = document.createElement('canvas');
  staticCanvas.width = width;
  staticCanvas.height = height;
  const staticCtx = staticCanvas.getContext('2d');

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');

  let stageY = 820;
  const stageBottom = cardY + cardH - 178;

  const bakeStaticLayer = () => {
    if (!staticCtx) return;
    staticCtx.setTransform(1, 0, 0, 1, 0, 0);
    staticCtx.clearRect(0, 0, width, height);
    staticCtx.scale(scaleX, scaleY);

    // Card shell + top subtle tint + seam bar
    staticCtx.save();
    drawRoundedRect(staticCtx, cardX, cardY, cardW, cardH, 38);
    staticCtx.fillStyle = COLORS.cardBg;
    staticCtx.fill();
    staticCtx.clip();

    const sheen = staticCtx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + 520);
    sheen.addColorStop(
      0,
      verdict.winner === 'USER'
        ? 'rgba(255, 201, 60, 0.14)'
        : verdict.winner === 'GEMINI'
          ? 'rgba(255, 75, 43, 0.16)'
          : 'rgba(255, 255, 255, 0.08)',
    );
    sheen.addColorStop(1, 'rgba(21, 18, 20, 0)');
    staticCtx.fillStyle = sheen;
    staticCtx.fillRect(cardX, cardY, cardW, 560);

    const seamW = Math.round(cardW * seamRatio);
    staticCtx.fillStyle = COLORS.me;
    staticCtx.fillRect(cardX, cardY, seamW, 14);
    staticCtx.fillStyle = COLORS.gemini;
    staticCtx.fillRect(cardX + seamW, cardY, cardW - seamW, 14);
    staticCtx.restore();

    // Top Brand Pill
    const pillW = 396;
    const pillH = 48;
    const pillX = centerX - pillW / 2;
    const pillY = cardY + 56;
    drawRoundedRect(staticCtx, pillX, pillY, pillW, pillH, 24);
    staticCtx.fillStyle = 'rgba(255, 255, 255, 0.06)';
    staticCtx.fill();
    staticCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    staticCtx.lineWidth = 1.5;
    staticCtx.stroke();

    staticCtx.textBaseline = 'middle';
    staticCtx.textAlign = 'center';
    staticCtx.font = '700 22px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textSecondary;
    staticCtx.fillText('THE HOT SEAT  ·  90s AI DEBATE', centerX, pillY + pillH / 2 + 1);

    // Giant Hero Header ("I BEAT GEMINI" / "GEMINI BEAT ME") — auto-fitted with generous padding.
    const pillBottom = pillY + pillH;
    const qBoxY = cardY + 324;
    const maxHeroW = innerW - 96; // >= 106px breathing room inside each card edge
    let heroFontSize = 136;
    while (heroFontSize > 56) {
      staticCtx.font = `400 ${heroFontSize}px "Bebas Neue", sans-serif`;
      if (staticCtx.measureText(heroTitle).width <= maxHeroW) break;
      heroFontSize -= 2;
    }

    staticCtx.save();
    staticCtx.textBaseline = 'middle';
    staticCtx.textAlign = 'center';
    staticCtx.font = `400 ${heroFontSize}px "Bebas Neue", sans-serif`;
    const heroCenterY = (pillBottom + qBoxY) / 2 + 4;
    const heroGrad = staticCtx.createLinearGradient(
      centerX - maxHeroW / 2,
      heroCenterY - heroFontSize * 0.5,
      centerX + maxHeroW / 2,
      heroCenterY + heroFontSize * 0.5,
    );
    if (verdict.winner === 'USER') {
      heroGrad.addColorStop(0, '#FFF0A8');
      heroGrad.addColorStop(0.5, COLORS.me);
      heroGrad.addColorStop(1, '#FF9E2C');
      staticCtx.shadowColor = 'rgba(255, 201, 60, 0.42)';
    } else if (verdict.winner === 'GEMINI') {
      heroGrad.addColorStop(0, '#FFA07A');
      heroGrad.addColorStop(0.5, COLORS.gemini);
      heroGrad.addColorStop(1, '#E02418');
      staticCtx.shadowColor = 'rgba(255, 75, 43, 0.46)';
    } else {
      heroGrad.addColorStop(0, '#FFFFFF');
      heroGrad.addColorStop(1, '#D6CEC5');
      staticCtx.shadowColor = 'rgba(255, 255, 255, 0.24)';
    }
    staticCtx.shadowBlur = 28;
    staticCtx.fillStyle = heroGrad;
    staticCtx.fillText(heroTitle, centerX, heroCenterY, maxHeroW);
    staticCtx.restore();

    // Prominent Debate Question Box
    staticCtx.font = '800 54px Archivo, sans-serif';
    const topicLines = wrapTextLines(staticCtx, `“${config.topic}”`, innerW - 80, 2);
    staticCtx.font = '600 28px Archivo, sans-serif';
    const headlineLine = truncateSingleLine(staticCtx, verdict.headline, innerW - 72);

    const qBoxH = topicLines.length > 1 ? 248 : 196;
    drawRoundedRect(staticCtx, innerX, qBoxY, innerW, qBoxH, 24);
    staticCtx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    staticCtx.fill();
    staticCtx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
    staticCtx.lineWidth = 2;
    staticCtx.stroke();

    staticCtx.textAlign = 'center';
    staticCtx.textBaseline = 'alphabetic';
    staticCtx.font = '700 20px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textMuted;
    staticCtx.fillText('THE DEBATE', centerX, qBoxY + 46);

    staticCtx.font = '800 54px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textPrimary;
    topicLines.forEach((line, idx) => {
      staticCtx.fillText(line, centerX, qBoxY + 114 + idx * 64);
    });

    staticCtx.font = '600 26px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textSecondary;
    staticCtx.fillText(headlineLine, centerX, qBoxY + qBoxH - 28);

    stageY = qBoxY + qBoxH + 38;

    // Bottom Viral CTA + Judge Attribution
    staticCtx.textBaseline = 'alphabetic';
    staticCtx.textAlign = 'center';
    staticCtx.font = '800 36px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textPrimary;
    staticCtx.fillText('Think you can beat Gemini?', centerX, cardY + cardH - 96);

    staticCtx.font = '600 22px Archivo, sans-serif';
    staticCtx.fillStyle = COLORS.textMuted;
    staticCtx.fillText(
      `Gemini Live  ·  Judged by ${JUDGE_MODEL_LABEL}  ·  ${formatClock(durationSec)} clip`,
      centerX,
      cardY + cardH - 46,
    );
  };

  let currentAligned: AlignedCaptionSegment[] = params.alignedSegments ?? [];
  let timedChunks: TimedCaptionChunk[] = [];

  const rebuildChunks = () => {
    const resolved =
      currentAligned.length > 0
        ? ensureLeadingCoverage(
            currentAligned,
            verdict,
            highlightClip,
            userSpans,
            geminiSpans,
            totalSpans,
          )
        : buildFallbackSegments(verdict, highlightClip, userSpans, geminiSpans, durationSec);

    if (measureCtx) {
      timedChunks = buildTimedChunks(
        measureCtx,
        resolved,
        userRms,
        geminiRms,
        totalRms,
        stepSec,
        durationSec,
        innerW - 110,
      );
    }
  };

  bakeStaticLayer();
  rebuildChunks();

  const barCount = 28;

  const drawFrame = (
    ctx: CanvasRenderingContext2D,
    rawElapsedSec: number,
    options?: { idlePreview?: boolean },
  ) => {
    const idlePreview = Boolean(options?.idlePreview);
    const audioElapsed = Math.max(0, Math.min(durationSec, rawElapsedSec));
    const progress = durationSec > 0 ? Math.max(0, Math.min(1, audioElapsed / durationSec)) : 0;

    // Select active caption chunk cleanly:
    // - Never leave the card blank at idle preview (t = 0) or during a brief pre-speech lead-in.
    let activeChunkIdx = -1;
    let isPreRollCue = false;

    if (idlePreview && timedChunks.length > 0) {
      activeChunkIdx = 0;
    } else {
      for (let i = 0; i < timedChunks.length; i++) {
        const ch = timedChunks[i];
        if (audioElapsed >= ch.startSec && audioElapsed <= ch.endSec + 0.14) {
          activeChunkIdx = i;
        }
      }
      if (activeChunkIdx === -1) {
        for (let i = timedChunks.length - 1; i >= 0; i--) {
          if (audioElapsed > timedChunks[i].endSec && audioElapsed - timedChunks[i].endSec <= 0.65) {
            activeChunkIdx = i;
            break;
          }
        }
      }
      // Show queued opening chunk (softly dimmed) before speech begins so the stage is alive from frame 0.
      if (activeChunkIdx === -1 && timedChunks.length > 0 && audioElapsed < timedChunks[0].startSec) {
        activeChunkIdx = 0;
        isPreRollCue = true;
      }
      // Between distant turns, gently queue the next upcoming chunk when within 0.8s.
      if (activeChunkIdx === -1 && timedChunks.length > 0) {
        const upcomingIdx = timedChunks.findIndex(
          (ch) => ch.startSec > audioElapsed && ch.startSec - audioElapsed <= 0.85,
        );
        if (upcomingIdx >= 0) {
          activeChunkIdx = upcomingIdx;
          isPreRollCue = true;
        }
      }
    }

    const activeChunk = activeChunkIdx >= 0 ? timedChunks[activeChunkIdx] : null;
    const nextChunk =
      activeChunkIdx >= 0 &&
      activeChunkIdx + 1 < timedChunks.length &&
      timedChunks[activeChunkIdx + 1].speaker === activeChunk?.speaker
        ? timedChunks[activeChunkIdx + 1]
        : null;

    const activeSpeaker: 'ME' | 'GEMINI' =
      activeChunk?.speaker ?? timedChunks[0]?.speaker ?? 'ME';
    const isMeSpeaking = activeSpeaker === 'ME';
    const speakerColor = isMeSpeaking ? COLORS.me : COLORS.gemini;
    const speakerBright = isMeSpeaking ? COLORS.meBright : COLORS.geminiBright;
    const speakerInk = isMeSpeaking ? COLORS.meInk : COLORS.geminiInk;

    ctx.save();
    ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);

    // 1. Dynamic studio backdrop gradient + corner glows + rising sparks
    const bgGrad = ctx.createLinearGradient(0, 0, 0, DESIGN_HEIGHT);
    bgGrad.addColorStop(0, COLORS.backdropTop);
    bgGrad.addColorStop(1, COLORS.backdropBottom);
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, DESIGN_WIDTH, DESIGN_HEIGHT);

    const animT = idlePreview ? 0.6 : audioElapsed;
    const meGlowAlpha = (isMeSpeaking ? 0.28 : 0.1) + 0.04 * Math.sin(animT * 3.1);
    const gemGlowAlpha = (!isMeSpeaking ? 0.3 : 0.11) + 0.04 * Math.cos(animT * 2.9);

    const g1 = ctx.createRadialGradient(140, 260, 40, 140, 260, 740);
    g1.addColorStop(0, `rgba(255, 201, 60, ${meGlowAlpha.toFixed(3)})`);
    g1.addColorStop(1, 'rgba(255, 201, 60, 0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, DESIGN_WIDTH, DESIGN_HEIGHT);

    const g2 = ctx.createRadialGradient(
      DESIGN_WIDTH - 140,
      DESIGN_HEIGHT - 340,
      40,
      DESIGN_WIDTH - 140,
      DESIGN_HEIGHT - 340,
      780,
    );
    g2.addColorStop(0, `rgba(255, 75, 43, ${gemGlowAlpha.toFixed(3)})`);
    g2.addColorStop(1, 'rgba(255, 75, 43, 0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, DESIGN_WIDTH, DESIGN_HEIGHT);

    for (const s of sparks) {
      const y = (s.yBase - animT * s.speed + DESIGN_HEIGHT * 4) % DESIGN_HEIGHT;
      const x = s.x + Math.sin(animT * 1.4 + s.r) * 14;
      ctx.beginPath();
      ctx.arc(x, y, s.r, 0, Math.PI * 2);
      ctx.fillStyle = s.isGold ? 'rgba(255, 201, 60, 0.24)' : 'rgba(255, 75, 43, 0.24)';
      ctx.fill();
    }

    // 2. Blit pre-baked static card chrome (1 fast drawImage instead of heavy per-frame blurs)
    ctx.drawImage(staticCanvas, 0, 0, DESIGN_WIDTH, DESIGN_HEIGHT);

    // Reactive outer border glow
    const borderGrad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + cardH);
    borderGrad.addColorStop(0, isMeSpeaking ? 'rgba(255, 201, 60, 0.72)' : 'rgba(255, 201, 60, 0.28)');
    borderGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.14)');
    borderGrad.addColorStop(1, !isMeSpeaking ? 'rgba(255, 75, 43, 0.76)' : 'rgba(255, 75, 43, 0.3)');
    drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 38);
    ctx.strokeStyle = borderGrad;
    ctx.lineWidth = 3;
    ctx.stroke();

    // 3. Audio-Synced TikTok Kinetic Captions Stage
    const stageH = stageBottom - stageY;
    drawRoundedRect(ctx, innerX, stageY, innerW, stageH, 28);
    ctx.fillStyle = COLORS.cardStage;
    ctx.fill();
    ctx.strokeStyle = isMeSpeaking
      ? 'rgba(255, 201, 60, 0.45)'
      : 'rgba(255, 75, 43, 0.48)';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.save();
    drawRoundedRect(ctx, innerX, stageY, innerW, stageH, 28);
    ctx.clip();
    const innerGlow = ctx.createRadialGradient(
      centerX,
      stageY + stageH * 0.42,
      20,
      centerX,
      stageY + stageH * 0.42,
      420,
    );
    innerGlow.addColorStop(
      0,
      isMeSpeaking ? 'rgba(255, 201, 60, 0.14)' : 'rgba(255, 75, 43, 0.16)',
    );
    innerGlow.addColorStop(1, 'rgba(29, 24, 27, 0)');
    ctx.fillStyle = innerGlow;
    ctx.fillRect(innerX, stageY, innerW, stageH);
    ctx.restore();

    if (activeChunk) {
      let turnStartSec = activeChunk.startSec;
      for (let i = activeChunkIdx - 1; i >= 0; i--) {
        if (timedChunks[i].speaker === activeChunk.speaker) {
          turnStartSec = timedChunks[i].startSec;
        } else {
          break;
        }
      }
      const badgeScale =
        idlePreview || isPreRollCue
          ? 1
          : easeOutBack(Math.min(1, Math.max(0, audioElapsed - turnStartSec) / 0.22));
      const badgeW = isMeSpeaking ? 186 : 254;
      const badgeH = 56;
      const badgeCy = stageY + 72;

      ctx.save();
      ctx.translate(centerX, badgeCy);
      ctx.scale(badgeScale, badgeScale);
      if (isPreRollCue) ctx.globalAlpha = 0.72;
      drawRoundedRect(ctx, -badgeW / 2, -badgeH / 2, badgeW, badgeH, 28);
      ctx.fillStyle = speakerColor;
      ctx.fill();

      ctx.font = '400 34px "Bebas Neue", sans-serif';
      ctx.fillStyle = speakerInk;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(isMeSpeaking ? '●  ME' : '●  GEMINI', 0, 2);
      ctx.restore();

      const chunkAge = Math.max(0, audioElapsed - activeChunk.startSec);
      const chunkSlideY =
        idlePreview || isPreRollCue ? 0 : (1 - Math.min(1, chunkAge / 0.12)) * 20;
      const chunkOpacity = idlePreview
        ? 1
        : isPreRollCue
          ? 0.62
          : Math.min(1, 0.18 + (chunkAge / 0.08) * 0.82);

      let activeWordIdx = -1;
      if (idlePreview) {
        activeWordIdx = 0;
      } else if (!isPreRollCue) {
        for (let wIdx = 0; wIdx < activeChunk.words.length; wIdx++) {
          if (audioElapsed >= activeChunk.words[wIdx].startSec) {
            activeWordIdx = wIdx;
          }
        }
      }

      ctx.save();
      ctx.globalAlpha = chunkOpacity;
      ctx.font = '800 62px Archivo, sans-serif';
      ctx.textBaseline = 'middle';
      const wordGap = 24;
      const wordMetrics = activeChunk.words.map((w) => ctx.measureText(w.text).width);
      const totalLineW =
        wordMetrics.reduce((a, b) => a + b, 0) + wordGap * (activeChunk.words.length - 1);

      let cursorX = centerX - totalLineW / 2;
      const activeLineY = stageY + stageH * 0.44 + chunkSlideY;

      activeChunk.words.forEach((wordObj, localIdx) => {
        const wWidth = wordMetrics[localIdx];
        const wCenterX = cursorX + wWidth / 2;
        const isCurrent = idlePreview
          ? localIdx === 0
          : !isPreRollCue &&
            localIdx === activeWordIdx &&
            audioElapsed <= wordObj.endSec + 0.14;
        const isSpoken =
          !idlePreview &&
          !isPreRollCue &&
          (localIdx < activeWordIdx || (localIdx === activeWordIdx && !isCurrent));

        ctx.save();
        ctx.translate(wCenterX, activeLineY);
        if (isCurrent) {
          const wAge = idlePreview ? 0.08 : Math.max(0, audioElapsed - wordObj.startSec);
          const popScale = idlePreview
            ? 1.05
            : 1 + 0.12 * Math.sin(Math.min(1, wAge / 0.16) * Math.PI);
          ctx.scale(popScale, popScale);
          const padW = 16;
          const padH = 12;
          drawRoundedRect(
            ctx,
            -wWidth / 2 - padW,
            -38 - padH / 2,
            wWidth + padW * 2,
            76 + padH,
            16,
          );
          ctx.fillStyle = speakerColor;
          ctx.fill();

          ctx.fillStyle = speakerInk;
          ctx.textAlign = 'center';
          ctx.fillText(wordObj.text, 0, 2);
        } else {
          ctx.fillStyle = isSpoken ? COLORS.textPrimary : 'rgba(214, 206, 197, 0.48)';
          ctx.textAlign = 'center';
          ctx.fillText(wordObj.text, 0, 2);
        }
        ctx.restore();

        cursorX += wWidth + wordGap;
      });

      if (nextChunk) {
        ctx.font = '700 34px Archivo, sans-serif';
        ctx.fillStyle = 'rgba(214, 206, 197, 0.36)';
        ctx.textAlign = 'center';
        ctx.fillText(
          nextChunk.words.map((w) => w.text).join(' '),
          centerX,
          activeLineY + 96,
        );
      }
      ctx.restore();
    } else {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '800 32px Archivo, sans-serif';
      ctx.fillStyle = 'rgba(214, 206, 197, 0.5)';
      ctx.fillText('SPICIEST EXCHANGE', centerX, stageY + stageH * 0.42);
    }

    // 4. Deterministic RMS-Driven Equalizer Bars (identical in inline preview, scrubbing & MP4!)
    const eqX = innerX + 52;
    const eqW = innerW - 104;
    const eqBaseY = stageBottom - 76;
    const eqGap = 10;
    const eqBarW = (eqW - eqGap * (barCount - 1)) / barCount;
    const eqMaxH = 74;
    const centerFrame = Math.floor(audioElapsed / stepSec);

    for (let i = 0; i < barCount; i++) {
      const distFromCenter = Math.abs(i - (barCount - 1) / 2) / ((barCount - 1) / 2);
      const envelopeShape = 1 - distFromCenter * 0.52;

      let amp = 0;
      if (idlePreview) {
        amp = (0.24 + 0.58 * Math.abs(Math.sin(i * 0.62 + 0.9))) * envelopeShape;
      } else if (totalRms.length > 0) {
        const frameOffset = Math.round((i - barCount / 2) * 0.45);
        const fIdx = Math.max(0, Math.min(totalRms.length - 1, centerFrame + frameOffset));
        const rawEnergy = Math.min(1, (totalRms[fIdx] || 0) / totalRmsPeak);
        const harmonic = 0.55 + 0.45 * Math.abs(Math.sin(audioElapsed * 9.5 + i * 0.85));
        amp = Math.pow(rawEnergy, 0.68) * harmonic * envelopeShape;
      }
      const idleWave = (0.1 + 0.08 * Math.abs(Math.sin(animT * 5.2 + i * 0.55))) * envelopeShape;
      const barH = Math.max(8, Math.round(Math.max(amp, idleWave) * eqMaxH));
      const bx = eqX + i * (eqBarW + eqGap);
      ctx.fillStyle =
        idlePreview || i / barCount <= progress
          ? speakerBright
          : 'rgba(255, 255, 255, 0.16)';
      drawRoundedRect(ctx, bx, eqBaseY - barH / 2, eqBarW, barH, eqBarW / 2);
      ctx.fill();
    }

    const trackY = stageBottom - 26;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    drawRoundedRect(ctx, eqX, trackY, eqW, 6, 3);
    ctx.fill();
    ctx.fillStyle = speakerColor;
    drawRoundedRect(ctx, eqX, trackY, Math.max(8, eqW * (idlePreview ? 0.18 : progress)), 6, 3);
    ctx.fill();

    ctx.restore();
  };

  return {
    width,
    height,
    durationSec,
    drawFrame,
    setAlignedSegments(segments: AlignedCaptionSegment[]) {
      currentAligned = segments;
      rebuildChunks();
    },
    rebakeStaticLayer() {
      bakeStaticLayer();
      rebuildChunks();
    },
  };
}

/**
 * Exports the exact 9:16 social-media vertical video shown in the inline preview
 * (MP4 when supported, otherwise WebM).
 *
 * Uses a fresh AudioContext started after alignment completes, a zero-gain sink so
 * AudioContext.currentTime never stalls, explicit 30fps captureStream(0).requestFrame()
 * ticks driven by setInterval (immune to rAF tab throttling), and pre-baked static layers.
 */
export async function downloadVerdictVideoMp4(
  verdict: JudgeVerdict,
  config: RoundConfig,
  highlightClip: HighlightAudioClip | null,
  onProgress?: (ratio: number, phase?: 'syncing' | 'rendering') => void,
  preAlignedSegments?: AlignedCaptionSegment[],
  signal?: AbortSignal,
): Promise<{ ext: 'mp4' | 'webm' }> {
  // Instantiate and unlock AudioContext synchronously during the user click gesture
  // BEFORE awaiting fonts or network alignment so autoplay policy never suspends it.
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx();
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }

  let videoStream: MediaStream | null = null;
  let dest: MediaStreamAudioDestinationNode | null = null;
  let source: AudioBufferSourceNode | null = null;
  let silentSink: GainNode | null = null;

  try {
    await ensureVerdictFontsLoaded();
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
    const { mimeType, ext } = pickVideoMimeType();

    // Step 1: Finish caption alignment before starting MediaRecorder.
    onProgress?.(0.05, 'syncing');
    let alignedSegments: AlignedCaptionSegment[] = preAlignedSegments ?? [];
    if (alignedSegments.length === 0 && highlightClip && highlightClip.bytes.byteLength > 44) {
      alignedSegments = await prefetchVerdictCaptionAlignment(config, highlightClip);
    }
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');

    if (audioCtx.state === 'suspended') {
      await Promise.race([
        audioCtx.resume().catch(() => {}),
        new Promise<void>((r) => window.setTimeout(r, 400)),
      ]);
    }

    // Step 2: Decode highlight audio clip (or synthesize silence padded to durationSec)
    let decodedBuffer: AudioBuffer | null = null;
    if (highlightClip && highlightClip.bytes.byteLength > 44) {
      try {
        const copy = highlightClip.bytes.slice().buffer;
        decodedBuffer = await audioCtx.decodeAudioData(copy);
      } catch {
        decodedBuffer = null;
      }
    }
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');

    const durationSec = decodedBuffer
      ? Math.max(2.0, Math.min(MAX_VIDEO_DURATION_SEC, decodedBuffer.duration))
      : Math.max(2.0, Math.min(MAX_VIDEO_DURATION_SEC, highlightClip?.durationSec ?? 6));

    if (!decodedBuffer) {
      decodedBuffer = audioCtx.createBuffer(
        1,
        Math.round(audioCtx.sampleRate * durationSec),
        audioCtx.sampleRate,
      );
    } else if (decodedBuffer.duration < durationSec - 0.05) {
      const padded = audioCtx.createBuffer(
        decodedBuffer.numberOfChannels,
        Math.ceil(decodedBuffer.sampleRate * durationSec),
        decodedBuffer.sampleRate,
      );
      for (let ch = 0; ch < decodedBuffer.numberOfChannels; ch++) {
        padded.getChannelData(ch).set(decodedBuffer.getChannelData(ch));
      }
      decodedBuffer = padded;
    }

    dest = audioCtx.createMediaStreamDestination();
    source = audioCtx.createBufferSource();
    source.buffer = decodedBuffer;
    source.connect(dest);

    // Silent sink keeps AudioContext's hardware render clock running smoothly from sample 0.
    silentSink = audioCtx.createGain();
    silentSink.gain.value = 0;
    source.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    // Step 3: Render via the exact same shared 9:16 renderer used in the inline preview
    const canvas = document.createElement('canvas');
    canvas.width = EXPORT_WIDTH;
    canvas.height = EXPORT_HEIGHT;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D context unavailable.');

    const renderer = createVerdictVideoRenderer({
      verdict,
      config,
      highlightClip,
      alignedSegments,
      width: EXPORT_WIDTH,
      height: EXPORT_HEIGHT,
      durationOverrideSec: durationSec,
    });

    // Paint frame 0 immediately so the canvas surface is initialized before captureStream.
    renderer.drawFrame(ctx, 0);

    const supportsManualFrame =
      typeof HTMLCanvasElement.prototype.captureStream === 'function';
    if (!supportsManualFrame) {
      throw new Error('Canvas video capture is not supported in this browser.');
    }

    videoStream = canvas.captureStream(0);
    let videoTrack = videoStream.getVideoTracks()[0] as
      | (MediaStreamTrack & { requestFrame?: () => void })
      | undefined;
    const manualRequestFrame = typeof videoTrack?.requestFrame === 'function';
    if (!manualRequestFrame) {
      for (const t of videoStream.getTracks()) t.stop();
      videoStream = canvas.captureStream(30);
      videoTrack = videoStream.getVideoTracks()[0] as
        | (MediaStreamTrack & { requestFrame?: () => void })
        | undefined;
    }

    const pushFrame = () => {
      if (manualRequestFrame && videoTrack?.readyState === 'live') {
        try {
          videoTrack.requestFrame?.();
        } catch {
          // Ignore transient track state errors during teardown.
        }
      }
    };

    const combinedStream = new MediaStream([
      ...videoStream.getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);

    const chunks: BlobPart[] = [];
    const recorderOptions: MediaRecorderOptions = mimeType
      ? { mimeType, videoBitsPerSecond: 3_800_000, audioBitsPerSecond: 128_000 }
      : { videoBitsPerSecond: 3_800_000 };
    const recorder = new MediaRecorder(combinedStream, recorderOptions);
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    onProgress?.(0.08, 'rendering');

    const activeSource = source;
    const blob = await new Promise<Blob>((resolve, reject) => {
      let intervalId = 0;
      let endTimerId = 0;
      let finished = false;
      const leadInSec = 0.05;
      const baseAudioTime = audioCtx.currentTime;
      const audioStartAt = baseAudioTime + leadInSec;
      const wallStartMs = performance.now();

      const finish = (aborted = false) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', onAbort);
        if (intervalId) window.clearInterval(intervalId);
        if (endTimerId) window.clearTimeout(endTimerId);
        if (!aborted) {
          try {
            renderer.drawFrame(ctx, durationSec);
            pushFrame();
          } catch {
            // Ignore final paint errors.
          }
        }
        try {
          activeSource.stop();
        } catch {
          // Already stopped.
        }
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      };

      const onAbort = () => {
        finish(true);
        reject(new DOMException('Export cancelled.', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      recorder.onerror = () => {
        finish(true);
        reject(new Error('Failed to record highlight video.'));
      };

      recorder.onstop = () => {
        if (signal?.aborted) {
          reject(new DOMException('Export cancelled.', 'AbortError'));
          return;
        }
        if (chunks.length === 0) {
          reject(new Error('No video data captured. Try again.'));
          return;
        }
        onProgress?.(1, 'rendering');
        const finalType = mimeType || (ext === 'mp4' ? 'video/mp4' : 'video/webm');
        resolve(new Blob(chunks, { type: finalType }));
      };

      const tick = () => {
        if (finished) return;
        const wallElapsedSec = (performance.now() - wallStartMs) / 1000;
        const ctxAdvancedSec = audioCtx.currentTime - baseAudioTime;
        // Prefer hardware AudioContext clock; automatically fall back to monotonic wall clock
        // if an iframe/device ever suspends audioCtx.currentTime so frames never stay frozen.
        const elapsedSec =
          wallElapsedSec > 0.25 && ctxAdvancedSec < 0.02
            ? Math.max(0, wallElapsedSec - leadInSec)
            : Math.max(0, audioCtx.currentTime - audioStartAt);

        renderer.drawFrame(ctx, Math.min(durationSec, elapsedSec));
        pushFrame();
        onProgress?.(0.08 + Math.min(0.9, (elapsedSec / durationSec) * 0.9), 'rendering');

        if (elapsedSec >= durationSec + 0.06 || wallElapsedSec >= durationSec + 2.0) {
          finish();
        }
      };

      recorder.start(100);
      renderer.drawFrame(ctx, 0);
      pushFrame();

      activeSource.start(audioStartAt, 0, durationSec);
      activeSource.onended = () => {
        endTimerId = window.setTimeout(() => finish(), 80);
      };

      intervalId = window.setInterval(tick, 33);
    });

    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = verdictVideoFilename(config.topic, ext);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { ext };
  } finally {
    if (videoStream) {
      for (const track of videoStream.getTracks()) track.stop();
    }
    if (dest) {
      for (const track of dest.stream.getTracks()) track.stop();
    }
    try {
      source?.disconnect();
      silentSink?.disconnect();
    } catch {
      // Ignore teardown errors.
    }
    void audioCtx.close().catch(() => {});
  }
}
