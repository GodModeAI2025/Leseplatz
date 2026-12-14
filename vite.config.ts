import { resolve } from "node:path";
import { defineConfig } from "vite";

// `./` keeps dev and a plain static host working. GitHub Pages sets
// VITE_BASE=/Leseplatz/ so built asset URLs include the project subpath.
function resolveBase(): string {
  const raw = process.env.VITE_BASE?.trim();
  if (!raw || raw === "." || raw === "./") return "./";
  if (/^https?:\/\//.test(raw)) return raw.endsWith("/") ? raw : `${raw}/`;
  const withSlash = raw.endsWith("/") ? raw : `${raw}/`;
  return withSlash.startsWith("/") ? withSlash : `/${withSlash}`;
}

export default defineConfig({
  base: resolveBase(),
  server: {
    host: "0.0.0.0",
    port: 5173,
  },
  preview: {
    host: "0.0.0.0",
    port: 4173,
  },
  optimizeDeps: {
    exclude: ["@huggingface/transformers"],
  },
  worker: {
    format: "es",
  },
  build: {
    target: ["es2022", "safari16.4"],
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        transkription: resolve(import.meta.dirname, "transkription/index.html"),
      },
    },
  },
});
