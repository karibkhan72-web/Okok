/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
export const DEFAULT_RECORD_RATE: number;
export const MAX_RECORD_SECONDS: number;
export const RMS_STEP_SEC: number;

export function resampleFloat32(
  input: Float32Array,
  srcRate: number,
  dstRate: number,
): Float32Array;

export class TimelineAudioBuffer {
  sampleRate: number;
  maxSamples: number;
  buffer: Float32Array;
  length: number;
  rmsStepSec: number;
  userRms: Float32Array;
  geminiRms: Float32Array;
  constructor(sampleRate?: number, maxSeconds?: number);
  mix(
    offsetSec: number,
    samples: Float32Array,
    sourceSampleRate?: number,
    gain?: number,
    channel?: 'user' | 'gemini' | 'mixed',
  ): void;
  readonly durationSec: number;
  sliceWav(
    startSec: number,
    endSec: number,
    padSec?: number,
  ): {
    wavBytes: Uint8Array;
    clipStartSec: number;
    clipEndSec: number;
    durationSec: number;
    rmsStepSec: number;
    userRms: number[];
    geminiRms: number[];
  };
  clearAfter(offsetSec: number): void;
  clear(): void;
}

export function encodeWav(samples: Float32Array, sampleRate?: number): Uint8Array;
export function createSyntheticPreviewWav(
  durationSec?: number,
  sampleRate?: number,
): Uint8Array;
