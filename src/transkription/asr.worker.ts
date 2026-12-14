import { pipeline, type ProgressInfo } from "@huggingface/transformers";
import { configureEnv } from "./runtime";
import { SAMPLE_RATE, splitWindows } from "./audio";

type Device = "webgpu" | "wasm";
type InMessage =
  | { type: "load"; modelId: string; device: Device }
  | { type: "transcribe"; id: number; audio: Float32Array; lang: "de" | "en"; offset: number }
  | { type: "cancel"; id: number }
  | { type: "unload" };

type Ctx = { postMessage(message: unknown): void; onmessage: ((event: MessageEvent<InMessage>) => void) | null };
const ctx = self as unknown as Ctx;

type Asr = (
  audio: Float32Array,
  options: Record<string, unknown>,
) => Promise<{ text: string; chunks?: Array<{ text: string; timestamp: [number, number | null] }> }>;

let asr: (Asr & { dispose?: () => Promise<void> }) | null = null;
let queue: Promise<void> = Promise.resolve();
const cancelled = new Set<number>();

function progressTracker() {
  const files = new Map<string, { loaded: number; total: number }>();
  return (info: ProgressInfo) => {
    if (info.status === "progress") files.set(info.file, { loaded: info.loaded, total: info.total || info.loaded });
    else if (info.status === "done") {
      const prev = files.get(info.file);
      const total = prev?.total || prev?.loaded || 1;
      files.set(info.file, { loaded: total, total });
    } else return;
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
      loaded += file.loaded;
      total += file.total;
    }
    const percent = total > 0 ? Math.max(1, Math.min(99, Math.round((loaded / total) * 100))) : 0;
    const name = ("file" in info ? info.file : "").split("/").pop() || "Gewichte";
    ctx.postMessage({ type: "progress", percent, loaded, total, label: `${name} · ${percent} %` });
  };
}

async function create(modelId: string, device: Device) {
  configureEnv();
  const dtype =
    device === "webgpu"
      ? ({ encoder_model: "fp32", decoder_model_merged: "q4" } as const)
      : ("q8" as const);
  const created = await pipeline("automatic-speech-recognition", modelId, {
    device,
    dtype,
    progress_callback: progressTracker(),
  });
  return created as unknown as Asr & { dispose?: () => Promise<void> };
}

async function load(modelId: string, device: Device): Promise<void> {
  let used: Device = device;
  try {
    asr = await create(modelId, device);
  } catch (error) {
    if (device !== "webgpu") throw error;
    ctx.postMessage({ type: "notice", message: "WebGPU-Start ist fehlgeschlagen. Es wird auf WASM (CPU) ausgewichen." });
    used = "wasm";
    asr = await create(modelId, "wasm");
  }
  ctx.postMessage({ type: "status", message: "Modell wird aufgewärmt …" });
  try {
    await asr(new Float32Array(SAMPLE_RATE), { language: "german", task: "transcribe" });
  } catch {
    // A failed warm-up should not block real use.
  }
  ctx.postMessage({ type: "ready", device: used });
}

async function transcribe(id: number, audio: Float32Array, lang: "de" | "en", offset: number): Promise<void> {
  if (!asr) throw new Error("Es ist kein Modell geladen.");
  const windows = splitWindows(audio);
  const total = audio.length / SAMPLE_RATE;
  let done = 0;
  for (const window of windows) {
    if (cancelled.has(id)) break;
    const result = await asr(window.audio, {
      language: lang === "de" ? "german" : "english",
      task: "transcribe",
      return_timestamps: "word",
    });
    const words = (result.chunks ?? [])
      .map((chunk) => {
        const start = offset + window.start + (chunk.timestamp[0] ?? 0);
        const end = offset + window.start + (chunk.timestamp[1] ?? (chunk.timestamp[0] ?? 0) + 0.3);
        return { raw: chunk.text.trim(), start, end };
      })
      .filter((word) => word.raw);
    done += window.audio.length / SAMPLE_RATE;
    ctx.postMessage({ type: "words", id, words, done, total });
  }
  cancelled.delete(id);
  ctx.postMessage({ type: "done", id });
}

ctx.onmessage = (event) => {
  const data = event.data;
  const fail = (id: number | undefined, error: unknown) =>
    ctx.postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  if (data.type === "load") {
    load(data.modelId, data.device).catch((error) => fail(undefined, error));
  } else if (data.type === "transcribe") {
    queue = queue.then(() => transcribe(data.id, data.audio, data.lang, data.offset)).catch((error) => fail(data.id, error));
  } else if (data.type === "cancel") {
    cancelled.add(data.id);
  } else if (data.type === "unload") {
    const old = asr;
    asr = null;
    (old?.dispose ? old.dispose() : Promise.resolve()).catch(() => undefined).then(() => ctx.postMessage({ type: "unloaded" }));
  }
};
