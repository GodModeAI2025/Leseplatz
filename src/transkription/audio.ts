export const SAMPLE_RATE = 16000;

type AudioCtxCtor = typeof AudioContext;
function audioContextCtor(): AudioCtxCtor {
  const w = window as unknown as { AudioContext?: AudioCtxCtor; webkitAudioContext?: AudioCtxCtor };
  const ctor = w.AudioContext ?? w.webkitAudioContext;
  if (!ctor) throw new Error("Dieser Browser kann kein Audio dekodieren (Web Audio fehlt).");
  return ctor;
}

/** Decodes an audio or video file to 16 kHz mono Float32. */
export async function decodeFile(file: File): Promise<Float32Array> {
  const bytes = await file.arrayBuffer();
  const ctx = new (audioContextCtor())();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(bytes);
  } catch {
    throw new Error("Die Datei lässt sich nicht dekodieren. Probieren Sie wav, mp3, m4a oder mp4.");
  } finally {
    void ctx.close();
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, frames, SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0).slice();
}

/** 16-bit PCM WAV, for playback and saving of recordings. */
export function encodeWav(samples: Float32Array, rate = SAMPLE_RATE): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Cuts audio into windows of at most `maxSeconds`. A cut lands on the quietest
 * 50 ms frame in the last three seconds of a window, so words are not split.
 */
export function splitWindows(audio: Float32Array, maxSeconds = 30): Array<{ start: number; audio: Float32Array }> {
  const max = maxSeconds * SAMPLE_RATE;
  const out: Array<{ start: number; audio: Float32Array }> = [];
  let pos = 0;
  while (pos < audio.length) {
    let end = Math.min(pos + max, audio.length);
    if (end < audio.length) {
      const frame = Math.round(0.05 * SAMPLE_RATE);
      let best = end;
      let bestEnergy = Infinity;
      for (let at = end - 3 * SAMPLE_RATE; at + frame <= end; at += frame) {
        let sum = 0;
        for (let i = at; i < at + frame; i++) sum += audio[i] * audio[i];
        if (sum < bestEnergy) {
          bestEnergy = sum;
          best = at + Math.round(frame / 2);
        }
      }
      end = Math.max(pos + SAMPLE_RATE, best);
    }
    out.push({ start: pos / SAMPLE_RATE, audio: audio.subarray(pos, end) });
    pos = end;
  }
  return out;
}

const WORKLET = `
class PcmTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("pcm-tap", PcmTap);
`;

function resampleTo16k(chunk: Float32Array, fromRate: number): Float32Array {
  if (fromRate === SAMPLE_RATE) return chunk;
  const ratio = fromRate / SAMPLE_RATE;
  const length = Math.floor(chunk.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const at = i * ratio;
    const i0 = Math.floor(at);
    const i1 = Math.min(i0 + 1, chunk.length - 1);
    out[i] = chunk[i0] + (chunk[i1] - chunk[i0]) * (at - i0);
  }
  return out;
}

/** Microphone capture as 16 kHz mono chunks. */
export class Recorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;

  async start(onChunk: (chunk: Float32Array) => void): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Der Browser bietet keinen Mikrofonzugriff (HTTPS nötig).");
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
    const Ctor = audioContextCtor();
    try {
      this.ctx = new Ctor({ sampleRate: SAMPLE_RATE });
    } catch {
      this.ctx = new Ctor();
    }
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    try {
      if (!this.ctx.audioWorklet) throw new Error("AudioWorklet fehlt");
      await this.ctx.audioWorklet.addModule(url);
    } catch (error) {
      this.stream.getTracks().forEach((track) => track.stop());
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
      throw new Error(`Mikrofon-Aufnahme nicht möglich in diesem Browser (${error instanceof Error ? error.message : String(error)}). Bitte eine Datei hochladen.`);
    } finally {
      URL.revokeObjectURL(url);
    }
    const rate = this.ctx.sampleRate;
    const source = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, "pcm-tap");
    this.node.port.onmessage = (event: MessageEvent<Float32Array>) => onChunk(resampleTo16k(event.data, rate));
    const silent = this.ctx.createGain();
    silent.gain.value = 0;
    source.connect(this.node);
    this.node.connect(silent);
    silent.connect(this.ctx.destination);
    await this.ctx.resume();
  }

  async stop(): Promise<void> {
    this.node?.disconnect();
    this.stream?.getTracks().forEach((track) => track.stop());
    await this.ctx?.close().catch(() => undefined);
    this.node = null;
    this.stream = null;
    this.ctx = null;
  }
}

export const rms = (chunk: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  return Math.sqrt(sum / Math.max(1, chunk.length));
};

export type Segment = { start: number; audio: Float32Array };

/** Energy-based voice activity detection that cuts speech at pauses. */
export class Vad {
  private frame: number[] = [];
  private pre: Float32Array[] = [];
  private cur: Float32Array[] = [];
  private curLen = 0;
  private silence = 0;
  private inSpeech = false;
  private total = 0;
  private startAt = 0;
  private noise = 0.004;
  readonly frameSize = SAMPLE_RATE / 10;
  /** Pause length that ends a segment, in frames of 100 ms. */
  readonly pauseFrames = 8;
  readonly maxSeconds = 25;

  push(chunk: Float32Array): Segment[] {
    const done: Segment[] = [];
    for (let i = 0; i < chunk.length; i++) this.frame.push(chunk[i]);
    while (this.frame.length >= this.frameSize) {
      const frame = Float32Array.from(this.frame.splice(0, this.frameSize));
      const level = rms(frame);
      const speech = level > Math.max(0.012, this.noise * 3);
      if (!speech) this.noise = this.noise * 0.95 + level * 0.05;
      const finished = this.step(frame, speech);
      if (finished) done.push(finished);
      this.total += frame.length;
    }
    return done;
  }

  /** Copy of the running segment so far, or null when nobody is speaking. */
  snapshot(): { start: number; audio: Float32Array; seconds: number } | null {
    if (!this.inSpeech || this.curLen < SAMPLE_RATE * 2) return null;
    const audio = new Float32Array(this.curLen);
    let at = 0;
    for (const part of this.cur) { audio.set(part, at); at += part.length; }
    return { start: this.startAt, audio, seconds: this.curLen / SAMPLE_RATE };
  }

  /** Ends the running segment, for example when recording stops. */
  flush(): Segment | null {
    return this.inSpeech ? this.finish() : null;
  }

  private step(frame: Float32Array, speech: boolean): Segment | null {
    if (!this.inSpeech) {
      this.pre.push(frame);
      if (this.pre.length > 3) this.pre.shift();
      if (speech) {
        this.inSpeech = true;
        this.startAt = (this.total - (this.pre.length - 1) * this.frameSize) / SAMPLE_RATE;
        this.cur = [...this.pre];
        this.curLen = this.cur.length * this.frameSize;
        this.pre = [];
        this.silence = 0;
      }
      return null;
    }
    this.cur.push(frame);
    this.curLen += frame.length;
    this.silence = speech ? 0 : this.silence + 1;
    if (this.silence >= this.pauseFrames || this.curLen >= this.maxSeconds * SAMPLE_RATE) return this.finish();
    return null;
  }

  private finish(): Segment | null {
    const audio = new Float32Array(this.curLen);
    let at = 0;
    for (const part of this.cur) {
      audio.set(part, at);
      at += part.length;
    }
    this.cur = [];
    this.curLen = 0;
    this.inSpeech = false;
    this.silence = 0;
    return audio.length < SAMPLE_RATE * 0.5 ? null : { start: this.startAt, audio };
  }
}
