import "../style.css";
import "../theme.css";
import { describeRuntime } from "../catalog";
import { AsrClient, type Device, type Lang, type Word } from "./asr.ts";
import { Recorder, Vad, decodeFile, encodeWav, rms, SAMPLE_RATE } from "./audio.ts";
import {
  clearSession, exportJson, importWordList, learnFromEdit, loadDict, loadSession, mergeDicts, saveSession, norm, parseDict, saveDict, stripEdgePunct,
  upsertRule, type Dict, type Entry,
} from "./dictionary.ts";
import { download, toJson, toMarkdown, toSrt, toTxt, toVtt } from "./export.ts";
import { DEFAULT_LLM, LLM_MODELS, LlmClient, type LlmModel } from "./llm.ts";
import { pickDtype } from "./guard.ts";
import { QUIET, isHallucination } from "./filter.ts";
import { confirmDialog, noticeDialog, openDialog, toast } from "../ui";
import { installErrorBanner, markReady, store, withTimeout } from "../safe";
import { runMode, type ModeDef, type ModesFile } from "./modes.ts";
import { buildSegments, clock, plainText, type Override, type Seg } from "./transcript.ts";

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const DATA = `${import.meta.env.BASE_URL}transkription/`;
const CACHE = "transformers-cache";

// ---------------------------------------------------------------- state
const asr = new AsrClient();
const llm = new LlmClient();
let hasWebGpu = false;
let storageOk = true;
let dict: Dict;
let words: Word[] = [];
let overrides: Override[] = [];
let segs: Seg[] = [];
let showRaw = false;
let selection: { a: number; b: number } | null = null;
let busy = false;
let currentAudio: Float32Array | null = null;
let audioUrl = "";
let activeJob: number | null = null;
type Capture = { recorder: Recorder; chunks: Float32Array[]; vad: Vad; finals: Promise<void>[]; counters: { finalPending: number; interimBusy: boolean }; };
let rec: Capture | null = null;
let interimText = "";
let interimFor = -1;
const finalized = new Set<number>();

const lang = (): Lang => ($<HTMLSelectElement>("#lang").value === "en" ? "en" : "de");
const say = (selector: string, text: string) => { $(selector).textContent = text; };

// ---------------------------------------------------------------- models
type AsrModel = { id: string; label: string; mb: number; wasmMb?: number; note: string };
const ASR_MODELS: AsrModel[] = [
  { id: "onnx-community/whisper-base_timestamped", label: "Schnell: Whisper base", mb: 206, wasmMb: 76, note: "Klein und schnell, bei Deutsch mittelmäßig." },
  { id: "onnx-community/whisper-small_timestamped", label: "Standard: Whisper small", mb: 586, note: "Deutlich besser bei Deutsch. Für WebGPU gedacht." },
  { id: "onnx-community/whisper-large-v3-turbo_timestamped", label: "Genau: Whisper large-v3-turbo", mb: 2900, note: "Sehr groß, kann das Speicherlimit des Browsers sprengen." },
];
const selectedModel = () => ASR_MODELS.find((m) => m.id === $<HTMLSelectElement>("#asr-model").value) ?? ASR_MODELS[0];
const device = (): Device => (hasWebGpu ? "webgpu" : "wasm");

type CacheState = { state: "hit" | "partial" | "miss" | "unknown"; bytes: number };

async function inspectCacheNow(modelId: string): Promise<CacheState> {
  const cache = await caches.open(CACHE);
  let bytes = 0, any = false, encoder = false, decoder = false;
  for (const request of await cache.keys()) {
    const url = decodeURIComponent(request.url);
    if (!url.includes(modelId)) continue;
    any = true;
    if (url.includes("encoder_model")) encoder = true;
    if (url.includes("decoder_model_merged")) decoder = true;
    bytes += Number((await cache.match(request))?.headers.get("content-length") || 0);
  }
  return { state: encoder && decoder ? "hit" : any ? "partial" : "miss", bytes };
}

function inspectCache(modelId: string): Promise<CacheState> {
  if (!("caches" in globalThis)) return Promise.resolve({ state: "miss", bytes: 0 });
  return withTimeout(inspectCacheNow(modelId), 3000, { state: "unknown", bytes: 0 });
}

const downloadMb = (m: AsrModel) => (!hasWebGpu && m.wasmMb ? m.wasmMb : m.mb);

async function refreshCache(): Promise<void> {
  const model = selectedModel();
  const report = await inspectCache(model.id);
  const line = $("#asr-cache");
  line.classList.remove("hit", "partial", "miss", "unknown");
  line.classList.add(report.state);
  const mb = report.bytes ? ` · ${Math.round(report.bytes / 1048576)} MB` : "";
  line.textContent =
    report.state === "hit" ? `Im Cache${mb}` : report.state === "partial" ? "Unvollständig im Cache. Erneutes Laden setzt fort." : report.state === "unknown" ? "Cache-Status unbekannt. Laden bleibt möglich." : `Nicht im Cache. Download etwa ${downloadMb(model)} MB.`;
  const cpuWarn = !hasWebGpu && model.id !== ASR_MODELS[0].id ? " Ohne WebGPU ist dieses Modell sehr langsam." : "";
  say("#asr-note", model.note + cpuWarn);
}

async function loadAsr(): Promise<boolean> {
  if (busy) return false;
  const model = selectedModel();
  if (model.id === ASR_MODELS[2].id && !(await confirmDialog({
    title: "Sehr großes Modell laden?",
    text: "Whisper large-v3-turbo ist etwa 2,9 GB groß. Das kann das Speicherlimit deines Browsers überschreiten, vor allem auf dem Handy. Whisper small ist die sicherere Wahl.",
    ok: "Trotzdem laden",
  }))) return false;
  if (!hasWebGpu && model.id !== ASR_MODELS[0].id && !(await confirmDialog({
    title: "Das wird langsam",
    text: "Ohne WebGPU läuft dieses Modell auf der CPU und braucht lange. Whisper base ist dafür die bessere Wahl.",
    ok: "Trotzdem laden",
  }))) return false;
  busy = true;
  $("#asr-progress").hidden = false;
  say("#asr-status", "");
  try {
    try { void navigator.storage?.persist?.(); } catch { /* ignore */ }
    const used = await asr.load(model.id, device(), {
      onProgress: (p) => { $<HTMLElement>("#asr-bar").style.width = `${p.percent}%`; say("#asr-label", p.label); },
      onNotice: (message) => say("#asr-status", message),
    });
    store.set("tr-model", model.id);
    say("#asr-status", `Bereit: ${model.label} auf ${used.toUpperCase()}.`);
    say("#input-status", "Modell bereit. Datei wählen oder Aufnahme starten.");
    await refreshCache();
    return true;
  } catch (error) {
    say("#asr-status", `Laden fehlgeschlagen: ${error instanceof Error ? error.message : String(error)} Bitte Verbindung prüfen und erneut laden.`);
    return false;
  } finally {
    busy = false;
  }
}

async function clearAsrCache(): Promise<void> {
  const model = selectedModel();
  if (asr.modelId === model.id) asr.unload();
  if ("caches" in globalThis) {
    const cache = await caches.open(CACHE);
    for (const request of await cache.keys()) if (decodeURIComponent(request.url).includes(model.id)) await cache.delete(request);
  }
  $("#asr-progress").hidden = true;
  say("#asr-status", `Cache für ${model.label} geleert.`);
  await refreshCache();
}

// ---------------------------------------------------------------- transcript view
let renderQueued = false;
function render(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderNow(); });
}

let sessionTimer = 0;
function persistSession(): void {
  if (!storageOk || !words.length) return;
  clearTimeout(sessionTimer);
  sessionTimer = window.setTimeout(() => {
    void saveSession({ words, overrides, lang: lang(), model: asr.modelId || selectedModel().id, savedAt: new Date().toISOString() }).catch(() => undefined);
  }, 800);
}

function persistNow(): void {
  if (!storageOk || !words.length) return;
  clearTimeout(sessionTimer);
  void saveSession({ words, overrides, lang: lang(), model: asr.modelId || selectedModel().id, savedAt: new Date().toISOString() }).catch(() => undefined);
}
window.addEventListener("pagehide", persistNow);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") persistNow(); });

function renderNow(): void {
  persistSession();
  segs = buildSegments(words, dict, lang(), overrides);
  const box = $("#transcript");
  box.classList.toggle("raw", showRaw);
  box.replaceChildren();
  if (segs.length === 0 && !interimText) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Noch kein Transkript.";
    box.append(empty);
    return;
  }
  for (const seg of segs) {
    const row = document.createElement("div");
    row.className = "seg";
    const time = document.createElement("button");
    time.type = "button";
    time.className = "time";
    time.textContent = clock(seg.start);
    time.dataset.t = String(seg.start);
    const text = document.createElement("span");
    text.className = "words";
    for (const unit of seg.units) {
      const span = document.createElement("span");
      span.className = "u";
      if (!showRaw && unit.kind === "rule") { span.classList.add("u-rule"); span.title = `Regel: ${unit.from} → ${unit.text}`; }
      if (!showRaw && unit.kind === "local") { span.classList.add("u-local"); span.title = `Nur hier: ${unit.raw} → ${unit.text}`; }
      if (selection && unit.a >= selection.a && unit.b <= selection.b) span.classList.add("sel");
      span.dataset.a = String(unit.a);
      span.dataset.b = String(unit.b);
      span.textContent = showRaw ? unit.raw : unit.text;
      text.append(span, " ");
    }
    row.append(time, text);
    box.append(row);
  }
  if (interimText) {
    const row = document.createElement("div");
    row.className = "seg interim";
    const mark = document.createElement("span");
    mark.className = "time";
    mark.textContent = "…";
    const text = document.createElement("span");
    text.className = "words";
    text.textContent = interimText;
    row.append(mark, text);
    box.append(row);
  }
  box.scrollTop = box.scrollHeight;
}

$("#transcript").addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (target.classList.contains("time")) {
    const player = $<HTMLAudioElement>("#player");
    if (!player.hidden) { player.currentTime = Number(target.dataset.t); void player.play(); }
    return;
  }
  const unit = target.closest<HTMLElement>(".u");
  if (!unit || showRaw) return;
  const a = Number(unit.dataset.a), b = Number(unit.dataset.b);
  if (event.shiftKey && selection) {
    const seg = segs.find((s) => a >= s.a && b <= s.b);
    if (seg && selection.a >= seg.a && selection.b <= seg.b) selection = { a: Math.min(a, selection.a), b: Math.max(b, selection.b) };
    else selection = { a, b };
  } else selection = { a, b };
  openEditor();
  render();
});

function selectedUnits() {
  if (!selection) return [];
  return segs.flatMap((s) => s.units).filter((u) => selection && u.a >= selection.a && u.b <= selection.b);
}

function openEditor(): void {
  const units = selectedUnits();
  if (!units.length) return;
  $("#editor").hidden = false;
  say("#editor-raw", units.map((u) => u.raw).join(" "));
  const input = $<HTMLInputElement>("#editor-input");
  input.value = units.map((u) => u.text).join(" ");
  say("#editor-note", "");
  input.focus();
  input.select();
}

function closeEditor(): void {
  selection = null;
  $("#editor").hidden = true;
  render();
}

let saveTimer = 0;
function persistDict(): void {
  dict.updatedAt = new Date().toISOString();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveDict(dict).catch(() => undefined), 400);
  renderDict();
}

function dropOverlapping(a: number, b: number): void {
  overrides = overrides.filter((o) => o.b <= a || o.a >= b);
}

async function applyEdit(mode: "always" | "here" | "exact"): Promise<void> {
  const units = selectedUnits();
  if (!selection || !units.length) return;
  const { a, b } = selection;
  const input = norm($<HTMLInputElement>("#editor-input").value);
  const rawText = units.map((u) => u.raw).join(" ");
  if (!input) return;
  if (mode === "here") {
    dropOverlapping(a, b);
    overrides.push({ a, b, text: input });
    say("#editor-note", `Nur in diesem Transkript: ${rawText} → ${input}`);
    closeEditor();
    return;
  }
  const trail = rawText.match(/[^\p{L}\p{N}]+$/u)?.[0] ?? "";
  let correct = input;
  if (trail && correct.endsWith(trail)) correct = correct.slice(0, -trail.length);
  const wrong = stripEdgePunct(rawText);
  if (!correct || !wrong || wrong === correct) { say("#editor-note", "Keine Änderung, nichts gemerkt."); return; }
  const reason = learnFromEdit(wrong, correct)[0]?.reason;
  if (reason) {
    const go = await confirmDialog({
      title: "Häufiges Wort als Regel?",
      text: `${reason}\n\n„${wrong}“ würde künftig überall durch „${correct}“ ersetzt. „Nur hier“ ändert dagegen nur dieses Transkript.`,
      ok: "Trotzdem merken",
    });
    if (!go) return;
  }
  const only = units.length === 1 && units[0].kind === "rule" ? dict.entries.find((e: Entry) => e.id === units[0].entryId) : undefined;
  if (only && mode === "always") {
    only.correct = correct;
    only.uses += 1;
    only.lastUsedAt = new Date().toISOString();
  } else {
    upsertRule(dict, wrong, correct, mode === "exact" ? { ignoreCase: false } : {});
  }
  dropOverlapping(a, b);
  persistDict();
  say("#editor-note", `Gemerkt: ${wrong} → ${correct}`);
  closeEditor();
}

$("#editor").addEventListener("submit", (event) => { event.preventDefault(); void applyEdit("always"); });
$("#ed-here").addEventListener("click", () => void applyEdit("here"));
$("#ed-exact").addEventListener("click", () => void applyEdit("exact"));
$("#ed-cancel").addEventListener("click", closeEditor);
$("#view-toggle").addEventListener("click", () => {
  showRaw = !showRaw;
  $("#view-toggle").textContent = `Anzeige: ${showRaw ? "Roh" : "Korrigiert"}`;
  if (showRaw) { selection = null; $("#editor").hidden = true; }
  render();
});
$("#clear-transcript").addEventListener("click", () => {
  words = []; overrides = []; selection = null; currentAudio = null;
  clearTimeout(sessionTimer);
  void clearSession().catch(() => undefined);
  setInterim("");
  $("#editor").hidden = true;
  $("#retry").hidden = true;
  render();
});
$("#lang").addEventListener("change", () => { render(); if (currentAudio) $("#retry").hidden = false; });

// ---------------------------------------------------------------- input
function setBusy(on: boolean): void {
  $("#cancel").hidden = !on || activeJob === null;
  $("#job-progress").hidden = !on;
  $<HTMLButtonElement>("#file-pick").disabled = on;
  $<HTMLButtonElement>("#rec").disabled = on && !rec;
}

function setAudio(blob: Blob): void {
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = URL.createObjectURL(blob);
  const player = $<HTMLAudioElement>("#player");
  player.src = audioUrl;
  player.hidden = false;
  const save = $<HTMLAnchorElement>("#save-audio");
  save.href = audioUrl;
  save.hidden = blob.type !== "audio/wav";
}

function setInterim(text: string, forStart = -1): void {
  if (interimText === text && interimFor === forStart) return;
  interimText = text;
  interimFor = text ? forStart : -1;
  render();
}

function pushWords(incoming: Word[], done?: number, total?: number, level?: number): void {
  if (done !== undefined && total) $<HTMLElement>("#job-bar").style.width = `${Math.min(100, (done / total) * 100)}%`;
  if (isHallucination(incoming.map((w) => w.raw), level)) return;
  words.push(...incoming);
  render();
}

async function transcribeAudio(audio: Float32Array): Promise<void> {
  if (!asr.loaded) { say("#input-status", "Bitte zuerst ein Modell laden."); return; }
  currentAudio = audio;
  words = []; overrides = []; selection = null;
  $("#editor").hidden = true;
  render();
  const job = asr.transcribe(audio.slice(), lang(), 0, (w, done, total) => {
    pushWords(w, done, total);
    say("#input-status", `Transkribiert: ${clock(done)} von ${clock(total)}`);
  });
  activeJob = job.id;
  setBusy(true);
  try {
    await job.finished;
    say("#input-status", words.length ? "Fertig. Falsche Wörter lassen sich anklicken." : "Keine Sprache erkannt.");
    persistNow();
  } catch (error) {
    say("#input-status", `Fehler: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    activeJob = null;
    setBusy(false);
    $("#retry").hidden = false;
  }
}

async function handleFile(file: File): Promise<void> {
  if (busy || rec) return;
  say("#input-status", `Dekodiere ${file.name} …`);
  try {
    setAudio(file);
    const audio = await decodeFile(file);
    await transcribeAudio(audio);
  } catch (error) {
    say("#input-status", error instanceof Error ? error.message : String(error));
  }
}

$("#file-pick").addEventListener("click", () => $<HTMLInputElement>("#file").click());
$("#file").addEventListener("change", (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file) void handleFile(file);
  (event.target as HTMLInputElement).value = "";
});
const drop = $("#drop");
drop.addEventListener("dragover", (event) => { event.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  drop.classList.remove("over");
  const file = (event as DragEvent).dataTransfer?.files[0];
  if (file) void handleFile(file);
});
$("#cancel").addEventListener("click", () => { if (activeJob !== null) asr.cancel(activeJob); });
$("#retry").addEventListener("click", () => { if (currentAudio && !busy) void transcribeAudio(currentAudio); });

function captureStatus(): void {
  if (!rec) return;
  const working = rec.counters.finalPending > 0 || rec.counters.interimBusy;
  say("#input-status", working ? "Erkennt Text …" : "Hört zu …");
}

/** Final transcription of one finished speech segment. Replaces the grey interim text of that segment. */
function runFinal(state: Capture, audio: Float32Array, start: number): Promise<void> {
  const level = rms(audio);
  finalized.add(start);
  state.counters.finalPending++;
  captureStatus();
  const job = asr.transcribe(audio, lang(), start, (w) => {
    pushWords(w, undefined, undefined, level);
    if (interimFor === start) setInterim("");
  });
  return job.finished
    .catch((error: unknown) => { say("#input-status", `Fehler: ${error instanceof Error ? error.message : String(error)}`); })
    .finally(() => {
      state.counters.finalPending--;
      if (interimFor === start) setInterim("");
      captureStatus();
    });
}

/** Re-transcribes only the part of the running segment that is not final yet. */
function runInterim(state: Capture, snap: { start: number; audio: Float32Array }): void {
  const level = rms(snap.audio);
  state.counters.interimBusy = true;
  captureStatus();
  let text = "";
  const job = asr.transcribe(snap.audio, lang(), snap.start, (w) => { text += (text ? " " : "") + w.map((x) => x.raw).join(" "); });
  void job.finished
    .then(() => {
      const clean = text.replace(/\s+/g, " ").trim();
      if (clean && !finalized.has(snap.start) && !isHallucination([clean], level)) setInterim(clean, snap.start);
    })
    .catch(() => undefined)
    .finally(() => { state.counters.interimBusy = false; captureStatus(); });
}

async function startCapture(): Promise<void> {
  if (busy || rec) return;
  if (!asr.loaded) {
    say("#input-status", "Spracherkennung wird geladen …");
    if (!(await loadAsr())) { say("#input-status", "Ohne geladenes Modell keine Aufnahme. Bitte Modell laden."); return; }
  }
  const recorder = new Recorder();
  const vad = new Vad();
  const state: Capture = { recorder, chunks: [], vad, finals: [], counters: { finalPending: 0, interimBusy: false } };
  let lastInterimAt = 0;
  words = []; overrides = []; selection = null; currentAudio = null;
  finalized.clear();
  setInterim("");
  $("#editor").hidden = true;
  $("#copy-row").hidden = true;
  render();
  // On WebGPU a new grey result every 3 s, on the CPU as soon as the previous run is done (never in parallel).
  const interval = hasWebGpu ? 3 : 1.5;
  try {
    await recorder.start((chunk) => {
      state.chunks.push(chunk);
      $<HTMLElement>("#meter-bar").style.width = `${Math.min(100, rms(chunk) * 400)}%`;
      for (const seg of vad.push(chunk)) {
        if (rms(seg.audio) < QUIET) { if (interimFor === seg.start) setInterim(""); continue; }
        state.finals.push(runFinal(state, seg.audio, seg.start));
      }
      const snap = vad.snapshot();
      if (!snap) { lastInterimAt = 0; return; }
      if (!state.counters.interimBusy && state.counters.finalPending === 0 && snap.seconds - lastInterimAt >= interval && rms(snap.audio) >= QUIET) {
        lastInterimAt = snap.seconds;
        runInterim(state, snap);
      }
    });
  } catch (error) {
    say("#input-status", error instanceof Error ? error.message : String(error));
    await recorder.stop();
    return;
  }
  rec = state;
  $("#rec").textContent = "Aufnahme stoppen";
  $("#rec").classList.add("recording");
  captureStatus();
}

async function stopCapture(copy: AutoCopy | null): Promise<void> {
  const state = rec;
  if (!state) { copy?.cancel(); return; }
  rec = null;
  await state.recorder.stop();
  $<HTMLElement>("#meter-bar").style.width = "0";
  $("#rec").textContent = "Aufnahme starten";
  $("#rec").classList.remove("recording");
  const total = state.chunks.reduce((n, c) => n + c.length, 0);
  const audio = new Float32Array(total);
  let at = 0;
  for (const chunk of state.chunks) { audio.set(chunk, at); at += chunk.length; }
  if (!total) { say("#input-status", "Keine Aufnahme."); copy?.cancel(); return; }
  setAudio(encodeWav(audio));
  // Finish the rest right away.
  const last = state.vad.flush();
  if (last && rms(last.audio) >= QUIET) state.finals.push(runFinal(state, last.audio, last.start));
  say("#input-status", "Schließt den letzten Abschnitt ab …");
  await Promise.allSettled(state.finals);
  setInterim("");
  currentAudio = audio;
  $("#retry").hidden = false;
  say("#input-status", words.length ? `Fertig (${clock(total / SAMPLE_RATE)}). Falsche Wörter lassen sich anklicken.` : "Keine Sprache erkannt.");
  persistNow();
  await copy?.finish();
}

// ---------------------------------------------------------------- copy after recording
type AutoCopy = { finish(): Promise<void>; cancel(): void };

function currentText(kind: string): string {
  if (kind === "raw") return words.map((w) => w.raw).join(" ").replace(/\s+/g, " ").trim();
  segs = buildSegments(words, dict, lang(), overrides);
  return plainText(segs, true).trim();
}

async function textToCopy(kind: string): Promise<string> {
  if (kind === "style" && activeMode !== "raw") {
    const result = await runStyle();
    if (result) return result;
    throw new Error("Der Schreibstil konnte nicht erzeugt werden.");
  }
  return currentText(kind === "raw" ? "raw" : "corrected");
}

/**
 * Safari only allows clipboard writes inside a user gesture. So this is called synchronously from the
 * stop click: it hands the browser a promise that resolves once the transcript is ready.
 */
function beginAutoCopy(): AutoCopy | null {
  if (store.get("tr-autocopy") !== "1") return null;
  const kind = store.get("tr-copywhat") || "corrected";
  let resolveText!: (text: string) => void;
  let rejectText!: (error: unknown) => void;
  const textPromise = new Promise<string>((resolve, reject) => { resolveText = resolve; rejectText = reject; });
  textPromise.catch(() => undefined);
  let written: Promise<boolean> = Promise.resolve(false);
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({ "text/plain": textPromise.then((text) => new Blob([text], { type: "text/plain" })) });
      written = navigator.clipboard.write([item]).then(() => true, () => false);
    }
  } catch { /* fall through to writeText */ }
  return {
    cancel: () => rejectText(new Error("abgebrochen")),
    async finish() {
      let text = "";
      try {
        text = await textToCopy(kind);
        if (!text) throw new Error("leer");
        resolveText(text);
      } catch (error) {
        rejectText(error);
        say("#input-status", "Es gab keinen Text zum Kopieren.");
        return;
      }
      let ok = await written;
      if (!ok) {
        try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
      }
      if (ok) toast("Kopiert");
      else showBigCopy(text);
    },
  };
}

function showBigCopy(text: string): void {
  $("#copy-row").hidden = false;
  $<HTMLButtonElement>("#copy-big").onclick = () => {
    void navigator.clipboard.writeText(text).then(() => { toast("Kopiert"); $("#copy-row").hidden = true; }, () => say("#input-status", "Kopieren wurde vom Browser blockiert. Der Text steht im Transkript und lässt sich dort markieren."));
  };
}

$("#rec").addEventListener("click", () => {
  if (rec) {
    const copy = beginAutoCopy(); // must run synchronously inside this click
    void stopCapture(copy);
  } else void startCapture();
});

// ---------------------------------------------------------------- dictionary panel
function renderDict(): void {
  const query = $<HTMLInputElement>("#dict-search").value.trim().toLowerCase();
  const list = $("#dict-list");
  list.replaceChildren();
  const entries = dict.entries.filter((e) => !query || [e.correct, ...e.wrong].some((t) => t.toLowerCase().includes(query)));
  say("#dict-count", `${entries.length} von ${dict.entries.length} Einträgen`);
  for (const entry of entries) {
    const item = document.createElement("li");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = entry.enabled;
    check.title = "Aktiv";
    check.addEventListener("change", () => { entry.enabled = check.checked; persistDict(); render(); });
    const what = document.createElement("span");
    what.className = "what";
    what.textContent = entry.correct;
    const small = document.createElement("small");
    small.textContent = `${entry.wrong.join(", ") || "nur Schreibweise"} · ${entry.uses}×`;
    what.append(small);
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "✎";
    edit.title = "Bearbeiten";
    edit.addEventListener("click", async () => {
      const form = document.createElement("div");
      form.className = "dialog-form";
      const mk = (label: string, value: string) => {
        const wrap = document.createElement("label");
        wrap.className = "field";
        const span = document.createElement("span");
        span.textContent = label;
        const input = document.createElement("input");
        input.type = "text";
        input.value = value;
        wrap.append(span, input);
        form.append(wrap);
        return input;
      };
      const correctInput = mk("Richtige Schreibweise", entry.correct);
      const wrongInput = mk("Falsche Varianten, mit Komma getrennt", entry.wrong.join(", "));
      const action = await openDialog<"save" | "cancel">({
        title: "Eintrag bearbeiten",
        body: form,
        actions: [{ label: "Abbrechen", value: "cancel" }, { label: "Sichern", value: "save", kind: "primary" }],
        dismiss: "cancel",
        focus: 1,
      });
      if (action !== "save") return;
      entry.correct = norm(correctInput.value) || entry.correct;
      entry.wrong = wrongInput.value.split(",").map(norm).filter(Boolean);
      persistDict(); render();
    });
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.title = "Löschen";
    del.addEventListener("click", async () => {
      if (!(await confirmDialog({ title: "Eintrag löschen?", text: `„${entry.correct}“ wird aus dem Wörterbuch entfernt.`, ok: "Löschen", danger: true }))) return;
      dict.entries = dict.entries.filter((e) => e !== entry);
      persistDict(); render();
    });
    const hit = document.createElement("label");
    hit.className = "hit";
    hit.append(check);
    item.append(hit, what, edit, del);
    list.append(item);
  }
}

async function fetchStarter(): Promise<Dict> {
  const response = await fetch(`${DATA}woerterbuch-start.json`);
  if (!response.ok) throw new Error(`Startwörterbuch nicht ladbar (${response.status})`);
  return parseDict(await response.text());
}

$("#dict-search").addEventListener("input", renderDict);
$("#dict-export").addEventListener("click", () => download("woerterbuch.json", exportJson(dict), "application/json"));
$("#dict-import").addEventListener("click", () => $<HTMLInputElement>("#dict-file").click());
$("#dict-file").addEventListener("change", async (event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const incoming = parseDict(await file.text());
    const choice = await openDialog<"merge" | "replace" | "cancel">({
      title: "Wörterbuch importieren",
      body: `Die Datei enthält ${incoming.entries.length} Einträge, dein Wörterbuch hat ${dict.entries.length}.\n\nZusammenführen behält deine Einträge und ergänzt die neuen. Ersetzen löscht dein aktuelles Wörterbuch.`,
      actions: [
        { label: "Abbrechen", value: "cancel" },
        { label: "Ersetzen", value: "replace" },
        { label: "Zusammenführen", value: "merge", kind: "primary" },
      ],
      dismiss: "cancel",
      focus: 2,
    });
    if (choice === "cancel") return;
    dict = choice === "merge" ? mergeDicts(dict, incoming) : incoming;
    persistDict(); render();
    toast(choice === "merge" ? "Zusammengeführt" : "Ersetzt");
  } catch (error) {
    void noticeDialog("Import fehlgeschlagen", `${error instanceof Error ? error.message : String(error)}\n\nBitte eine JSON-Datei verwenden, die aus diesem Wörterbuch exportiert wurde.`);
  }
});
$("#dict-words-add").addEventListener("click", () => {
  const area = $<HTMLTextAreaElement>("#dict-words");
  const added = importWordList(dict, area.value);
  area.value = "";
  say("#dict-count", `${added} Wörter hinzugefügt`);
  persistDict(); render();
});
$("#dict-reset").addEventListener("click", async () => {
  if (!(await confirmDialog({ title: "Starter-Einträge zurücksetzen?", text: "Die mitgelieferten Einträge werden wiederhergestellt. Eigene Einträge bleiben erhalten.", ok: "Zurücksetzen" }))) return;
  try {
    const starter = await fetchStarter();
    dict.entries = [...dict.entries.filter((e) => e.source !== "starter"), ...starter.entries];
    persistDict(); render();
  } catch (error) {
    void noticeDialog("Zurücksetzen fehlgeschlagen", `${error instanceof Error ? error.message : String(error)}\n\nBitte Verbindung prüfen und erneut versuchen.`);
  }
});

// ---------------------------------------------------------------- export
const meta = () => ({ lang: lang(), model: asr.modelId || selectedModel().id, device: asr.loaded ? asr.device : device() });
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-export]")) {
  button.addEventListener("click", async () => {
    if (!words.length) { say("#input-status", "Es gibt noch nichts zu exportieren."); return; }
    const kind = button.dataset.export;
    const done = styleList().filter((s) => results.get(s.key)?.text).map((s) => ({ name: s.name, text: results.get(s.key)!.text }));
    if (kind === "copy") { await navigator.clipboard?.writeText(plainText(segs, true)); say("#input-status", "Text kopiert."); }
    else if (kind === "txt") download(`transkript-${stamp()}.txt`, toTxt(segs, false));
    else if (kind === "txt-time") download(`transkript-${stamp()}.txt`, toTxt(segs, true));
    else if (kind === "srt") download(`transkript-${stamp()}.srt`, toSrt(segs, words), "application/x-subrip");
    else if (kind === "vtt") download(`transkript-${stamp()}.vtt`, toVtt(segs, words), "text/vtt");
    else if (kind === "json") download(`transkript-${stamp()}.json`, toJson(segs, words, meta()), "application/json");
    else if (kind === "md") download(`transkript-${stamp()}.md`, toMarkdown(segs, meta(), done), "text/markdown");
  });
}

// ---------------------------------------------------------------- writing styles
let cfg: ModesFile | null = null;
let activeMode = "raw";
let abort: AbortController | null = null;
const results = new Map<string, { text: string; input: string }>();

const hash = (text: string) => { let h = 5381; for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0; return String(h); };
const outLang = () => ($<HTMLSelectElement>("#style-lang").value === "en" ? "en" : "de");
const density = () => $<HTMLSelectElement>("#style-density").value;

function modeDef(id: string): ModeDef | null {
  if (!cfg) return null;
  if (id === "custom") {
    const name = $<HTMLInputElement>("#custom-name").value.trim() || "Eigener Stil";
    return { ...cfg.customModeTemplate, id: "custom", name: { de: name, en: name }, instructions: $<HTMLTextAreaElement>("#custom-text").value.trim() };
  }
  return cfg.modes.find((m) => m.id === id) ?? null;
}

function styleList(): Array<{ id: string; name: string; key: string }> {
  if (!cfg) return [];
  const ids = [...cfg.modes.map((m) => m.id), "custom"];
  return ids.map((id) => ({ id, name: id === "custom" ? "Eigene" : cfg!.modes.find((m) => m.id === id)!.name.de, key: `${id}|${outLang()}|${id === "emoji" ? density() : ""}` }));
}

function renderTabs(): void {
  const tabs = $("#style-tabs");
  tabs.replaceChildren();
  for (const style of styleList()) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "tab";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(style.id === activeMode));
    tab.textContent = style.name;
    tab.addEventListener("click", () => { activeMode = style.id; renderTabs(); showStyle(); });
    tabs.append(tab);
  }
  $("#density-field").hidden = activeMode !== "emoji";
  $("#custom-fields").hidden = activeMode !== "custom";
}

function showStyle(): void {
  const mode = modeDef(activeMode);
  const out = $("#style-out");
  const run = $<HTMLButtonElement>("#style-run");
  const needsGpu = !!mode?.usesLLM && !hasWebGpu;
  run.disabled = needsGpu;
  const style = styleList().find((s) => s.id === activeMode);
  if (!style) { out.classList.add("empty"); out.textContent = "Schreibstile werden geladen …"; run.disabled = true; return; }
  const cached = results.get(style.key);
  const current = hash(plainText(segs, true));
  out.classList.toggle("empty", !cached);
  out.textContent = needsGpu ? "Braucht WebGPU (Modell ca. 1 GB). Dieser Browser bietet es nicht." : cached ? cached.text : "Noch nichts erzeugt.";
  say("#style-status", cached && cached.input !== current ? "Veraltet: das Transkript hat sich geändert. Neu erzeugen." : "");
  run.textContent = cached ? "Neu erzeugen" : "Erzeugen";
  renderTabsState();
}
function renderTabsState(): void { $("#density-field").hidden = activeMode !== "emoji"; $("#custom-fields").hidden = activeMode !== "custom"; }

const sizeLabel = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1).replace(".", ",")} GB` : `${mb} MB`);
const llmChoice = (): LlmModel => LLM_MODELS.find((m) => m.id === store.get("tr-llm-model")) ?? DEFAULT_LLM;

async function llmCached(model: LlmModel): Promise<boolean> {
  if (!("caches" in globalThis)) return false;
  return withTimeout(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const request of await cache.keys()) {
        const url = decodeURIComponent(request.url);
        if (url.includes(model.id) && url.includes("model_q4f16")) return true;
      }
      return false;
    })(),
    3000,
    false,
  );
}

/** Asks once, on the page, which second model to download. Returns null for "Nur Original nutzen". */
async function askLlmConsent(initial: LlmModel): Promise<LlmModel | null> {
  let picked = initial;
  const body = document.createElement("div");
  const p = document.createElement("p");
  p.textContent =
    "Das Umschreiben in einen Schreibstil (Überarbeitet, Ruhig, Emoji …) übernimmt ein zweites KI-Modell. Es wird einmalig heruntergeladen und bleibt danach im Browser gespeichert. Beim nächsten Mal startet es ohne Download. Alles läuft lokal auf deinem Gerät, dein Text verlässt es nicht. Tipp: Beim ersten Laden möglichst WLAN nutzen.";
  const group = document.createElement("div");
  group.className = "radios";
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "Sprachmodell");
  let confirmButton: HTMLButtonElement | null = null;
  const setLabel = () => { if (confirmButton) confirmButton.textContent = `Einmalig laden (ca. ${sizeLabel(picked.mb)})`; };
  for (const model of LLM_MODELS) {
    const label = document.createElement("label");
    label.className = "radio";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "llm-model";
    input.checked = model.id === initial.id;
    input.addEventListener("change", () => { picked = model; setLabel(); });
    const text = document.createElement("span");
    text.textContent = `${model.label}, ca. ${sizeLabel(model.mb)}`;
    label.append(input, text);
    group.append(label);
  }
  body.append(p, group);
  const answer = await openDialog<"load" | "original">({
    title: "Schreibstile brauchen ein zweites KI-Modell",
    body,
    actions: [
      { label: "Nur Original nutzen", value: "original" },
      { label: "Einmalig laden", value: "load", kind: "primary" },
    ],
    dismiss: "original",
    onMount: ({ buttons }) => { confirmButton = buttons[1]; setLabel(); },
  });
  return answer === "load" ? picked : null;
}

/** q4f16 only when the GPU has fp16 shaders; Safari starts with q4 because its fp16 shaders sometimes give garbage. */
async function chooseDtype(): Promise<"q4" | "q4f16"> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
    const adapter = await withTimeout(gpu?.requestAdapter() ?? Promise.resolve(null), 2500, null);
    return pickDtype(!!adapter?.features.has("shader-f16"), navigator.userAgent);
  } catch { return "q4"; }
}

/** Makes sure the style model is loaded. Shows the consent dialog only when a download is needed. */
async function ensureLlm(): Promise<boolean> {
  if (!hasWebGpu) return false;
  let model = llmChoice();
  if (llm.loaded && llm.modelId === model.id) return true;
  const dtype = await chooseDtype();
  const cached = await llmCached(model);
  if (!cached && store.get("tr-llm-consent") !== model.id) {
    const picked = await askLlmConsent(model);
    if (!picked) {
      activeMode = "raw";
      renderTabs();
      say("#style-status", "Es bleibt beim Original.");
      return false;
    }
    model = picked;
    store.set("tr-llm-model", model.id);
    store.set("tr-llm-consent", model.id);
  }
  const fromCache = cached || (await llmCached(model));
  $("#llm-progress").hidden = false;
  $<HTMLElement>("#llm-bar").style.width = "0%";
  say("#llm-label", fromCache ? "Sprachmodell wird aus dem Cache geladen …" : "Sprachmodell wird geladen: 0 %");
  try {
    try { void navigator.storage?.persist?.(); } catch { /* ignore */ }
    await llm.load(model.id, dtype, (p) => {
      $<HTMLElement>("#llm-bar").style.width = `${p.percent}%`;
      say("#llm-label", fromCache ? "Sprachmodell wird aus dem Cache geladen …" : `Sprachmodell wird geladen: ${p.percent} % · ${Math.round((p.percent * model.mb) / 100)} von ${model.mb} MB`);
    });
    say("#style-status", `Sprachmodell bereit (${dtype === "q4f16" ? "q4f16, schnell" : "q4, kompatibel"}).`);
    return true;
  } catch (error) {
    if ((error as Error)?.name === "AbortError") say("#style-status", "Download abgebrochen. Du kannst ihn jederzeit neu starten.");
    else say("#style-status", `Das Sprachmodell konnte nicht geladen werden: ${error instanceof Error ? error.message : String(error)} Bitte Verbindung prüfen und erneut versuchen.`);
    return false;
  } finally {
    $("#llm-progress").hidden = true;
  }
}

async function runStyle(): Promise<string | null> {
  const mode = modeDef(activeMode);
  if (!mode || !cfg) return null;
  segs = buildSegments(words, dict, lang(), overrides);
  const text = plainText(segs, true).trim();
  if (!text) { say("#style-status", "Es gibt noch kein Transkript."); return null; }
  if (mode.id === "custom" && !mode.instructions) { say("#style-status", "Bitte eine Anweisung eingeben."); return null; }
  const style = styleList().find((s) => s.id === activeMode)!;
  abort = new AbortController();
  $("#style-stop").hidden = false;
  $<HTMLButtonElement>("#style-run").disabled = true;
  try {
    if (mode.usesLLM && !(await ensureLlm())) return null;
    const out = $("#style-out");
    out.classList.remove("empty");
    let streamed = "";
    let notice = "";
    const result = await runMode(mode, text, {
      cfg, dict, outputLanguage: outLang(), emojiDensity: density(), signal: abort.signal,
      chunkChars: llmChoice().chunkChars, largeModel: llmChoice().large,
      onNotice: (message) => { notice = message; say("#style-status", message); },
      generate: llm.generate((chunk) => { streamed += chunk; out.textContent = streamed; }),
      onProgress: (done, total) => { streamed = ""; say("#style-status", (total > 1 ? `Teil ${done} von ${total} fertig` : "Fertig") + (notice ? ` · ${notice}` : "")); },
    });
    results.set(style.key, { text: result, input: hash(text) });
    return result;
  } catch (error) {
    if ((error as Error).name === "AbortError") say("#style-status", "Abgebrochen.");
    else say("#style-status", `Fehler: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    abort = null;
    $("#style-stop").hidden = true;
    showStyle();
  }
}

$("#style-run").addEventListener("click", () => void runStyle());
$("#llm-cancel").addEventListener("click", () => llm.cancelLoad());
$("#style-stop").addEventListener("click", () => abort?.abort());
$("#style-copy").addEventListener("click", () => {
  const style = styleList().find((s) => s.id === activeMode);
  const text = (style && results.get(style.key)?.text) || "";
  if (text) void navigator.clipboard?.writeText(text);
});
for (const id of ["#style-lang", "#style-density", "#custom-name", "#custom-text"]) $(id).addEventListener("change", showStyle);

// ---------------------------------------------------------------- start
$("#asr-load").addEventListener("click", () => void loadAsr());
$("#asr-clear").addEventListener("click", () => void clearAsrCache());
$("#asr-model").addEventListener("change", () => void refreshCache());

async function loadStarterAndDict(): Promise<void> {
  try {
    const stored = await withTimeout<Dict | null | "timeout">(loadDict(), 3500, "timeout");
    if (stored === "timeout") throw new Error("IndexedDB antwortet nicht");
    dict = stored && stored.entries.length ? stored : await fetchStarter();
    void saveDict(dict).catch(() => undefined);
    storageOk = true;
  } catch (error) {
    storageOk = false;
    try {
      dict = await fetchStarter();
    } catch (inner) {
      dict = { schema: "transkription-woerterbuch/v1", name: "Mein Wörterbuch", updatedAt: new Date().toISOString(), entries: [] };
      say("#dict-count", inner instanceof Error ? inner.message : String(inner));
    }
    say("#dict-warn", "Wörterbuch wird in diesem Browser nicht gespeichert. Bitte regelmäßig exportieren.");
    $("#dict-warn").hidden = false;
    void error;
  }
  renderDict();
}

async function loadModes(): Promise<void> {
  try {
    const response = await fetch(`${DATA}modes.json`);
    if (!response.ok) throw new Error(`modes.json nicht ladbar (${response.status})`);
    cfg = (await response.json()) as ModesFile;
    const example = (cfg as unknown as { customModes?: Array<{ name: string; instructions: string }> }).customModes?.[0];
    if (example) { $<HTMLInputElement>("#custom-name").value = example.name; $<HTMLTextAreaElement>("#custom-text").value = example.instructions; }
  } catch (error) {
    say("#style-status", error instanceof Error ? error.message : String(error));
  }
  renderTabs();
  showStyle();
}

async function restoreSession(): Promise<void> {
  if (!storageOk) return;
  try {
    const saved = await withTimeout(loadSession(), 3000, null);
    if (!saved || !Array.isArray(saved.words) || !saved.words.length) return;
    words = saved.words as Word[];
    overrides = (saved.overrides as Override[]) ?? [];
    if (saved.lang === "en" || saved.lang === "de") $<HTMLSelectElement>("#lang").value = saved.lang;
    render();
    $("#retry").hidden = true;
    say("#input-status", `Transkript vom ${new Date(saved.savedAt).toLocaleString("de-DE")} wiederhergestellt. Das Audio ist nicht gespeichert.`);
  } catch { /* ignore */ }
}

async function checkRuntime(): Promise<void> {
  const runtime = await describeRuntime();
  hasWebGpu = runtime.device === "webgpu";
  say("#asr-runtime", runtime.message);
  const select = $<HTMLSelectElement>("#asr-model");
  if (!store.get("tr-model")) select.value = hasWebGpu ? ASR_MODELS[1].id : ASR_MODELS[0].id;
  if (!hasWebGpu) say("#asr-head-note", "Ohne WebGPU läuft Whisper base auf der CPU, das ist langsam. Schreibstile brauchen WebGPU.");
  showStyle();
  await refreshCache();
}

// ---------------------------------------------------------------- settings
{
  const auto = $<HTMLInputElement>("#autocopy");
  const what = $<HTMLSelectElement>("#copy-what");
  auto.checked = store.get("tr-autocopy") === "1";
  what.value = store.get("tr-copywhat") || "corrected";
  what.disabled = !auto.checked;
  auto.addEventListener("change", () => { store.set("tr-autocopy", auto.checked ? "1" : "0"); what.disabled = !auto.checked; });
  what.addEventListener("change", () => store.set("tr-copywhat", what.value));
  $("#reset-consent").addEventListener("click", () => {
    store.set("tr-llm-consent", "");
    toast("Zustimmung zurückgesetzt");
  });
}

if (new URLSearchParams(location.search).has("e2e")) {
  (window as unknown as { __tr: unknown }).__tr = {
    setWords(list: Word[]) { words = list; render(); },
    setInterim(text: string) { setInterim(text); },
    askLlm() { return askLlmConsent(DEFAULT_LLM); },
    toast(text: string) { toast(text); },
  };
}

installErrorBanner();
{
  // Render the UI first. Everything that can hang (GPU adapter, Cache API, IndexedDB) runs afterwards.
  const select = $<HTMLSelectElement>("#asr-model");
  for (const model of ASR_MODELS) select.append(new Option(model.label, model.id));
  const stored = store.get("tr-model");
  select.value = ASR_MODELS.some((m) => m.id === stored) ? stored! : ASR_MODELS[0].id;
  say("#asr-runtime", "Laufzeit wird geprüft …");
  say("#asr-cache", "Cache wird geprüft …");
  say("#asr-note", selectedModel().note);
  dict = { schema: "transkription-woerterbuch/v1", name: "Mein Wörterbuch", updatedAt: new Date().toISOString(), entries: [] };
  renderDict();
  renderTabs();
  showStyle();
  render();
  markReady();
  void (async () => {
    await loadStarterAndDict();
    await restoreSession();
    render();
  })();
  void Promise.allSettled([loadModes(), checkRuntime()]);
}
