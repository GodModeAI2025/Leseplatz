import type { Generate, Msg } from "./modes.ts";
import type { LoadProgress } from "./asr.ts";
import { LOOP_NOTICE } from "./guard.ts";

export type LlmModel = { id: string; label: string; mb: number; large: boolean; chunkChars: number };
/** q4f16 weights plus tokenizer, sizes as listed on Hugging Face. */
export const LLM_MODELS: LlmModel[] = [
  { id: "onnx-community/Qwen2.5-0.5B-Instruct", label: "Klein & schnell – Qwen2.5 0.5B", mb: 490, large: false, chunkChars: 600 },
  { id: "onnx-community/Qwen2.5-1.5B-Instruct", label: "Bessere Qualität – Qwen2.5 1.5B", mb: 1222, large: true, chunkChars: 1200 },
];
export const DEFAULT_LLM = LLM_MODELS[0];

type Pending = { resolve(text: string, truncated?: boolean): void; reject(error: Error): void; onToken?: (chunk: string) => void };

/** Main-thread handle for the instruction model worker (WebGPU only). */
export class LlmClient {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private loading: Promise<void> | null = null;
  private abortLoad: (() => void) | null = null;
  modelId = "";
  dtype: "q4" | "q4f16" = "q4";

  get loaded(): boolean {
    return this.worker !== null && this.loading === null;
  }

  load(modelId: string, dtype: "q4" | "q4f16", onProgress: (p: LoadProgress) => void): Promise<void> {
    if (this.worker && this.modelId === modelId && this.dtype === dtype) return this.loading ?? Promise.resolve();
    if (this.worker) this.unload();
    this.modelId = modelId;
    this.dtype = dtype;
    const worker = new Worker(new URL("./llm.worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;
    this.loading = new Promise<void>((resolve, reject) => {
      const failAll = (error: Error) => {
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        this.loading = null;
        reject(error);
      };
      this.abortLoad = () => failAll(new DOMException("Abgebrochen", "AbortError") as unknown as Error);
      worker.onerror = (event) => failAll(new Error(event.message || "Der Sprachmodell-Worker ist abgestürzt."));
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as
          | ({ type: "progress" } & LoadProgress)
          | { type: "ready" }
          | { type: "token"; id: number; chunk: string }
          | { type: "result"; id: number; text: string; truncated?: boolean }
          | { type: "error"; id?: number; message: string };
        if (data.type === "progress") onProgress(data);
        else if (data.type === "ready") {
          this.loading = null;
          this.abortLoad = null;
          resolve();
        } else if (data.type === "token") this.pending.get(data.id)?.onToken?.(data.chunk);
        else if (data.type === "result") {
          const entry = this.pending.get(data.id);
          this.pending.delete(data.id);
          entry?.resolve(data.text, data.truncated);
        } else if (data.type === "error") {
          if (data.id === undefined) failAll(new Error(data.message));
          else {
            const entry = this.pending.get(data.id);
            this.pending.delete(data.id);
            entry?.reject(new Error(data.message));
          }
        }
      };
      worker.postMessage({ type: "load", modelId, dtype });
    });
    return this.loading;
  }

  generate(onToken?: (chunk: string) => void, onNotice?: (message: string) => void): Generate {
    return (messages: Msg[], opts) =>
      new Promise<string>((resolve, reject) => {
        const worker = this.worker;
        if (!worker) return reject(new Error("Das Sprachmodell ist nicht geladen."));
        if (opts.signal?.aborted) return reject(new DOMException("Abgebrochen", "AbortError"));
        const id = this.nextId++;
        opts.signal?.addEventListener("abort", () => {
          worker.postMessage({ type: "abort" });
        });
        this.pending.set(id, {
          resolve: (text, truncated) => {
            if (opts.signal?.aborted) return reject(new DOMException("Abgebrochen", "AbortError"));
            if (truncated) { onNotice?.(LOOP_NOTICE); opts.onNotice?.(LOOP_NOTICE); }
            resolve(text);
          },
          reject,
          onToken,
        });
        worker.postMessage({ type: "generate", id, messages, maxNewTokens: opts.maxNewTokens, kind: opts.kind, inputText: opts.inputText });
      });
  }

  /** Stops a running download. The load promise rejects with an AbortError. */
  cancelLoad(): void {
    this.abortLoad?.();
  }

  unload(): void {
    this.abortLoad?.();
    this.worker?.postMessage({ type: "unload" });
    this.worker?.terminate();
    this.worker = null;
    this.loading = null;
  }
}
