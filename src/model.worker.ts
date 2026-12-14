import {
  env,
  pipeline,
  TextStreamer,
  type ProgressInfo,
} from "@huggingface/transformers";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import {
  CACHE_NAME,
  cleanModelText,
  type ChatTurn,
  type DeviceKind,
  type DType,
} from "./catalog";

type Generator = {
  tokenizer: ConstructorParameters<typeof TextStreamer>[0];
  dispose(): Promise<void>;
  (
    messages: ChatTurn[],
    options: Record<string, unknown>,
  ): Promise<Array<{ generated_text: unknown }>>;
};

type Ctx = {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
};
const ctx = self as unknown as Ctx;

let envReady = false;

function configureEnv(): void {
  if (envReady) return;
  envReady = true;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.cacheKey = CACHE_NAME;
  if (env.backends.onnx.wasm) {
    // Several threads need cross-origin isolation, and that header policy
    // would block the Microsoft Learn responses. One thread keeps MCP working.
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
    // Vite emits these URLs with the configured base, so a Pages subpath
    // such as /Leseplatz/ does not request /assets from the domain root.
    env.backends.onnx.wasm.wasmPaths = { wasm: ortWasm, mjs: ortMjs };
  }
}

function trackProgress(onProgress: (progress: { percent: number; label: string }) => void) {
  const files = new Map<string, { loaded: number; total: number }>();
  let currentFile = "";
  return (info: ProgressInfo) => {
    if (info.status === "progress") {
      currentFile = info.file;
      files.set(info.file, { loaded: info.loaded, total: info.total || info.loaded });
    } else if (info.status === "done") {
      currentFile = info.file;
      const previous = files.get(info.file);
      const total = previous?.total || previous?.loaded || 1;
      files.set(info.file, { loaded: total, total });
    } else if (info.status === "ready") {
      onProgress({ percent: 100, label: "Modell bereit" });
      return;
    } else {
      return;
    }
    let loaded = 0;
    let total = 0;
    for (const file of files.values()) {
      loaded += file.loaded;
      total += file.total || file.loaded;
    }
    const percent = total > 0 ? Math.max(1, Math.min(99, Math.round((loaded / total) * 100))) : 0;
    const shortName = currentFile.split("/").pop() || "Gewichte";
    onProgress({
      percent,
      label: `${shortName} · ${percent} %`,
    });
  };
}

async function createGenerator(
  modelId: string,
  device: DeviceKind,
  dtype: DType,
  onProgress: (progress: { percent: number; label: string }) => void,
): Promise<Generator> {
  configureEnv();
  const created = await pipeline("text-generation", modelId, {
    device,
    dtype,
    progress_callback: trackProgress(onProgress),
  });
  return created as unknown as Generator;
}

function textFromGenerated(generated: unknown): string {
  if (typeof generated === "string") return cleanModelText(generated);
  if (!Array.isArray(generated)) return "";
  const turns = generated as Array<{ role?: string; content?: unknown }>;
  const assistant = [...turns].reverse().find((turn) => turn.role === "assistant") ?? turns.at(-1);
  return typeof assistant?.content === "string" ? cleanModelText(assistant.content) : "";
}

let generator: Generator | null = null;
let current: { id: string; device: DeviceKind; dtype: DType } | null = null;

async function load(modelId: string, preferred: DeviceKind): Promise<void> {
  const attempts: Array<{ device: DeviceKind; dtype: DType; notice?: string }> = [];
  if (preferred === "webgpu") {
    attempts.push({ device: "webgpu", dtype: "q4f16" });
    attempts.push({
      device: "wasm",
      dtype: "q4",
      notice: "WebGPU-Start ist fehlgeschlagen. Es wird auf WASM (CPU) ausgewichen.",
    });
  } else {
    attempts.push({ device: "wasm", dtype: "q4" });
  }
  const onProgress = (progress: { percent: number; label: string }) =>
    ctx.postMessage({ type: "progress", ...progress });

  let lastError: unknown;
  for (const attempt of attempts) {
    if (attempt.notice) ctx.postMessage({ type: "notice", message: attempt.notice });
    try {
      generator = await createGenerator(modelId, attempt.device, attempt.dtype, onProgress);
      current = { id: modelId, device: attempt.device, dtype: attempt.dtype };
      onProgress({ percent: 100, label: "Modell bereit" });
      ctx.postMessage({ type: "ready", ...current });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(message || "Das Modell konnte nicht geladen werden.");
}

async function generate(id: number, messages: ChatTurn[], maxNewTokens: number, stream: boolean) {
  if (!generator) throw new Error("Es ist kein Modell geladen.");
  const streamer = stream
    ? new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (chunk) => {
          if (chunk) ctx.postMessage({ type: "token", id, chunk });
        },
      })
    : undefined;
  const output = await generator(messages, {
    max_new_tokens: maxNewTokens,
    do_sample: false,
    repetition_penalty: 1.3,
    no_repeat_ngram_size: 4,
    streamer,
  });
  return textFromGenerated(output[0]?.generated_text);
}

ctx.onmessage = (event: MessageEvent) => {
  const data = event.data as
    | { type: "load"; modelId: string; preferred: DeviceKind }
    | { type: "generate"; id: number; messages: ChatTurn[]; maxNewTokens: number; stream: boolean }
    | { type: "dispose" };
  const fail = (id: number | undefined, error: unknown) =>
    ctx.postMessage({
      type: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  if (data.type === "load") {
    load(data.modelId, data.preferred).catch((error) => fail(undefined, error));
  } else if (data.type === "generate") {
    generate(data.id, data.messages, data.maxNewTokens, data.stream)
      .then((text) => ctx.postMessage({ type: "result", id: data.id, text }))
      .catch((error) => fail(data.id, error));
  } else if (data.type === "dispose") {
    const old = generator;
    generator = null;
    current = null;
    (old ? old.dispose() : Promise.resolve())
      .catch(() => undefined)
      .then(() => ctx.postMessage({ type: "disposed" }));
  }
};
