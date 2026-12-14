import type { ChatTurn, DeviceKind, DType } from "./catalog";

export type LoadProgress = {
  percent: number;
  label: string;
};

export type LoadedModel = {
  id: string;
  device: DeviceKind;
  dtype: DType;
  generate(
    messages: ChatTurn[],
    maxNewTokens: number,
    onToken?: (chunk: string) => void,
  ): Promise<string>;
  dispose(): Promise<void>;
};

type Pending = {
  resolve(text: string): void;
  reject(error: Error): void;
  onToken?: (chunk: string) => void;
};

// The model runs in a module worker, so token generation does not freeze the tab.
export function loadModel(
  modelId: string,
  preferred: DeviceKind,
  onProgress: (progress: LoadProgress) => void,
  onNotice: (message: string) => void,
): Promise<LoadedModel> {
  const worker = new Worker(new URL("./model.worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let disposed: (() => void) | null = null;

  return new Promise<LoadedModel>((resolve, reject) => {
    let ready = false;
    const failAll = (error: Error) => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      if (!ready) {
        worker.terminate();
        reject(error);
      }
    };

    worker.onerror = (event) => {
      failAll(new Error(event.message || "Der Modell-Worker ist abgestürzt."));
    };

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as
        | { type: "progress"; percent: number; label: string }
        | { type: "notice"; message: string }
        | { type: "ready"; id: string; device: DeviceKind; dtype: DType }
        | { type: "token"; id: number; chunk: string }
        | { type: "result"; id: number; text: string }
        | { type: "error"; id?: number; message: string }
        | { type: "disposed" };
      switch (data.type) {
        case "progress":
          onProgress({ percent: data.percent, label: data.label });
          break;
        case "notice":
          onNotice(data.message);
          break;
        case "ready":
          ready = true;
          resolve({
            id: data.id,
            device: data.device,
            dtype: data.dtype,
            generate(messages, maxNewTokens, onToken) {
              return new Promise<string>((done, fail) => {
                const id = nextId++;
                pending.set(id, { resolve: done, reject: fail, onToken });
                worker.postMessage({
                  type: "generate",
                  id,
                  messages,
                  maxNewTokens,
                  stream: Boolean(onToken),
                });
              });
            },
            dispose() {
              return new Promise<void>((done) => {
                disposed = done;
                worker.postMessage({ type: "dispose" });
              }).finally(() => worker.terminate());
            },
          });
          break;
        case "token":
          pending.get(data.id)?.onToken?.(data.chunk);
          break;
        case "result": {
          const entry = pending.get(data.id);
          pending.delete(data.id);
          entry?.resolve(data.text);
          break;
        }
        case "error":
          if (data.id === undefined) {
            failAll(new Error(data.message));
          } else {
            const entry = pending.get(data.id);
            pending.delete(data.id);
            entry?.reject(new Error(data.message));
          }
          break;
        case "disposed":
          disposed?.();
          break;
      }
    };

    worker.postMessage({ type: "load", modelId, preferred });
  });
}
