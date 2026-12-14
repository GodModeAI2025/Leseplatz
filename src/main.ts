import { renderExcerpt, firstSentence } from "./markdown";
import { askLearn, type Hit, type ToolRoute } from "./ask";
import {
  LEARN_MCP_URL,
  callLearnTool,
  connectLearn,
  type McpSession,
  type McpTool,
} from "./mcp";
import {
  CACHE_NAME,
  CPU_DEFAULT_ID,
  GPU_DEFAULT_ID,
  MODELS,
  clearModelCache,
  describeRuntime,
  dtypeFor,
  inspectCache,
  sizeMb,
  type CacheReport,
  type DeviceKind,
} from "./catalog";
import type { LoadedModel } from "./model";
import { installErrorBanner, markReady, store } from "./safe";

const STORAGE_KEY = "leseplatz.modelId";

const runtimeNote = document.querySelector<HTMLElement>("#runtime-note")!;
const modelSelect = document.querySelector<HTMLSelectElement>("#model-select")!;
const modelNote = document.querySelector<HTMLElement>("#model-note")!;
const cpuOption = document.querySelector<HTMLElement>("#cpu-option")!;
const cpuSummary = document.querySelector<HTMLInputElement>("#cpu-summary")!;
const modelHeadNote = document.querySelector<HTMLElement>("#model-head-note")!;
const cacheStatus = document.querySelector<HTMLElement>("#cache-status")!;
const progress = document.querySelector<HTMLElement>("#progress")!;
const progressBar = document.querySelector<HTMLElement>("#progress-bar")!;
const progressLabel = document.querySelector<HTMLElement>("#progress-label")!;
const loadButton = document.querySelector<HTMLButtonElement>("#load-button")!;
const clearButton = document.querySelector<HTMLButtonElement>("#clear-button")!;
const modelStatus = document.querySelector<HTMLElement>("#model-status")!;
const endpoint = document.querySelector<HTMLElement>("#endpoint")!;
const mcpStatus = document.querySelector<HTMLElement>("#mcp-status")!;
const mcpRetry = document.querySelector<HTMLButtonElement>("#mcp-retry")!;
const toolList = document.querySelector<HTMLElement>("#tool-list")!;
const askForm = document.querySelector<HTMLFormElement>("#ask-form")!;
const questionInput = document.querySelector<HTMLTextAreaElement>("#question")!;
const askButton = document.querySelector<HTMLButtonElement>("#ask-button")!;
const resultPanel = document.querySelector<HTMLElement>("#result-panel")!;
const statusLine = document.querySelector<HTMLElement>("#status-line")!;
const routeLine = document.querySelector<HTMLElement>("#route-line")!;
const summaryBlock = document.querySelector<HTMLElement>("#summary-block")!;
const answerBox = document.querySelector<HTMLElement>("#answer")!;
const answerNote = document.querySelector<HTMLElement>("#answer-note")!;
const hitsBox = document.querySelector<HTMLElement>("#hits")!;

let device: DeviceKind = "wasm";
let session: McpSession | null = null;
let loaded: LoadedModel | null = null;
const DIRECT_SEARCH_CPU = "Direkte Suche (ohne Modellwahl auf der CPU)";
const WEBGPU_HINT = "Zusammenfassung braucht WebGPU (Qwen 1.5B)";
let busy: "load" | "ask" | null = null;

endpoint.textContent = LEARN_MCP_URL;

function selectedModel() {
  return MODELS.find((model) => model.id === modelSelect.value) ?? MODELS[0];
}

function formatBytes(bytes: number): string {
  if (!bytes) return "";
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function setBusy(next: "load" | "ask" | null): void {
  busy = next;
  const locked = next !== null;
  loadButton.disabled = locked;
  clearButton.disabled = locked;
  askButton.disabled = locked;
  modelSelect.disabled = next === "load";
  mcpRetry.disabled = locked;
}

function renderCache(report: CacheReport): void {
  cacheStatus.classList.remove("hit", "partial", "miss", "unknown");
  cacheStatus.classList.add(report.state);
  const size = formatBytes(report.bytes);
  if (report.state === "hit") {
    cacheStatus.textContent = size
      ? `Im Cache · ${size} · ${CACHE_NAME}`
      : `Im Cache · ${CACHE_NAME}`;
  } else if (report.state === "partial") {
    cacheStatus.textContent = "Unvollständig im Cache. Ein erneutes Laden setzt den Download fort.";
  } else if (report.state === "unknown") {
    cacheStatus.textContent = "Cache-Status unbekannt. Laden bleibt möglich.";
  } else {
    cacheStatus.textContent = `Nicht im Cache. Speicherort danach: Cache API (${CACHE_NAME}).`;
  }
}

async function refreshCache(): Promise<void> {
  const model = selectedModel();
  modelNote.textContent = `${model.note} Download etwa ${sizeMb(model, device)} MB (${dtypeFor(device)}).`;
  renderCache(await inspectCache(model.id, dtypeFor(device)));
}

function fillModels(preferredId: string): void {
  modelSelect.replaceChildren();
  for (const model of MODELS) {
    const option = document.createElement("option");
    option.value = model.id;
    option.textContent = model.label;
    modelSelect.append(option);
  }
  const known = MODELS.some((model) => model.id === preferredId);
  modelSelect.value = known ? preferredId : CPU_DEFAULT_ID;
}

function renderTools(tools: McpTool[]): void {
  toolList.replaceChildren();
  if (tools.length === 0) {
    const item = document.createElement("li");
    item.textContent = "Der Server hat keine Werkzeuge gemeldet.";
    toolList.append(item);
    return;
  }
  for (const tool of tools) {
    const item = document.createElement("li");
    const title = document.createElement("h3");
    title.textContent = tool.name;
    const { first, rest } = firstSentence(tool.description || "");
    const copy = document.createElement("p");
    copy.textContent = first || "Keine Beschreibung.";
    item.append(title, copy);
    if (rest) {
      const more = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Mehr";
      const body = document.createElement("p");
      body.textContent = rest;
      more.append(summary, body);
      item.append(more);
    }
    toolList.append(item);
  }
}

async function connect(): Promise<void> {
  mcpStatus.textContent = "Verbinde mit Microsoft Learn …";
  toolList.replaceChildren();
  try {
    session = await connectLearn();
    const version = [session.serverName, session.serverVersion].filter(Boolean).join(" ");
    const protocol = session.protocolVersion ? ` · Protokoll ${session.protocolVersion}` : "";
    mcpStatus.textContent = `Verbunden mit ${version}${protocol}. Aufruf direkt aus dem Browser, ohne Proxy.`;
    renderTools(session.tools);
  } catch (error) {
    session = null;
    const message = error instanceof Error ? error.message : String(error);
    mcpStatus.textContent = `Keine Verbindung: ${message}`;
    renderTools([]);
  }
}

function markCpuOptional(): void {
  if (device === "webgpu") return;
  modelHeadNote.textContent =
    "Ohne WebGPU ist das Modell optional: Die Seite zeigt auch so die besten Treffer.";
}

function renderRoute(route: ToolRoute, onCpu: boolean): void {
  const source =
    route.source === "model"
      ? "vom Modell gewählt"
      : onCpu
        ? DIRECT_SEARCH_CPU
        : "direkte Suche (Fallback)";
  const args = Object.entries(route.args)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  routeLine.textContent = `${route.name}\n${source}\n${args}`;
}

function renderHits(hits: Hit[]): void {
  hitsBox.replaceChildren();
  if (hits.length === 0) {
    const empty = document.createElement("p");
    empty.className = "fine";
    empty.textContent = "Die Suche hat keine Treffer geliefert.";
    hitsBox.append(empty);
    return;
  }
  hits.forEach((hit, index) => {
    const article = document.createElement("article");
    article.className = "hit";
    const heading = document.createElement("h3");
    const safeUrl = hit.url && /^https:\/\//.test(hit.url) ? hit.url : "";
    if (safeUrl) {
      const link = document.createElement("a");
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = hit.title;
      heading.append(link);
    } else {
      heading.textContent = hit.title;
    }
    article.append(heading);
    if (hit.language) {
      const meta = document.createElement("p");
      meta.className = "meta";
      meta.textContent = hit.language;
      article.append(meta);
    }
    if (hit.excerpt) {
      const excerpt = document.createElement("div");
      excerpt.className = "excerpt";
      const clipped = hit.excerpt.length > 900;
      renderExcerpt(excerpt, clipped ? hit.excerpt.slice(0, 900) : hit.excerpt, hit.title);
      if (clipped) {
        const more = document.createElement("p");
        more.textContent = "…";
        excerpt.append(more);
      }
      article.append(excerpt);
    }
    if (hit.code) {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = hit.code;
      pre.append(code);
      article.append(pre);
    }
    if (!hit.excerpt && !hit.code) {
      const missing = document.createElement("p");
      missing.className = "fine";
      missing.textContent = `Treffer ${index + 1} ohne Textauszug.`;
      article.append(missing);
    }
    hitsBox.append(article);
  });
}

function showAnswer(text: string | null, note: string): void {
  answerBox.classList.toggle("empty", !text);
  answerBox.textContent = text || "Keine Modellantwort.";
  answerNote.textContent = note;
}

async function onLoadModel(): Promise<void> {
  if (busy) return;
  const model = selectedModel();
  setBusy("load");
  progress.hidden = false;
  progressBar.style.width = "0%";
  progressLabel.textContent = "Starte …";
  modelStatus.textContent = "";
  const cachedBefore = await inspectCache(model.id, dtypeFor(device));
  if (cachedBefore.state === "hit") {
    modelStatus.textContent = "Gewichte liegen schon im Cache. Es wird nichts neu heruntergeladen.";
  }
  try {
    if (loaded) {
      await loaded.dispose();
      loaded = null;
    }
    const { loadModel } = await import("./model");
    loaded = await loadModel(
      model.id,
      device,
      (update) => {
        progressBar.style.width = `${update.percent}%`;
        progressLabel.textContent = update.label;
      },
      (notice) => {
        runtimeNote.textContent = notice;
        device = "wasm";
        cpuOption.hidden = false;
        markCpuOptional();
      },
    );
    store.set(STORAGE_KEY, model.id);
    modelStatus.textContent = `Geladen: ${model.label} auf ${loaded.device.toUpperCase()} (${loaded.dtype}).`;
    await refreshCache();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    modelStatus.textContent = `Laden fehlgeschlagen: ${message}`;
  } finally {
    setBusy(null);
  }
}

async function onClearCache(): Promise<void> {
  if (busy) return;
  const model = selectedModel();
  setBusy("load");
  try {
    if (loaded?.id === model.id) {
      await loaded.dispose();
      loaded = null;
      modelStatus.textContent = "Modell entladen.";
    }
    await clearModelCache(model.id);
    progress.hidden = true;
    await refreshCache();
    modelStatus.textContent = `Cache für ${model.label} geleert.`;
  } finally {
    setBusy(null);
  }
}

async function onAsk(question: string): Promise<void> {
  if (busy) return;
  setBusy("ask");
  resultPanel.hidden = false;
  statusLine.textContent = "Frage wird vorbereitet …";
  routeLine.textContent = "";
  showAnswer(null, "");
  summaryBlock.hidden = false;
  hitsBox.replaceChildren();
  resultPanel.scrollIntoView({ block: "nearest" });
  try {
    if (!session) await connect();
    if (!session) throw new Error("Der MCP-Server ist nicht verbunden.");
    const onCpu = device !== "webgpu";
    // Without WebGPU the model stays idle unless the person opts in.
    const model = loaded && (!onCpu || cpuSummary.checked) ? loaded : null;
    const outcome = await askLearn({
      question,
      tools: session.tools,
      callTool: async (name, args) => {
        const result = await callLearnTool(name, args);
        if (!session) await connect();
        return result;
      },
      routeWithModel: model?.device === "webgpu",
      generate: model
        ? (messages, maxNewTokens, onToken) => model.generate(messages, maxNewTokens, onToken)
        : null,
      onStatus: (status) => {
        statusLine.textContent = status;
      },
      onAnswerChunk: (chunk) => {
        answerBox.classList.remove("empty");
        answerBox.textContent = chunk;
      },
    });
    renderRoute(outcome.route, onCpu);
    renderHits(model || !onCpu ? outcome.hits : outcome.hits.slice(0, 3));
    if (!model && onCpu) {
      statusLine.textContent = `Treffer da. ${WEBGPU_HINT}, hier stehen die besten Treffer von Microsoft Learn.`;
      summaryBlock.hidden = true;
    } else if (!model) {
      statusLine.textContent = "Treffer da. Für eine Antwort zuerst ein Modell laden.";
      showAnswer(null, "Ohne geladenes Modell zeigen wir nur die Microsoft-Learn-Treffer.");
    } else if (outcome.answerError) {
      statusLine.textContent = "Treffer da. Die Modellantwort ist fehlgeschlagen.";
      showAnswer(null, outcome.answerError);
    } else {
      statusLine.textContent =
        outcome.route.source === "model"
          ? "Fertig. Das Modell hat das Werkzeug gewählt und die Antwort geschrieben."
          : onCpu
            ? `Fertig. ${DIRECT_SEARCH_CPU}, die Antwort kommt vom Modell.`
            : "Fertig. Die Werkzeugwahl fiel auf die direkte Suche zurück, die Antwort kommt vom Modell.";
      showAnswer(
        outcome.answer,
        "Die Antwort stützt sich nur auf die Auszüge unten, nicht auf das Trainingswissen allein.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    statusLine.textContent = "Die Frage konnte nicht beantwortet werden.";
    routeLine.textContent = message;
  } finally {
    setBusy(null);
  }
}

modelSelect.addEventListener("change", () => {
  store.set(STORAGE_KEY, modelSelect.value);
  if (loaded && loaded.id !== modelSelect.value) {
    modelStatus.textContent = "Ein anderes Modell ist noch im Speicher. Laden tauscht es aus.";
  }
  void refreshCache();
});

loadButton.addEventListener("click", () => {
  void onLoadModel();
});

clearButton.addEventListener("click", () => {
  void onClearCache();
});

mcpRetry.addEventListener("click", () => {
  void connect();
});

askForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const question = questionInput.value.trim();
  if (!question) return;
  void onAsk(question);
});

questionInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    askForm.requestSubmit();
  }
});

for (const chip of document.querySelectorAll<HTMLButtonElement>(".chip")) {
  chip.addEventListener("click", () => {
    const text = chip.dataset.question ?? chip.textContent ?? "";
    questionInput.value = text;
    void onAsk(text);
  });
}

installErrorBanner();
{
  // UI first, with a CPU-safe default. Runtime and cache checks follow in the background.
  const stored = store.get(STORAGE_KEY);
  fillModels(stored || CPU_DEFAULT_ID);
  markCpuOptional();
  markReady();
  void refreshCache();
  void Promise.allSettled([
    describeRuntime().then((runtime) => {
      device = runtime.device;
      runtimeNote.textContent = runtime.message;
      cpuOption.hidden = device === "webgpu";
      markCpuOptional();
      if (!stored && device === "webgpu") fillModels(GPU_DEFAULT_ID);
      return refreshCache();
    }),
    connect(),
  ]);
}
