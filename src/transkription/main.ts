import "../style.css";
import "./style.css";
import { describeRuntime } from "../catalog";
import { AsrClient, type Device, type Lang, type Word } from "./asr.ts";
import { Recorder, Vad, decodeFile, encodeWav, rms, SAMPLE_RATE } from "./audio.ts";
import {
  clearSession, exportJson, importWordList, learnFromEdit, loadDict, loadSession, mergeDicts, saveSession, norm, parseDict, saveDict, stripEdgePunct,
  upsertRule, type Dict, type Entry,
} from "./dictionary.ts";
import { download, toJson, toMarkdown, toSrt, toTxt, toVtt } from "./export.ts";
import { LlmClient } from "./llm.ts";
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
let rec: { recorder: Recorder; chunks: Float32Array[]; vad: Vad | null; startedAt: number } | null = null;

const QUIET = 0.01; // RMS below this is treated as silence and not transcribed
const INTERIM_EVERY = 9; // seconds of continuous speech between grey interim results
let interimToken = 0;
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

async function loadAsr(): Promise<void> {
  if (busy) return;
  const model = selectedModel();
  if (model.id === ASR_MODELS[2].id && !confirm("Whisper large-v3-turbo ist etwa 2,9 GB groß und kann das Speicherlimit des Browsers überschreiten. Trotzdem laden?")) return;
  if (!hasWebGpu && model.id !== ASR_MODELS[0].id && !confirm("Ohne WebGPU läuft dieses Modell sehr langsam. Trotzdem laden?")) return;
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
  } catch (error) {
    say("#asr-status", `Laden fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`);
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

function renderNow(): void {
  persistSession();
  segs = buildSegments(words, dict, lang(), overrides);
  const box = $("#transcript");
  box.classList.toggle("raw", showRaw);
  box.replaceChildren();
  if (segs.length === 0) {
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

function applyEdit(mode: "always" | "here" | "exact"): void {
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
  if (reason && !confirm(`Achtung (${reason}): „${wrong}“ immer durch „${correct}“ ersetzen?`)) return;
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

$("#editor").addEventListener("submit", (event) => { event.preventDefault(); applyEdit("always"); });
$("#ed-here").addEventListener("click", () => applyEdit("here"));
$("#ed-exact").addEventListener("click", () => applyEdit("exact"));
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
  $<HTMLButtonElement>("#live").disabled = on && !rec;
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

const HALLUCINATIONS = [
  /wir sehen uns im n(ä|ae)chsten video/, /untertitel/, /vielen dank f(ü|ue)rs? zuschauen/, /danke f(ü|ue)rs? zuschauen/,
  /bis zum n(ä|ae)chsten mal/, /vielen dank f(ü|ue)r( ihre| eure)? aufmerksamkeit/, /thanks? for watching/, /thank you for watching/,
  /subtitles? by/, /please subscribe/, /see you (in the )?next/, /amara\.org/, /copyright/,
];
/** Whisper invents these phrases for silence or noise. Only short batches are dropped. */
function isHallucination(batch: Word[]): boolean {
  if (batch.length > 14) return false;
  const text = batch.map((w) => w.raw).join(" ").toLowerCase().replace(/[^\p{L}\p{N} .]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!text) return true;
  return HALLUCINATIONS.some((re) => re.test(text));
}

function setInterim(text: string): void {
  const line = $("#live-interim");
  line.textContent = text;
  line.hidden = !text;
}

function pushWords(incoming: Word[], done?: number, total?: number): void {
  if (isHallucination(incoming)) { if (done !== undefined && total) $<HTMLElement>("#job-bar").style.width = `${Math.min(100, (done / total) * 100)}%`; return; }
  words.push(...incoming);
  if (done !== undefined && total) $<HTMLElement>("#job-bar").style.width = `${Math.min(100, (done / total) * 100)}%`;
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

async function startCapture(live: boolean): Promise<void> {
  if (busy || rec) return;
  if (!asr.loaded) { say("#input-status", "Bitte zuerst ein Modell laden."); return; }
  const recorder = new Recorder();
  const vad = live ? new Vad() : null;
  const state = { recorder, chunks: [] as Float32Array[], vad, startedAt: Date.now() };
  let pending = 0, lastInterimAt = 0;
  words = []; overrides = []; selection = null; currentAudio = null;
  $("#editor").hidden = true;
  render();
  try {
    await recorder.start((chunk) => {
      state.chunks.push(chunk);
      $<HTMLElement>("#meter-bar").style.width = `${Math.min(100, rms(chunk) * 400)}%`;
      if (!vad) return;
      for (const seg of vad.push(chunk)) {
        interimToken++;
        setInterim("");
        if (rms(seg.audio) < QUIET) continue;
        pending++;
        const job = asr.transcribe(seg.audio, lang(), seg.start, (w) => pushWords(w));
        void job.finished.catch(() => undefined).finally(() => { pending--; });
      }
      const snap = vad.snapshot();
      if (snap && snap.seconds - lastInterimAt >= INTERIM_EVERY && pending === 0 && rms(snap.audio) >= QUIET) {
        lastInterimAt = snap.seconds;
        pending++;
        const token = interimToken;
        let text = "";
        const job = asr.transcribe(snap.audio, lang(), snap.start, (w) => { text += (text ? " " : "") + w.map((x) => x.raw).join(" "); });
        void job.finished
          .then(() => { if (token === interimToken && text && !isHallucination([{ raw: text, start: 0, end: 0 }])) setInterim(`… ${text.trim()}`); })
          .catch(() => undefined)
          .finally(() => { pending--; });
      } else if (!snap) lastInterimAt = 0;
    });
  } catch (error) {
    say("#input-status", error instanceof Error ? error.message : String(error));
    await recorder.stop();
    return;
  }
  rec = state;
  $("#rec").textContent = live ? "Aufnahme starten" : "Aufnahme stoppen";
  $("#live").textContent = live ? "Live stoppen" : "Live starten";
  $<HTMLButtonElement>("#rec").disabled = live;
  $<HTMLButtonElement>("#live").disabled = !live;
  say("#input-status", live ? "Live: Sprechpausen schneiden die Abschnitte." : "Aufnahme läuft …");
}

async function stopCapture(): Promise<void> {
  const state = rec;
  if (!state) return;
  rec = null;
  await state.recorder.stop();
  $<HTMLElement>("#meter-bar").style.width = "0";
  $("#rec").textContent = "Aufnahme starten";
  $("#live").textContent = "Live starten";
  $<HTMLButtonElement>("#rec").disabled = false;
  $<HTMLButtonElement>("#live").disabled = false;
  const total = state.chunks.reduce((n, c) => n + c.length, 0);
  const audio = new Float32Array(total);
  let at = 0;
  for (const chunk of state.chunks) { audio.set(chunk, at); at += chunk.length; }
  if (!total) { say("#input-status", "Keine Aufnahme."); return; }
  setAudio(encodeWav(audio));
  if (state.vad) {
    const last = state.vad.flush();
    interimToken++;
    setInterim("");
    if (last && rms(last.audio) >= QUIET) asr.transcribe(last.audio, lang(), last.start, (w) => pushWords(w));
    currentAudio = audio;
    $("#retry").hidden = false;
    say("#input-status", `Live beendet (${clock(total / SAMPLE_RATE)}).`);
  } else {
    await transcribeAudio(audio);
  }
}

$("#rec").addEventListener("click", () => { if (rec) void stopCapture(); else void startCapture(false); });
$("#live").addEventListener("click", () => { if (rec) void stopCapture(); else void startCapture(true); });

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
    edit.addEventListener("click", () => {
      const correct = prompt("Richtige Schreibweise", entry.correct);
      if (correct === null) return;
      const wrong = prompt("Falsche Varianten, mit Komma getrennt", entry.wrong.join(", "));
      if (wrong === null) return;
      entry.correct = norm(correct) || entry.correct;
      entry.wrong = wrong.split(",").map(norm).filter(Boolean);
      persistDict(); render();
    });
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "✕";
    del.title = "Löschen";
    del.addEventListener("click", () => {
      if (!confirm(`„${entry.correct}“ löschen?`)) return;
      dict.entries = dict.entries.filter((e) => e !== entry);
      persistDict(); render();
    });
    item.append(check, what, edit, del);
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
    dict = confirm("Mit dem vorhandenen Wörterbuch zusammenführen?\nAbbrechen ersetzt es stattdessen.") ? mergeDicts(dict, incoming) : incoming;
    persistDict(); render();
  } catch (error) {
    alert(`Import fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`);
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
  if (!confirm("Starter-Einträge zurücksetzen? Eigene Einträge bleiben.")) return;
  try {
    const starter = await fetchStarter();
    dict.entries = [...dict.entries.filter((e) => e.source !== "starter"), ...starter.entries];
    persistDict(); render();
  } catch (error) {
    alert(error instanceof Error ? error.message : String(error));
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

async function runStyle(): Promise<void> {
  const mode = modeDef(activeMode);
  if (!mode || !cfg) return;
  const text = plainText(segs, true).trim();
  if (!text) { say("#style-status", "Es gibt noch kein Transkript."); return; }
  if (mode.id === "custom" && !mode.instructions) { say("#style-status", "Bitte eine Anweisung eingeben."); return; }
  const style = styleList().find((s) => s.id === activeMode)!;
  abort = new AbortController();
  $("#style-stop").hidden = false;
  $<HTMLButtonElement>("#style-run").disabled = true;
  try {
    if (mode.usesLLM && !llm.loaded) {
      if (!confirm("Das Sprachmodell Qwen2.5 1.5B ist etwa 1,1 GB groß und wird einmal geladen. Fortfahren?")) return;
      await llm.load((p) => say("#style-status", `Sprachmodell wird geladen: ${p.percent} %`));
    }
    const out = $("#style-out");
    out.classList.remove("empty");
    let streamed = "";
    const result = await runMode(mode, text, {
      cfg, dict, outputLanguage: outLang(), emojiDensity: density(), signal: abort.signal,
      generate: llm.generate((chunk) => { streamed += chunk; out.textContent = streamed; }),
      onProgress: (done, total) => { streamed = ""; say("#style-status", total > 1 ? `Teil ${done} von ${total} fertig` : "Fertig"); },
    });
    results.set(style.key, { text: result, input: hash(text) });
  } catch (error) {
    if ((error as Error).name === "AbortError") say("#style-status", "Abgebrochen.");
    else say("#style-status", `Fehler: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    abort = null;
    $("#style-stop").hidden = true;
    showStyle();
  }
}

$("#style-run").addEventListener("click", () => void runStyle());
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
