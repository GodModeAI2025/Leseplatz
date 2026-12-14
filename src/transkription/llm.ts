import type { Generate, Msg } from "./modes.ts";
import type { LoadProgress } from "./asr.ts";

export const LLM_ID = "onnx-community/Qwen2.5-1.5B-Instruct";

type Pending = { resolve(text: string): void; reject(error: Error): void; onToken?: (chunk: string) => void };

/** Main-thread handle for the instruction model worker (WebGPU only). */
export class LlmClient {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private loading: Promise<void> | null = null;

  get loaded(): boolean {
    return this.worker !== null && this.loading === null;
  }

  load(onProgress: (p: LoadProgress) => void): Promise<void> {
    if (this.worker) return this.loading ?? Promise.resolve();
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
      worker.onerror = (event) => failAll(new Error(event.message || "Der Sprachmodell-Worker ist abgestürzt."));
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as
          | ({ type: "progress" } & LoadProgress)
          | { type: "ready" }
          | { type: "token"; id: number; chunk: string }
          | { type: "result"; id: number; text: string }
          | { type: "error"; id?: number; message: string };
        if (data.type === "progress") onProgress(data);
        else if (data.type === "ready") {
          this.loading = null;
          resolve();
        } else if (data.type === "token") this.pending.get(data.id)?.onToken?.(data.chunk);
        else if (data.type === "result") {
          const entry = this.pending.get(data.id);
          this.pending.delete(data.id);
          entry?.resolve(data.text);
        } else if (data.type === "error") {
          if (data.id === undefined) failAll(new Error(data.message));
          else {
            const entry = this.pending.get(data.id);
            this.pending.delete(data.id);
            entry?.reject(new Error(data.message));
          }
        }
      };
      worker.postMessage({ type: "load", modelId: LLM_ID });
    });
    return this.loading;
  }

  generate(onToken?: (chunk: string) => void): Generate {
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
          resolve: (text) => (opts.signal?.aborted ? reject(new DOMException("Abgebrochen", "AbortError")) : resolve(text)),
          reject,
          onToken,
        });
        worker.postMessage({ type: "generate", id, messages, maxNewTokens: opts.maxNewTokens });
      });
  }

  unload(): void {
    this.worker?.postMessage({ type: "unload" });
    this.worker?.terminate();
    this.worker = null;
    this.loading = null;
  }
}
