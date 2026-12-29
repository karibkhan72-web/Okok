/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
import { TimelineAudioBuffer } from './wav';

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

function int16ToFloat32(int16: Int16Array): Float32Array {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    out[i] = int16[i] / 0x8000;
  }
  return out;
}

function downsampleToInt16(input: Float32Array, srcRate: number, dstRate: number): Int16Array {
  if (Math.abs(srcRate - dstRate) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)];
    const s1 = input[Math.min(idx + 1, input.length - 1)];
    const clamped = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function computeAnalyserRms(analyser: AnalyserNode | null, scratch: Float32Array<ArrayBuffer>): number {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(scratch);
  let sumSq = 0;
  for (let i = 0; i < scratch.length; i++) {
    const v = scratch[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / scratch.length);
  // Boost speech RMS smoothly into [0, 1] for crisp broadcast metering.
  return Math.min(1, rms * 3.6);
}

function createAudioContext(preferredSampleRate: number): AudioContext {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  try {
    return new AudioCtx({ sampleRate: preferredSampleRate });
  } catch {
    return new AudioCtx();
  }
}

export class LiveAudioEngine {
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private outAnalyser: AnalyserNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private outGain: GainNode | null = null;
  private remoteAudioEl: HTMLAudioElement | null = null;
  private remoteSource: MediaStreamAudioSourceNode | null = null;
  private remoteAnalyser: AnalyserNode | null = null;
  private remoteScriptNode: ScriptProcessorNode | null = null;
  private remoteSilentGain: GainNode | null = null;
  private hasRemoteStream = false;

  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private muted = false;
  private stopped = false;
  private startGen = 0;
  private roundStartPerfMs = 0;
  private outputStartCtxTime = 0;

  private readonly micScratch = new Float32Array(new ArrayBuffer(256 * 4));
  private readonly outScratch = new Float32Array(new ArrayBuffer(256 * 4));
  private readonly recorder = new TimelineAudioBuffer(OUTPUT_SAMPLE_RATE, 120);

  async start(onPcmChunk?: (base64Pcm16: string) => void): Promise<void> {
    this.stop();
    this.stopped = false;
    const myGen = ++this.startGen;
    this.recorder.clear();
    this.muted = false;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (this.stopped || myGen !== this.startGen) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      return;
    }
    this.micStream = stream;

    const inputCtx = createAudioContext(INPUT_SAMPLE_RATE);
    const outputCtx = createAudioContext(OUTPUT_SAMPLE_RATE);
    this.inputCtx = inputCtx;
    this.outputCtx = outputCtx;

    if (inputCtx.state === 'suspended') void inputCtx.resume().catch(() => {});
    if (outputCtx.state === 'suspended') void outputCtx.resume().catch(() => {});

    this.roundStartPerfMs = performance.now();
    this.outputStartCtxTime = outputCtx.currentTime;
    this.nextStartTime = outputCtx.currentTime;

    const micSource = inputCtx.createMediaStreamSource(stream);
    this.micSource = micSource;

    const micAnalyser = inputCtx.createAnalyser();
    micAnalyser.fftSize = 256;
    micAnalyser.smoothingTimeConstant = 0.25;
    this.micAnalyser = micAnalyser;
    micSource.connect(micAnalyser);

    const outAnalyser = outputCtx.createAnalyser();
    outAnalyser.fftSize = 256;
    outAnalyser.smoothingTimeConstant = 0.25;
    this.outAnalyser = outAnalyser;

    const outGain = outputCtx.createGain();
    outGain.gain.value = 1;
    this.outGain = outGain;
    outGain.connect(outAnalyser);
    outAnalyser.connect(outputCtx.destination);

    // Silence sink so input graph pulls without echoing mic to speakers.
    const silentGain = inputCtx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(inputCtx.destination);

    const handleInt16Buffer = (buffer: ArrayBuffer) => {
      if (this.stopped || myGen !== this.startGen || this.muted) return;
      const elapsedSec = Math.max(0, (performance.now() - this.roundStartPerfMs) / 1000);
      const pcm16 = new Int16Array(buffer);
      const floatSamples = int16ToFloat32(pcm16);
      // Stamp the chunk ending at now so playback and mic stay tightly aligned.
      const startOffset = Math.max(0, elapsedSec - pcm16.length / INPUT_SAMPLE_RATE);
      this.recorder.mix(startOffset, floatSamples, INPUT_SAMPLE_RATE, 0.92, 'user');
      if (onPcmChunk) {
        onPcmChunk(arrayBufferToBase64(buffer));
      }
    };

    let workletReady = false;
    if (inputCtx.audioWorklet) {
      try {
        await inputCtx.audioWorklet.addModule('/pcm-worklet.js');
        if (this.stopped || myGen !== this.startGen) return;
        const worklet = new AudioWorkletNode(inputCtx, 'pcm-capture-processor');
        worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
          if (event.data instanceof ArrayBuffer) {
            handleInt16Buffer(event.data);
          }
        };
        micSource.connect(worklet);
        worklet.connect(silentGain);
        this.workletNode = worklet;
        workletReady = true;
      } catch {
        workletReady = false;
      }
    }

    if (this.stopped || myGen !== this.startGen) return;

    if (!workletReady) {
      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        if (this.stopped || myGen !== this.startGen || this.muted) return;
        const channel = event.inputBuffer.getChannelData(0);
        const pcm16 = downsampleToInt16(channel, inputCtx.sampleRate, INPUT_SAMPLE_RATE);
        handleInt16Buffer(pcm16.buffer as ArrayBuffer);
      };
      micSource.connect(processor);
      processor.connect(silentGain);
      this.scriptNode = processor;
    }
  }

  getMicTrack(): MediaStreamTrack | null {
    return this.micStream?.getAudioTracks()[0] ?? null;
  }

  /**
   * Attaches a negotiated WebRTC remote MediaStream for native-AEC playback via
   * `<audio autoplay>`, live RMS metering, and dual-channel highlight recording.
   */
  attachRemoteStream(stream: MediaStream): void {
    this.detachRemoteStream();
    if (!stream) return;
    this.hasRemoteStream = true;

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.setAttribute('playsinline', '');
    audioEl.muted = false;
    audioEl.srcObject = stream;
    this.remoteAudioEl = audioEl;
    void audioEl.play().catch(() => {
      // Autoplay is permitted after the user's Start click; ignore transient abort errors.
    });

    const ctx = this.outputCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    try {
      // Tap into a dedicated analyser + silent sink (never ctx.destination) so
      // <audio autoplay> remains the sole speaker output for native WebRTC AEC.
      const remoteSource = ctx.createMediaStreamSource(stream);
      const remoteAnalyser = ctx.createAnalyser();
      remoteAnalyser.fftSize = 256;
      remoteAnalyser.smoothingTimeConstant = 0.25;
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      const recorderNode = ctx.createScriptProcessor(2048, 1, 1);
      recorderNode.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        let peak = 0;
        for (let i = 0; i < channel.length; i++) {
          const a = Math.abs(channel[i]);
          if (a > peak) peak = a;
        }
        if (peak < 0.00025) return;
        const copy = new Float32Array(channel);
        const elapsedSec = Math.max(0, (performance.now() - this.roundStartPerfMs) / 1000);
        const startOffset = Math.max(0, elapsedSec - copy.length / ctx.sampleRate);
        this.recorder.mix(startOffset, copy, ctx.sampleRate, 0.92, 'gemini');
      };

      remoteSource.connect(remoteAnalyser);
      remoteSource.connect(recorderNode);
      recorderNode.connect(silentGain);
      silentGain.connect(ctx.destination);

      this.remoteSource = remoteSource;
      this.remoteAnalyser = remoteAnalyser;
      this.remoteScriptNode = recorderNode;
      this.remoteSilentGain = silentGain;
    } catch {
      // Playback via <audio> still succeeds even if Web Audio stream tap fails.
    }
  }

  detachRemoteStream(): void {
    this.hasRemoteStream = false;
    if (this.remoteScriptNode) {
      this.remoteScriptNode.onaudioprocess = null;
      try {
        this.remoteScriptNode.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      this.remoteScriptNode = null;
    }
    if (this.remoteAnalyser) {
      try {
        this.remoteAnalyser.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      this.remoteAnalyser = null;
    }
    if (this.remoteSource) {
      try {
        this.remoteSource.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      this.remoteSource = null;
    }
    if (this.remoteSilentGain) {
      try {
        this.remoteSilentGain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      this.remoteSilentGain = null;
    }
    if (this.remoteAudioEl) {
      try {
        this.remoteAudioEl.pause();
        this.remoteAudioEl.srcObject = null;
      } catch {
        // Ignore teardown errors.
      }
      this.remoteAudioEl = null;
    }
  }

  setMuted(nextMuted: boolean): void {
    this.muted = nextMuted;
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = !nextMuted;
      }
    }
  }

  enqueueOutputPcm(base64Pcm16: string): void {
    const ctx = this.outputCtx;
    const outGain = this.outGain;
    if (!ctx || !outGain) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    const int16 = base64ToInt16(base64Pcm16);
    if (int16.length === 0) return;
    const float32 = int16ToFloat32(int16);

    const buffer = ctx.createBuffer(1, float32.length, OUTPUT_SAMPLE_RATE);
    buffer.copyToChannel(float32 as Float32Array<ArrayBuffer>, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(outGain);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.008, this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;

    // Record Gemini's scheduled output onto the dual-channel highlight timeline.
    const roundOffsetSec = Math.max(0, startAt - this.outputStartCtxTime);
    this.recorder.mix(roundOffsetSec, float32, OUTPUT_SAMPLE_RATE, 0.92, 'gemini');

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      try {
        source.disconnect();
      } catch {
        // Ignore already disconnected source.
      }
    };
    source.start(startAt);
  }

  /** Stops all queued Gemini audio within <20ms on barge-in. */
  interruptPlayback(): void {
    const hadQueuedSources = this.activeSources.size > 0;
    for (const source of this.activeSources) {
      try {
        source.stop(0);
        source.disconnect();
      } catch {
        // Ignore sources that already stopped.
      }
    }
    this.activeSources.clear();
    if (this.outputCtx) {
      const now = this.outputCtx.currentTime;
      this.nextStartTime = now;
      // Only trim queued-ahead samples when PCM BufferSources were actually scheduled;
      // in WebRTC mode remote audio is recorded in real time and must never be wiped here.
      if (hadQueuedSources) {
        const nowOffsetSec = Math.max(0, now - this.outputStartCtxTime);
        this.recorder.clearAfter(nowOffsetSec + 0.05);
      }
    }
  }

  getMicRms(): number {
    if (this.muted) return 0;
    return computeAnalyserRms(this.micAnalyser, this.micScratch);
  }

  getGeminiRms(): number {
    if (this.hasRemoteStream && this.remoteAnalyser) {
      const rms = computeAnalyserRms(this.remoteAnalyser, this.outScratch);
      return rms < 0.012 ? 0 : rms;
    }
    if (this.activeSources.size === 0) return 0;
    return computeAnalyserRms(this.outAnalyser, this.outScratch);
  }

  /**
   * Plays a crisp boxing-ring "ding ding!" bell at the start of the round.
   * Uses a standalone self-closing AudioContext so it never mixes into recorded audio.
   */
  playStartBell(): void {
    try {
      const ctx = createAudioContext(OUTPUT_SAMPLE_RATE);
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      const now = ctx.currentTime + 0.02;

      const strikeBell = (at: number, peakGain: number, ringSec: number) => {
        const partials: Array<[number, number, number]> = [
          [1046.5, 1.0, ringSec],
          [2112, 0.55, ringSec * 0.72],
          [3268, 0.3, ringSec * 0.48],
          [4510, 0.16, ringSec * 0.3],
        ];
        for (const [freq, weight, decay] of partials) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, at);
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.linearRampToValueAtTime(peakGain * weight, at + 0.004);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(at);
          osc.stop(at + decay + 0.03);
        }
      };

      strikeBell(now, 0.2, 0.55);
      strikeBell(now + 0.22, 0.24, 0.85);

      setTimeout(() => {
        void ctx.close().catch(() => {});
      }, 1300);
    } catch {
      // Ignore audio autoplay errors in restricted contexts.
    }
  }

  /**
   * Plays a crisp, urgent single warning "DING!" at 15 seconds remaining.
   * Uses a standalone self-closing AudioContext so it never mixes into recorded audio.
   */
  playWarningDing(): void {
    try {
      const ctx = createAudioContext(OUTPUT_SAMPLE_RATE);
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      const now = ctx.currentTime + 0.01;
      const partials: Array<[number, number, number]> = [
        [1318.5, 1.0, 0.65],
        [2654, 0.55, 0.45],
        [3990, 0.28, 0.3],
      ];
      for (const [freq, weight, decay] of partials) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.24 * weight, now + 0.004);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + decay);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + decay + 0.03);
      }
      setTimeout(() => {
        void ctx.close().catch(() => {});
      }, 900);
    } catch {
      // Ignore playback errors in restricted contexts.
    }
  }

  /**
   * Plays a fun round-over sound effect: rapid triple boxing bell ("ding-ding-ding!")
   * followed by an upbeat broadcast finish chime. Uses a self-closing AudioContext so
   * tearing down the live audio engine never truncates the sound.
   */
  playRoundEndSfx(): void {
    try {
      const ctx = createAudioContext(OUTPUT_SAMPLE_RATE);
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      const now = ctx.currentTime + 0.01;

      const strikeBell = (at: number, baseFreq: number, peakGain: number, ringSec: number) => {
        const partials: Array<[number, number, number]> = [
          [baseFreq, 1.0, ringSec],
          [baseFreq * 2.02, 0.5, ringSec * 0.7],
          [baseFreq * 3.12, 0.25, ringSec * 0.45],
        ];
        for (const [freq, weight, decay] of partials) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, at);
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.linearRampToValueAtTime(peakGain * weight, at + 0.004);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(at);
          osc.stop(at + decay + 0.03);
        }
      };

      // Triple rapid boxing bell: ding-ding-ding!
      strikeBell(now, 987.8, 0.17, 0.34);
      strikeBell(now + 0.14, 987.8, 0.19, 0.34);
      strikeBell(now + 0.28, 1174.7, 0.22, 0.65);

      // Fun broadcast chord sting (Fmaj7 -> C6 sparkle)
      const stingAt = now + 0.42;
      const chord: Array<[number, number]> = [
        [523.25, 0.0],
        [659.25, 0.045],
        [783.99, 0.09],
        [1046.5, 0.135],
      ];
      for (const [freq, offset] of chord) {
        const t = stingAt + offset;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.linearRampToValueAtTime(0.11, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.58);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.62);
      }

      setTimeout(() => {
        void ctx.close().catch(() => {});
      }, 1450);
    } catch {
      // Ignore audio playback errors in restricted contexts.
    }
  }

  sliceHighlightWav(startSec: number, endSec: number, padSec = 0.75) {
    return this.recorder.sliceWav(startSec, endSec, padSec);
  }

  get recordedDurationSec(): number {
    return this.recorder.durationSec;
  }

  stop(): void {
    this.stopped = true;
    this.startGen += 1;
    this.interruptPlayback();
    this.detachRemoteStream();
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
    }
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
    }
    try {
      this.workletNode?.disconnect();
      this.scriptNode?.disconnect();
      this.micSource?.disconnect();
      this.micAnalyser?.disconnect();
      this.outAnalyser?.disconnect();
      this.outGain?.disconnect();
    } catch {
      // Ignore teardown errors.
    }
    this.workletNode = null;
    this.scriptNode = null;
    this.micSource = null;
    this.micAnalyser = null;
    this.outAnalyser = null;
    this.outGain = null;

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.inputCtx) {
      void this.inputCtx.close().catch(() => {});
      this.inputCtx = null;
    }
    if (this.outputCtx) {
      void this.outputCtx.close().catch(() => {});
      this.outputCtx = null;
    }
  }
}
