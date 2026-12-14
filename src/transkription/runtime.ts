import { env } from "@huggingface/transformers";
import ortWasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import ortMjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";

/** Shared transformers.js setup for the ASR and LLM workers. */
export function configureEnv(): void {
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.cacheKey = "transformers-cache";
  if (env.backends.onnx.wasm) {
    // One thread: several threads need cross-origin isolation, which GitHub Pages cannot send.
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
    // Vite emits these URLs with the configured base (/Leseplatz/).
    env.backends.onnx.wasm.wasmPaths = { wasm: ortWasm, mjs: ortMjs };
  }
}
