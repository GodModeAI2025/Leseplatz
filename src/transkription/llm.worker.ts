import { InterruptableStoppingCriteria, pipeline, TextStreamer, type ProgressInfo } from "@huggingface/transformers";
import { configureEnv } from "./runtime";

type Msg = { role: "system" | "user"; content: string };
type InMessage =
  | { type: "load"; modelId: string }
  | { type: "generate"; id: number; messages: Msg[]; maxNewTokens: number }
  | { type: "abort" }
  | { type: "unload" };
type Ctx = { postMessage(message: unknown): void; onmessage: ((event: MessageEvent<InMessage>) => void) | null };
const ctx = self as unknown as Ctx;

type Generator = {
  tokenizer: ConstructorParameters<typeof TextStreamer>[0];
  dispose?: () => Promise<void>;
  (messages: Msg[], options: Record<string, unknown>): Promise<Array<{ generated_text: unknown }>>;
};

let generator: Generator | null = null;
let queue: Promise<void> = Promise.resolve();
const stopper = new InterruptableStoppingCriteria();

function tracker() {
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
    ctx.postMessage({ type: "progress", percent, loaded, total, label: `Sprachmodell · ${percent} %` });
  };
}

async function load(modelId: string): Promise<void> {
  configureEnv();
  const created = await pipeline("text-generation", modelId, {
    device: "webgpu",
    dtype: "q4f16",
    progress_callback: tracker(),
  });
  generator = created as unknown as Generator;
  ctx.postMessage({ type: "ready" });
}

function textOf(generated: unknown): string {
  if (typeof generated === "string") return generated;
  if (!Array.isArray(generated)) return "";
  const turns = generated as Array<{ role?: string; content?: unknown }>;
  const last = [...turns].reverse().find((turn) => turn.role === "assistant");
  return typeof last?.content === "string" ? last.content : "";
}

async function generate(id: number, messages: Msg[], maxNewTokens: number): Promise<void> {
  if (!generator) throw new Error("Das Sprachmodell ist nicht geladen.");
  stopper.reset();
  const streamer = new TextStreamer(generator.tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (chunk: string) => {
      if (chunk) ctx.postMessage({ type: "token", id, chunk });
    },
  });
  const output = await generator(messages, {
    max_new_tokens: maxNewTokens,
    do_sample: true,
    temperature: 0.25,
    top_p: 0.9,
    repetition_penalty: 1.1,
    streamer,
    stopping_criteria: stopper,
  });
  ctx.postMessage({ type: "result", id, text: textOf(output[0]?.generated_text).replace(/<\|im_(?:start|end)\|>/g, "").trim() });
}

ctx.onmessage = (event) => {
  const data = event.data;
  const fail = (id: number | undefined, error: unknown) =>
    ctx.postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  if (data.type === "load") load(data.modelId).catch((error) => fail(undefined, error));
  else if (data.type === "generate") {
    queue = queue.then(() => generate(data.id, data.messages, data.maxNewTokens)).catch((error) => fail(data.id, error));
  } else if (data.type === "abort") stopper.interrupt();
  else if (data.type === "unload") {
    const old = generator;
    generator = null;
    (old?.dispose ? old.dispose() : Promise.resolve()).catch(() => undefined);
  }
};
