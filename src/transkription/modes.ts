/**
 * modes.ts – Referenz für die Schreibstile ("Modi") nach BrainSpeak
 * Portiert: TextChunker.swift, Prompt-Aufbau der Modes/*.swift, VocabularySpelling-Nachbearbeitung.
 * Unabhängig von der LLM-Engine: generate() bekommt Chat-Nachrichten und liefert Text
 * (transformers.js / WebLLM, im Web Worker!).
 */
import { applyDictionary, type Dict } from "./dictionary.ts";
import { isBadOutput, stripPreamble } from "./guard.ts";

export interface ModeDef {
  id: string; name: { de: string; en: string }; usesLLM: boolean; kind: string;
  chunking?: boolean; joinWith?: string; appendVocabulary?: boolean; usesPersona?: boolean;
  systemPrompt?: string; systemSuffix?: string; vocabularySuffix?: string; personaSuffix?: string;
  userPrompt?: string; retryUserPrompt?: string; requiresVisibleEmoji?: boolean;
  webOutputFormat?: string; selfCorrectionExamples?: string; sectionTitles?: Record<string, string>;
  systemPromptFrame?: string; instructions?: string;
  de?: { systemPrompt: string; systemSuffix?: string; userPrompt: string; retryUserPrompt?: string };
}
export interface ModesFile {
  defaults: { chunkMaxChars: number; maxDictTerms?: number; maxNewTokens?: number; emojiDensity: string; persona: string; personaDefaultText: string; outputLanguage: string };
  languages: Record<string, string>; emojiDensities: Record<string, string>; emojiDensitiesDe?: Record<string, string>;
  modes: ModeDef[]; customModeTemplate: ModeDef & { systemPromptFrame: string };
}
export type Msg = { role: "system" | "user"; content: string };
export interface GenOpts { maxNewTokens: number; signal?: AbortSignal; kind?: string; inputText?: string; onNotice?: (message: string) => void }
export type Generate = (messages: Msg[], opts: GenOpts) => Promise<string>;

// ------------------------------------------------------------ TextChunker (1:1 aus BrainSpeak, max 1500 Zeichen)
const seg = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("de", { granularity: "sentence" }) : null;
const sentences = (text: string): string[] => {
  const out = seg ? [...seg.segment(text)].map((s) => s.segment.trim()).filter(Boolean) : text.split(/(?<=[.!?])\s+/).filter(Boolean);
  return out.length ? out : [text];
};
/** Auch Text ohne Satzzeichen (Sprachtranskripte!) wird hart an Wortgrenzen auf max Zeichen begrenzt. */
const boundedParts = (sentence: string, max: number): string[] => {
  const parts: string[] = []; let start = 0;
  while (start < sentence.length) {
    let end = Math.min(start + max, sentence.length);
    if (end < sentence.length) {
      const sp = sentence.lastIndexOf(" ", end - 1);
      if (sp > start) end = sp + 1;
    }
    parts.push(sentence.slice(start, end)); start = end;
  }
  return parts;
};
export function chunkText(text: string, max = 1500): string[] {
  const t = text.trim();
  if (t.length <= max) return [t];
  const chunks: string[] = []; let cur = "";
  for (const s of sentences(t)) for (const part of boundedParts(s, max)) {
    if (!cur) cur = part;
    else if (cur.length + part.length + 1 <= max) cur += " " + part;
    else { chunks.push(cur); cur = part; }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ------------------------------------------------------------ Prompt-Aufbau
const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => v[k] ?? "");
export interface RunCtx {
  cfg: ModesFile; dict: Dict; outputLanguage: "de" | "en"; emojiDensity?: string; persona?: string; generate: Generate;
  signal?: AbortSignal; onProgress?: (done: number, total: number) => void;
  /** Size of the style model: 600 characters per chunk for 0.5B, 1200 for 1.5B. Falls back to cfg.defaults. */
  chunkChars?: number;
  /** Only the 1.5B model gets the self-correction examples. */
  largeModel?: boolean;
  onNotice?: (message: string) => void;
}
const hasEmoji = (s: string) => /\p{Emoji_Presentation}|\uFE0F/u.test(s);

/** Dictionary terms that occur in the chunk (as written or as a known misspelling), at most `max`. */
export function relevantTerms(dict: Dict, chunk: string, max = 15): string[] {
  const hay = chunk.toLowerCase();
  const out: string[] = [];
  for (const e of dict.entries) {
    if (!e.enabled || !e.correct) continue;
    const names = [e.correct, ...e.wrong];
    if (names.some((n) => n && hay.includes(n.toLowerCase())) && !out.includes(e.correct)) out.push(e.correct);
    if (out.length >= max) break;
  }
  return out;
}

export function buildSystem(mode: ModeDef, ctx: RunCtx, chunk = ""): string {
  const lang = ctx.cfg.languages[ctx.outputLanguage];
  const german = ctx.outputLanguage === "de" && !!mode.de;
  const density = ctx.emojiDensity ?? ctx.cfg.defaults.emojiDensity;
  const vars = {
    language: lang,
    vocabulary: relevantTerms(ctx.dict, chunk, ctx.cfg.defaults.maxDictTerms ?? 15).join(", "),
    emojiDensity: ctx.cfg.emojiDensities[density],
    emojiDensityDe: ctx.cfg.emojiDensitiesDe?.[density] ?? ctx.cfg.emojiDensities[density],
    persona: (ctx.persona ?? "").trim(),
    personaOrDefault: (ctx.persona ?? "").trim() || ctx.cfg.defaults.personaDefaultText,
    name: mode.name.de, instructions: mode.instructions ?? "",
  };
  let s = mode.systemPromptFrame ? fill(mode.systemPromptFrame, vars) : (german ? mode.de!.systemPrompt : (mode.systemPrompt ?? ""));
  if (mode.selfCorrectionExamples && ctx.largeModel) s += mode.selfCorrectionExamples;   // nur 1.5B, das 0.5B verwechselt Beispiele mit Inhalt
  const suffix = german ? mode.de!.systemSuffix : mode.systemSuffix;
  if (suffix) s += fill(suffix, vars);
  if (mode.usesPersona && mode.personaSuffix && (vars.persona || mode.id === "facts")) s += fill(mode.personaSuffix, vars);
  if (mode.webOutputFormat) s += mode.webOutputFormat;                           // Web-Anpassung statt @Generable
  // The 0.5B model treats the word list as content to write about, so only the 1.5B model gets it
  // (the dictionary is applied to the result afterwards anyway).
  if (mode.appendVocabulary && vars.vocabulary && ctx.largeModel) {
    s += fill(german ? "\n\nSchreibe diese Wörter genau so, wenn sie im Text vorkommen: {{vocabulary}}." : (mode.vocabularySuffix ?? ""), vars);
  }
  return s;
}

/**
 * Runs one chunk. A bad result (empty, looping, more than twice as long as the input) is retried once with
 * halved chunks. Still bad afterwards: the original text of the chunk is returned and a notice is raised.
 */
async function runChunk(mode: ModeDef, chunk: string, ctx: RunCtx, depth = 0): Promise<{ text: string; fallback: boolean }> {
  const lang = ctx.cfg.languages[ctx.outputLanguage];
  const german = ctx.outputLanguage === "de" && !!mode.de;
  const system = buildSystem(mode, ctx, chunk);
  const userTpl = german ? mode.de!.userPrompt : (mode.userPrompt ?? "{{chunk}}");
  const retryTpl = german ? mode.de!.retryUserPrompt : mode.retryUserPrompt;
  const upper = ctx.cfg.defaults.maxNewTokens ?? 600;
  const ask = (tpl: string) =>
    ctx.generate([{ role: "system", content: system }, { role: "user", content: fill(tpl, { language: lang, chunk }) }],
      { maxNewTokens: upper, signal: ctx.signal, kind: mode.kind, inputText: chunk, onNotice: ctx.onNotice });
  let out = stripPreamble(await ask(userTpl));
  if (mode.requiresVisibleEmoji && !hasEmoji(out) && retryTpl && !isBadOutput(out, chunk)) {   // wie EmojiMode: ein Reparaturversuch
    out = stripPreamble(await ask(retryTpl));
    if (!hasEmoji(out)) throw new Error("Emoji-Modus: Modell lieferte kein Emoji");
  }
  const summary = mode.kind === "summary" || mode.kind === "extract";
  const bad = mode.kind === "extract" ? out.length > 0 && isBadOutput(out, chunk) : isBadOutput(out, chunk);
  if (!bad) return { text: out, fallback: false };
  if (depth === 0 && chunk.length > 120) {
    const halves = chunkText(chunk, Math.ceil(chunk.length / 2));
    if (halves.length > 1) {
      const parts: string[] = []; let fb = 0;
      for (const half of halves) { const r = await runChunk(mode, half, ctx, 1); parts.push(r.text); if (r.fallback) fb++; }
      if (fb === halves.length) return { text: summary ? "" : chunk, fallback: true };   // nothing usable: whole original, unsplit
      return { text: parts.filter(Boolean).join(mode.joinWith ?? " "), fallback: fb > 0 };
    }
  }
  return { text: summary ? "" : chunk, fallback: true };
}

/** Führt einen Modus aus. Raw = kein Modell. Danach IMMER Wörterbuch (entspricht VocabularySpelling.apply). */
export async function runMode(mode: ModeDef, raw: string, ctx: RunCtx): Promise<string> {
  const post = (t: string) => applyDictionary(t.trim(), ctx.dict, ctx.outputLanguage).text;
  if (!mode.usesLLM) return post(raw);
  const max = ctx.chunkChars ?? ctx.cfg.defaults.chunkMaxChars;
  const chunks = mode.chunking === false ? [raw.trim()] : chunkText(raw, max);
  const results: string[] = [];
  let fellBack = false;
  for (let i = 0; i < chunks.length; i++) {
    const r = await runChunk(mode, chunks[i], ctx);
    fellBack ||= r.fallback;
    results.push(r.text);
    ctx.onProgress?.(i + 1, chunks.length);
  }
  if (fellBack) ctx.onNotice?.("Das Modell lieferte hier kein brauchbares Ergebnis. Es steht der Originaltext da.");
  if (mode.kind === "summary") return post(mergeSections(results, mode.sectionTitles!) + "\n\n" + raw.trim());
  return post(results.filter(Boolean).join(mode.joinWith ?? " "));
}

/** Meeting-Zusammenfassung: Abschnitte je Chunk nach den drei Überschriften zusammenführen (leere entfallen). */
export function mergeSections(outputs: string[], titles: Record<string, string>): string {
  const order = Object.values(titles); const acc: Record<string, string[]> = Object.fromEntries(order.map((t) => [t, []]));
  for (const o of outputs) {
    let cur: string | null = null;
    for (const line of o.split("\n")) {
      const h = order.find((t) => line.trim().toLowerCase().startsWith(t.toLowerCase()));
      if (h) { cur = h; continue; }
      if (cur && line.trim()) acc[cur].push(line.trimEnd());
      else if (!cur && line.trim()) acc[order[0]].push(line.trimEnd());   // ohne Überschrift -> Kernpunkte
    }
  }
  return order.filter((t) => acc[t].length).map((t) => t + "\n" + acc[t].join("\n")).join("\n\n");
}
