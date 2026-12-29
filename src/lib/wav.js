/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// Pure in-memory dual-channel PCM timeline mixer, 50Hz per-speaker RMS tracker,
// and 16-bit mono WAV encoder/slicer.

export const DEFAULT_RECORD_RATE = 24000;
export const MAX_RECORD_SECONDS = 210;
export const RMS_STEP_SEC = 0.02; // 50 Hz ground-truth per-speaker voice activity envelope

/**
 * Linearly resamples a Float32 PCM buffer from srcRate to dstRate.
 * @param {Float32Array} input
 * @param {number} srcRate
 * @param {number} dstRate
 * @returns {Float32Array}
 */
export function resampleFloat32(input, srcRate, dstRate) {
  if (!input || input.length === 0) return new Float32Array(0);
  if (srcRate === dstRate) return input;
  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)];
    const s1 = input[Math.min(idx + 1, input.length - 1)];
    output[i] = s0 + (s1 - s0) * frac;
  }
  return output;
}

/**
 * In-memory timeline buffer mixing both user mic and Gemini playback by round timestamp,
 * while recording separate 50Hz RMS envelopes for ground-truth speaker caption sync.
 */
export class TimelineAudioBuffer {
  /**
   * @param {number} [sampleRate]
   * @param {number} [maxSeconds]
   */
  constructor(sampleRate = DEFAULT_RECORD_RATE, maxSeconds = MAX_RECORD_SECONDS) {
    this.sampleRate = sampleRate;
    this.maxSamples = Math.floor(sampleRate * maxSeconds);
    this.buffer = new Float32Array(this.maxSamples);
    this.length = 0;

    this.rmsStepSec = RMS_STEP_SEC;
    this.rmsFrameSamples = Math.max(1, Math.round(sampleRate * RMS_STEP_SEC));
    const maxFrames = Math.ceil(this.maxSamples / this.rmsFrameSamples);
    this.userRms = new Float32Array(maxFrames);
    this.geminiRms = new Float32Array(maxFrames);
  }

  /**
   * Mixes Float32 samples into the timeline starting at offsetSec and updates the
   * per-speaker 50Hz RMS track when channel is 'user' or 'gemini'.
   * @param {number} offsetSec
   * @param {Float32Array} samples
   * @param {number} [sourceSampleRate]
   * @param {number} [gain]
   * @param {'user' | 'gemini' | 'mixed'} [channel]
   */
  mix(offsetSec, samples, sourceSampleRate = this.sampleRate, gain = 1, channel = 'mixed') {
    if (!samples || samples.length === 0) return;
    const resampled = sourceSampleRate === this.sampleRate
      ? samples
      : resampleFloat32(samples, sourceSampleRate, this.sampleRate);
    const startIdx = Math.max(0, Math.floor(offsetSec * this.sampleRate));
    if (startIdx >= this.maxSamples) return;
    const endIdx = Math.min(this.maxSamples, startIdx + resampled.length);

    const track =
      channel === 'user'
        ? this.userRms
        : channel === 'gemini'
          ? this.geminiRms
          : null;

    let frameIdx = Math.floor(startIdx / this.rmsFrameSamples);
    let frameSumSq = 0;
    let frameCount = 0;

    for (let i = startIdx, j = 0; i < endIdx; i++, j++) {
      const scaled = resampled[j] * gain;
      this.buffer[i] += scaled;

      if (track) {
        const curFrame = Math.floor(i / this.rmsFrameSamples);
        if (curFrame !== frameIdx) {
          if (frameCount > 0 && frameIdx < track.length) {
            const rms = Math.sqrt(frameSumSq / frameCount);
            if (rms > track[frameIdx]) track[frameIdx] = rms;
          }
          frameIdx = curFrame;
          frameSumSq = 0;
          frameCount = 0;
        }
        frameSumSq += scaled * scaled;
        frameCount++;
      }
    }

    if (track && frameCount > 0 && frameIdx < track.length) {
      const rms = Math.sqrt(frameSumSq / frameCount);
      if (rms > track[frameIdx]) track[frameIdx] = rms;
    }

    if (endIdx > this.length) this.length = endIdx;
  }

  /** @returns {number} */
  get durationSec() {
    return this.length / this.sampleRate;
  }

  /**
   * Slices a time window [startSec - padSec, endSec + padSec], gently trims
   * leading/trailing dead silence so captions and audio start crisp, and encodes WAV.
   * @param {number} startSec
   * @param {number} endSec
   * @param {number} [padSec]
   */
  sliceWav(startSec, endSec, padSec = 0.75) {
    const totalSec = this.durationSec;
    if (this.length === 0 || totalSec <= 0) {
      return {
        wavBytes: encodeWav(new Float32Array(0), this.sampleRate),
        clipStartSec: 0,
        clipEndSec: 0,
        durationSec: 0,
        rmsStepSec: this.rmsStepSec,
        userRms: [],
        geminiRms: [],
      };
    }

    const safeStart = Math.max(0, Math.min(totalSec, Number(startSec) || 0));
    const safeEnd = Math.max(safeStart, Math.min(totalSec, Number(endSec) || safeStart + 6));
    let clipStartSec = Math.max(0, safeStart - padSec);
    let clipEndSec = Math.min(totalSec, Math.max(clipStartSec + 1.5, safeEnd + padSec));

    // Gently trim excessive dead silence at the very beginning/end while keeping natural breath room.
    // Use an adaptive threshold per channel so quiet laptop mics are never mistaken for silence.
    const startFrame = Math.max(0, Math.floor(clipStartSec / this.rmsStepSec));
    const endFrame = Math.min(
      this.userRms.length,
      Math.ceil(clipEndSec / this.rmsStepSec),
    );
    let userPeak = 0;
    let gemPeak = 0;
    for (let f = startFrame; f < endFrame; f++) {
      if (this.userRms[f] > userPeak) userPeak = this.userRms[f];
      if (this.geminiRms[f] > gemPeak) gemPeak = this.geminiRms[f];
    }
    const userThresh = userPeak >= 0.004 ? Math.max(0.004, Math.min(0.018, userPeak * 0.14)) : 1;
    const gemThresh = gemPeak >= 0.004 ? Math.max(0.004, Math.min(0.018, gemPeak * 0.14)) : 1;
    let firstVoiced = -1;
    let lastVoiced = -1;
    for (let f = startFrame; f < endFrame; f++) {
      if (this.userRms[f] >= userThresh || this.geminiRms[f] >= gemThresh) {
        if (firstVoiced === -1) firstVoiced = f;
        lastVoiced = f;
      }
    }
    if (firstVoiced !== -1 && lastVoiced > firstVoiced) {
      const voicedStartSec = Math.max(clipStartSec, firstVoiced * this.rmsStepSec - 0.14);
      const voicedEndSec = Math.min(clipEndSec, (lastVoiced + 1) * this.rmsStepSec + 0.28);
      if (voicedEndSec - voicedStartSec >= 1.5) {
        clipStartSec = voicedStartSec;
        clipEndSec = voicedEndSec;
      }
    }

    const startSample = Math.max(0, Math.floor(clipStartSec * this.sampleRate));
    const endSample = Math.min(this.length, Math.ceil(clipEndSec * this.sampleRate));
    const slice = this.buffer.subarray(startSample, endSample);
    const wavBytes = encodeWav(slice, this.sampleRate);

    const outStartFrame = Math.max(0, Math.floor(clipStartSec / this.rmsStepSec));
    const outEndFrame = Math.min(
      this.userRms.length,
      Math.max(outStartFrame + 1, Math.ceil(clipEndSec / this.rmsStepSec)),
    );

    return {
      wavBytes,
      clipStartSec,
      clipEndSec,
      durationSec: slice.length / this.sampleRate,
      rmsStepSec: this.rmsStepSec,
      userRms: Array.from(this.userRms.subarray(outStartFrame, outEndFrame)),
      geminiRms: Array.from(this.geminiRms.subarray(outStartFrame, outEndFrame)),
    };
  }

  /**
   * Erases future scheduled samples past offsetSec (used on barge-in so interrupted,
   * unplayed Gemini audio never ghosts into the highlight WAV or RMS track).
   * @param {number} offsetSec
   */
  clearAfter(offsetSec) {
    const cutSample = Math.max(0, Math.min(this.length, Math.floor(offsetSec * this.sampleRate)));
    if (cutSample < this.length) {
      this.buffer.fill(0, cutSample, this.length);
      this.length = cutSample;
    }
    const cutFrame = Math.max(0, Math.min(this.geminiRms.length, Math.floor(offsetSec / this.rmsStepSec)));
    if (cutFrame < this.geminiRms.length) {
      this.geminiRms.fill(0, cutFrame);
    }
  }

  clear() {
    this.buffer.fill(0);
    this.userRms.fill(0);
    this.geminiRms.fill(0);
    this.length = 0;
  }
}

/**
 * Encodes Float32 mono audio [-1, 1] into a standard 44-byte header 16-bit PCM WAV.
 * @param {Float32Array} samples
 * @param {number} [sampleRate]
 * @returns {Uint8Array}
 */
export function encodeWav(samples, sampleRate = DEFAULT_RECORD_RATE) {
  const numSamples = samples.length;
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM format chunk size
  view.setUint16(20, 1, true); // PCM = 1
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/**
 * Generates a short synthetic studio tone WAV for QA preview verification.
 * @param {number} [durationSec]
 * @param {number} [sampleRate]
 * @returns {Uint8Array}
 */
export function createSyntheticPreviewWav(durationSec = 9, sampleRate = DEFAULT_RECORD_RATE) {
  const totalSamples = Math.floor(durationSec * sampleRate);
  const data = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.08) * Math.min(1, (durationSec - t) / 0.25);
    const pulse = 0.55 + 0.45 * Math.sin(2 * Math.PI * 1.6 * t);
    const base = Math.sin(2 * Math.PI * 220 * t) * 0.14 + Math.sin(2 * Math.PI * 330 * t) * 0.09;
    data[i] = base * env * pulse;
  }
  return encodeWav(data, sampleRate);
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {string} str
 */
function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}
