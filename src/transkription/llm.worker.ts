import { InterruptableStoppingCriteria, pipeline, TextStreamer, type ProgressInfo } from "@huggingface/transformers";
import { configureEnv } from "./runtime";
import { cutRunaway, hasLoop, tokenBudget, tooLong } from "./guard";

type Msg = { role: "system" | "user"; content: string };
type InMessage =
  | { type: "load"; modelId: string; dtype: "q4" | "q4f16" }
  | { type: "generate"; id: number; messages: Msg[]; maxNewTokens: number; kind?: string; inputText?: string }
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

async function load(modelId: string, dtype: "q4" | "q4f16"): Promise<void> {
  configureEnv();
  const created = await pipeline("text-generation", modelId, {
    device: "webgpu",
    dtype,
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

function countTokens(text: string): number {
  try {
    const tok = generator?.tokenizer as unknown as { encode?: (t: string) => number[] } | undefined;
    if (tok?.encode) return tok.encode(text).length;
  } catch { /* fall back to an estimate */ }
  return Math.ceil(text.length / 3);
}

async function generate(id: number, messages: Msg[], upper: number, kind = "rewrite", inputText?: string): Promise<void> {
  if (!generator) throw new Error("Das Sprachmodell ist nicht geladen.");
  stopper.reset();
  const input = inputText ?? messages[messages.length - 1]?.content ?? "";
  const maxNewTokens = tokenBudget(kind, countTokens(input), upper);
  let acc = "";
  let runaway = false;
  const streamer = new TextStreamer(generator.tokenizer, {
    skip_prompt: true,
    skip_special_tokens: true,
    callback_function: (chunk: string) => {
      if (!chunk || runaway) return;
      acc += chunk;
      // Loop brake: a piece of 20+ characters three times, or output over twice the input.
      if (hasLoop(acc) || tooLong(acc, input)) {
        runaway = true;
        stopper.interrupt();
        return;
      }
      ctx.postMessage({ type: "token", id, chunk });
    },
  });
  const output = await generator(messages, {
    max_new_tokens: maxNewTokens,
    do_sample: false,
    repetition_penalty: 1.2,
    no_repeat_ngram_size: 4,
    streamer,
    stopping_criteria: stopper,
  });
  let text = textOf(output[0]?.generated_text).replace(/<\|im_(?:start|end)\|>/g, "").trim();
  if (runaway || hasLoop(text) || tooLong(text, input)) {
    runaway = true;
    text = cutRunaway(text, input);
  }
  ctx.postMessage({ type: "result", id, text, truncated: runaway });
}

ctx.onmessage = (event) => {
  const data = event.data;
  const fail = (id: number | undefined, error: unknown) =>
    ctx.postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  if (data.type === "load") load(data.modelId, data.dtype).catch((error) => fail(undefined, error));
  else if (data.type === "generate") {
    queue = queue.then(() => generate(data.id, data.messages, data.maxNewTokens, data.kind, data.inputText)).catch((error) => fail(data.id, error));
  } else if (data.type === "abort") stopper.interrupt();
  else if (data.type === "unload") {
    const old = generator;
    generator = null;
    (old?.dispose ? old.dispose() : Promise.resolve()).catch(() => undefined);
  }
};
