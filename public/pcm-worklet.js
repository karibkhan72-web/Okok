/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// AudioWorkletProcessor that captures microphone audio, resamples cleanly to
// 16kHz mono signed 16-bit PCM little-endian, and posts buffers to the main thread.

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 1600; // 100ms at 16kHz
    this.outBuffer = new Int16Array(this.chunkSamples);
    this.outOffset = 0;
    this.ratio = sampleRate / this.targetRate;
    this.phase = 0;
    this.prevSample = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;
    const channel = input[0];

    if (Math.abs(this.ratio - 1) < 0.001) {
      for (let i = 0; i < channel.length; i++) {
        this.pushSample(channel[i]);
      }
      return true;
    }

    // Linear interpolation resampler to 16kHz
    let pos = this.phase;
    while (pos < channel.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this.prevSample : channel[idx - 1];
      const s1 = channel[idx];
      const interp = s0 + (s1 - s0) * frac;
      this.pushSample(interp);
      pos += this.ratio;
    }
    this.phase = pos - channel.length;
    this.prevSample = channel[channel.length - 1];
    return true;
  }

  pushSample(sample) {
    const clamped = Math.max(-1, Math.min(1, sample));
    this.outBuffer[this.outOffset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    if (this.outOffset >= this.chunkSamples) {
      const copy = new Int16Array(this.outBuffer);
      this.port.postMessage(copy.buffer, [copy.buffer]);
      this.outOffset = 0;
    }
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
