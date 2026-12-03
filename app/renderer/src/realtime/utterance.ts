/** Cutting the gated microphone stream into utterances, and what the voice turn needs from one. */

// The upstream mic stream is already gated to silence by the renderer VAD, so any real signal
// counts as speech.
const SPEECH_RMS = 0.004;
// Mic frames delivered to handleAudio, in samples (the capture worklet batches 128-sample quanta).
export const PROCESSOR_FRAME = 2048;

export interface Utterance {
  samples: Float32Array;
  sampleRate: number;
  startAt: number;
  endAt: number;
}

/** Cuts a gated mic stream into utterances: speech, then `silenceMs` of quiet. */
export class UtteranceSegmenter {
  /** Someone is mid-utterance. */
  get inProgress(): boolean {
    return this.chunks.length > 0;
  }

  private chunks: Float32Array[] = [];
  private startAt = 0;
  private lastVoiceAt = 0;
  private speechMs = 0;
  private sampleRate = 48000;

  constructor(
    private readonly options: { silenceMs: number; minSpeechMs: number; maxUtteranceMs: number },
  ) {}

  push(samples: Float32Array, sampleRate: number, nowMs: number): Utterance | null {
    this.sampleRate = sampleRate;
    const voiced = rms(samples) > SPEECH_RMS;
    const frameMs = (samples.length / sampleRate) * 1000;

    if (this.chunks.length === 0) {
      if (!voiced) {
        return null;
      }
      this.startAt = nowMs - frameMs;
    }
    this.chunks.push(Float32Array.from(samples));
    if (voiced) {
      this.lastVoiceAt = nowMs;
      this.speechMs += frameMs;
    }

    const ended = nowMs - this.lastVoiceAt >= this.options.silenceMs;
    const tooLong = nowMs - this.startAt >= this.options.maxUtteranceMs;
    if (!ended && !tooLong) {
      return null;
    }
    return this.flush(nowMs);
  }

  /** End the utterance in progress now, without waiting for a pause; null if there is none. */
  flush(nowMs: number): Utterance | null {
    if (this.chunks.length === 0) {
      return null;
    }
    const utterance: Utterance = {
      samples: concat(this.chunks),
      sampleRate: this.sampleRate,
      startAt: this.startAt,
      endAt: nowMs,
    };
    const speechMs = this.speechMs;
    this.reset();
    return speechMs >= this.options.minSpeechMs ? utterance : null;
  }

  reset(): void {
    this.chunks = [];
    this.speechMs = 0;
  }
}

/** The utterance from `fromMs` on. */
export function trimUtterance(utterance: Utterance, fromMs: number): Utterance {
  if (fromMs <= utterance.startAt) {
    return utterance;
  }
  const offset = Math.round(((fromMs - utterance.startAt) / 1000) * utterance.sampleRate);
  return {
    ...utterance,
    samples: utterance.samples.slice(Math.min(offset, utterance.samples.length)),
    startAt: Math.min(fromMs, utterance.endAt),
  };
}

/** How much of `samples` is speech, counted in processor-sized frames. */
export function voicedMs(samples: Float32Array, sampleRate: number): number {
  let voiced = 0;
  for (let i = 0; i < samples.length; i += PROCESSOR_FRAME) {
    const frame = samples.subarray(i, i + PROCESSOR_FRAME);
    if (rms(frame) > SPEECH_RMS) {
      voiced += frame.length;
    }
  }
  return (voiced / sampleRate) * 1000;
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return buffer;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i] ?? 0;
    sum += value * value;
  }
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

function concat(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
