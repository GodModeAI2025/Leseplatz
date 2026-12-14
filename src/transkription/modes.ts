/**
 * modes.ts – Referenz für die Schreibstile ("Modi") nach BrainSpeak
 * Portiert: TextChunker.swift, Prompt-Aufbau der Modes/*.swift, VocabularySpelling-Nachbearbeitung.
 * Unabhängig von der LLM-Engine: generate() bekommt Chat-Nachrichten und liefert Text
 * (transformers.js / WebLLM, im Web Worker!).
 */
import { applyDictionary, vocabularyList, type Dict } from "./dictionary.ts";

export interface ModeDef {
  id: string; name: { de: string; en: string }; usesLLM: boolean; kind: string;
  chunking?: boolean; joinWith?: string; appendVocabulary?: boolean; usesPersona?: boolean;
  systemPrompt?: string; systemSuffix?: string; vocabularySuffix?: string; personaSuffix?: string;
  userPrompt?: string; retryUserPrompt?: string; requiresVisibleEmoji?: boolean;
  webOutputFormat?: string; selfCorrectionExamples?: string; sectionTitles?: Record<string, string>;
  systemPromptFrame?: string; instructions?: string;
}
export interface ModesFile {
  defaults: { chunkMaxChars: number; emojiDensity: string; persona: string; personaDefaultText: string; outputLanguage: string };
  languages: Record<string, string>; emojiDensities: Record<string, string>;
  modes: ModeDef[]; customModeTemplate: ModeDef & { systemPromptFrame: string };
}
export type Msg = { role: "system" | "user"; content: string };
export type Generate = (messages: Msg[], opts: { maxNewTokens: number; signal?: AbortSignal }) => Promise<string>;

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
}
const hasEmoji = (s: string) => /\p{Emoji_Presentation}|\uFE0F/u.test(s);

export function buildSystem(mode: ModeDef, ctx: RunCtx): string {
  const lang = ctx.cfg.languages[ctx.outputLanguage];
  const vars = {
    language: lang,
    vocabulary: vocabularyList(ctx.dict).join(", "),
    emojiDensity: ctx.cfg.emojiDensities[ctx.emojiDensity ?? ctx.cfg.defaults.emojiDensity],
    persona: (ctx.persona ?? "").trim(),
    personaOrDefault: (ctx.persona ?? "").trim() || ctx.cfg.defaults.personaDefaultText,
    name: mode.name.de, instructions: mode.instructions ?? "",
  };
  let s = mode.systemPromptFrame ? fill(mode.systemPromptFrame, vars) : (mode.systemPrompt ?? "");
  if (mode.selfCorrectionExamples) s += mode.selfCorrectionExamples;           // Web-Anpassung für kleine Modelle
  if (mode.systemSuffix) s += fill(mode.systemSuffix, vars);
  if (mode.usesPersona && mode.personaSuffix && (vars.persona || mode.id === "facts")) s += fill(mode.personaSuffix, vars);
  if (mode.webOutputFormat) s += mode.webOutputFormat;                           // Web-Anpassung statt @Generable
  if (mode.appendVocabulary && vars.vocabulary) s += fill(mode.vocabularySuffix ?? "", vars);
  return s;
}

/** Führt einen Modus aus. Raw = kein Modell. Danach IMMER Wörterbuch (entspricht VocabularySpelling.apply). */
export async function runMode(mode: ModeDef, raw: string, ctx: RunCtx): Promise<string> {
  const post = (t: string) => applyDictionary(t.trim(), ctx.dict, ctx.outputLanguage).text;
  if (!mode.usesLLM) return post(raw);
  const lang = ctx.cfg.languages[ctx.outputLanguage];
  const system = buildSystem(mode, ctx);
  const chunks = mode.chunking === false ? [raw.trim()] : chunkText(raw, ctx.cfg.defaults.chunkMaxChars);
  const results: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const user = fill(mode.userPrompt ?? "{{chunk}}", { language: lang, chunk: chunks[i] });
    let out = (await ctx.generate([{ role: "system", content: system }, { role: "user", content: user }], { maxNewTokens: 600, signal: ctx.signal })).trim();
    if (mode.requiresVisibleEmoji && !hasEmoji(out) && mode.retryUserPrompt) {   // wie EmojiMode: ein Reparaturversuch
      out = (await ctx.generate([{ role: "system", content: system }, { role: "user", content: fill(mode.retryUserPrompt, { language: lang, chunk: chunks[i] }) }], { maxNewTokens: 600, signal: ctx.signal })).trim();
      if (!hasEmoji(out)) throw new Error("Emoji-Modus: Modell lieferte kein Emoji");
    }
    results.push(out);
    ctx.onProgress?.(i + 1, chunks.length);
  }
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
