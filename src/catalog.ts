import { withTimeout } from "./safe";

export const CACHE_NAME = "transformers-cache";

export type DeviceKind = "webgpu" | "wasm";
export type DType = "q4" | "q4f16";

export type ModelOption = {
  id: string;
  label: string;
  note: string;
  wasmMb: number;
  gpuMb: number;
};

export const MODELS: ModelOption[] = [
  {
    id: "onnx-community/SmolLM2-135M-Instruct-ONNX",
    label: "SmolLM2 135M (Schnelltest)",
    note: "Nur zum Schnelltest. Antworten sind oft unbrauchbar, sie echoen oder wiederholen sich.",
    wasmMb: 172,
    gpuMb: 112,
  },
  {
    id: "onnx-community/SmolLM2-360M-Instruct-ONNX",
    label: "SmolLM2 360M",
    note: "Mehr Spielraum in den Antworten. Standard, sobald WebGPU da ist.",
    wasmMb: 369,
    gpuMb: 260,
  },
  {
    id: "onnx-community/Qwen2.5-0.5B-Instruct",
    label: "Qwen2.5 0.5B (empfohlen)",
    note: "Empfohlen: folgt kurzen Anweisungen deutlich besser. Auf der CPU ein großer Download.",
    wasmMb: 750,
    gpuMb: 461,
  },
  {
    id: "onnx-community/Qwen2.5-1.5B-Instruct",
    label: "Qwen2.5 1.5B (beste Qualität, WebGPU)",
    note: "Beste Antworten, aber ein großer Download. Nur mit WebGPU sinnvoll, auf der CPU sehr langsam.",
    wasmMb: 1500,
    gpuMb: 1100,
  },
];

export const GPU_DEFAULT_ID = MODELS[3].id;
export const CPU_DEFAULT_ID = MODELS[2].id; // Qwen 0.5B

export type ChatTurn = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type RuntimeInfo = {
  device: DeviceKind;
  message: string;
};

export type CacheReport = {
  state: "hit" | "partial" | "miss" | "unknown";
  bytes: number;
};

export function dtypeFor(device: DeviceKind): DType {
  return device === "webgpu" ? "q4f16" : "q4";
}

export function weightFile(dtype: DType): string {
  return `model_${dtype}.onnx`;
}

export function sizeMb(model: ModelOption, device: DeviceKind): number {
  return device === "webgpu" ? model.gpuMb : model.wasmMb;
}

export function cleanModelText(text: string): string {
  return text
    .replace(/<\|im_start\|>/g, "")
    .replace(/<\|im_end\|>/g, "")
    .replace(/<\|endoftext\|>/g, "")
    .trim();
}

type GpuLike = {
  requestAdapter(): Promise<unknown>;
};

function browserGpu(): GpuLike | undefined {
  const gpu = (navigator as Navigator & { gpu?: GpuLike }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function") return undefined;
  return gpu;
}

const WASM_NO_GPU: RuntimeInfo = {
  device: "wasm",
  message: "WebGPU nicht nutzbar. Das Modell läuft ersatzweise über WASM auf der CPU. Das ist langsamer, die Seite bleibt benutzbar.",
};

export async function describeRuntime(): Promise<RuntimeInfo> {
  const gpu = browserGpu();
  if (!gpu) {
    return {
      device: "wasm",
      message:
        "WebGPU fehlt in diesem Browser. Das Modell läuft ersatzweise über WASM auf der CPU. Das ist langsamer, die Seite bleibt benutzbar.",
    };
  }
  try {
    const adapter = await withTimeout<unknown | "timeout">(Promise.resolve().then(() => gpu.requestAdapter()), 2500, "timeout");
    if (adapter === "timeout") return WASM_NO_GPU;
    if (!adapter) {
      return {
        device: "wasm",
        message:
          "WebGPU ist vorhanden, aber es wurde kein Adapter gefunden. Das Modell läuft ersatzweise über WASM auf der CPU.",
      };
    }
    return {
      device: "webgpu",
      message: "WebGPU ist verfügbar. Die Inferenz läuft auf der Grafikkarte.",
    };
  } catch {
    return WASM_NO_GPU;
  }
}

export async function inspectCache(modelId: string, dtype: DType): Promise<CacheReport> {
  if (!("caches" in globalThis)) return { state: "miss", bytes: 0 };
  const unknown: CacheReport = { state: "unknown", bytes: 0 };
  return withTimeout(inspectCacheNow(modelId, dtype), 3000, unknown);
}

async function inspectCacheNow(modelId: string, dtype: DType): Promise<CacheReport> {
  const cache = await caches.open(CACHE_NAME);
  const keys = await cache.keys();
  const needle = decodeURIComponent(modelId);
  let bytes = 0;
  let any = false;
  let weight = false;
  const file = weightFile(dtype);
  for (const request of keys) {
    const url = decodeURIComponent(request.url);
    if (!url.includes(needle)) continue;
    any = true;
    if (url.includes(file)) weight = true;
    const cached = await cache.match(request);
    const length = Number(cached?.headers.get("content-length") || 0);
    if (Number.isFinite(length)) bytes += length;
  }
  if (weight) return { state: "hit", bytes };
  if (any) return { state: "partial", bytes };
  return { state: "miss", bytes };
}

export async function clearModelCache(modelId: string): Promise<void> {
  if (!("caches" in globalThis)) return;
  const cache = await caches.open(CACHE_NAME);
  const needle = decodeURIComponent(modelId);
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((request) => decodeURIComponent(request.url).includes(needle))
      .map((request) => cache.delete(request)),
  );
}
