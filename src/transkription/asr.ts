export type Device = "webgpu" | "wasm";
export type Word = { raw: string; start: number; end: number };
export type Lang = "de" | "en";

export type LoadProgress = { percent: number; loaded: number; total: number; label: string };

type Job = {
  onWords: (words: Word[], done: number, total: number) => void;
  resolve: () => void;
  reject: (error: Error) => void;
};

/** Main-thread handle for the Whisper worker. */
export class AsrClient {
  private worker: Worker | null = null;
  private jobs = new Map<number, Job>();
  private nextId = 1;
  device: Device = "wasm";
  modelId = "";

  get loaded(): boolean {
    return this.worker !== null && this.modelId !== "";
  }

  load(
    modelId: string,
    device: Device,
    hooks: { onProgress: (p: LoadProgress) => void; onNotice: (message: string) => void },
  ): Promise<Device> {
    this.unload();
    const worker = new Worker(new URL("./asr.worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;
    return new Promise<Device>((resolve, reject) => {
      let ready = false;
      const failAll = (error: Error) => {
        for (const job of this.jobs.values()) job.reject(error);
        this.jobs.clear();
        if (!ready) {
          worker.terminate();
          if (this.worker === worker) this.worker = null;
          reject(error);
        }
      };
      worker.onerror = (event) => failAll(new Error(event.message || "Der ASR-Worker ist abgestürzt."));
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as
          | ({ type: "progress" } & LoadProgress)
          | { type: "notice" | "status"; message: string }
          | { type: "ready"; device: Device }
          | { type: "words"; id: number; words: Word[]; done: number; total: number }
          | { type: "done"; id: number }
          | { type: "error"; id?: number; message: string }
          | { type: "unloaded" };
        switch (data.type) {
          case "progress":
            hooks.onProgress(data);
            break;
          case "notice":
          case "status":
            hooks.onNotice(data.message);
            break;
          case "ready":
            ready = true;
            this.device = data.device;
            this.modelId = modelId;
            resolve(data.device);
            break;
          case "words":
            this.jobs.get(data.id)?.onWords(data.words, data.done, data.total);
            break;
          case "done": {
            const job = this.jobs.get(data.id);
            this.jobs.delete(data.id);
            job?.resolve();
            break;
          }
          case "error":
            if (data.id === undefined) failAll(new Error(data.message));
            else {
              const job = this.jobs.get(data.id);
              this.jobs.delete(data.id);
              job?.reject(new Error(data.message));
            }
            break;
        }
      };
      worker.postMessage({ type: "load", modelId, device });
    });
  }

  /** Returns a handle: `finished` settles when all windows are done. */
  transcribe(
    audio: Float32Array,
    lang: Lang,
    offset: number,
    onWords: Job["onWords"],
  ): { id: number; finished: Promise<void> } {
    const worker = this.worker;
    if (!worker || !this.modelId) throw new Error("Es ist kein Modell geladen.");
    const id = this.nextId++;
    const finished = new Promise<void>((resolve, reject) => {
      this.jobs.set(id, { onWords, resolve, reject });
    });
    worker.postMessage({ type: "transcribe", id, audio, lang, offset }, [audio.buffer]);
    return { id, finished };
  }

  cancel(id: number): void {
    this.worker?.postMessage({ type: "cancel", id });
  }

  unload(): void {
    this.worker?.terminate();
    this.worker = null;
    this.modelId = "";
    for (const job of this.jobs.values()) job.reject(new Error("Modell entladen."));
    this.jobs.clear();
  }
}
