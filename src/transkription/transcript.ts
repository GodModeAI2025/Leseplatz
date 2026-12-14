import { applyDictionary, type Dict, type Lang as DictLang } from "./dictionary.ts";
import type { Word } from "./asr.ts";

export type Override = { a: number; b: number; text: string };

/** A shown piece of the transcript: one raw word, a rule hit or a local override. */
export type Unit = {
  a: number; // first word index
  b: number; // end word index (exclusive)
  raw: string;
  text: string;
  kind: "raw" | "rule" | "local";
  entryId?: string;
  from?: string;
};

export type Seg = { a: number; b: number; start: number; end: number; units: Unit[] };

/** Groups words into segments at sentence ends, long pauses or after 40 words. */
export function segmentRanges(words: Word[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    const pause = next ? next.start - words[i].end : Infinity;
    const sentenceEnd = /[.!?…]["”“)]?$/.test(words[i].raw);
    if (!next || (sentenceEnd && pause > 0.25) || pause > 1.2 || i + 1 - from >= 40) {
      out.push([from, i + 1]);
      from = i + 1;
    }
  }
  return out;
}

export function buildSegments(words: Word[], dict: Dict, lang: DictLang, overrides: Override[]): Seg[] {
  return segmentRanges(words).map(([a, b]) => {
    const parts = words.slice(a, b).map((w) => w.raw);
    const starts: number[] = [];
    let pos = 0;
    for (const part of parts) {
      starts.push(pos);
      pos += part.length + 1;
    }
    const text = parts.join(" ");
    const { hits } = applyDictionary(text, dict, lang);
    // Hit positions refer to the new text, so find the raw positions again, in order.
    type WordHit = { wa: number; wb: number; entryId: string; from: string; to: string; rs: number; re: number };
    const wordHits: WordHit[] = [];
    let cursor = 0;
    for (const hit of hits) {
      const rs = text.indexOf(hit.from, cursor);
      if (rs < 0) continue;
      const re = rs + hit.from.length;
      cursor = re;
      let wa = -1;
      let wb = -1;
      for (let i = 0; i < parts.length; i++) {
        const ws = starts[i];
        const we = ws + parts[i].length;
        if (we > rs && ws < re) {
          if (wa < 0) wa = i;
          wb = i + 1;
        }
      }
      if (wa >= 0) wordHits.push({ wa: wa + a, wb: wb + a, entryId: hit.entryId, from: hit.from, to: hit.to, rs, re });
    }
    const units: Unit[] = [];
    let i = a;
    while (i < b) {
      const local = overrides.find((o) => o.a === i && o.b <= b);
      if (local) {
        units.push({ a: local.a, b: local.b, raw: words.slice(local.a, local.b).map((w) => w.raw).join(" "), text: local.text, kind: "local" });
        i = local.b;
        continue;
      }
      const hit = wordHits.find((h) => h.wa === i && !overrides.some((o) => o.a < h.wb && o.b > h.wa));
      if (hit) {
        const rawWords = parts.slice(hit.wa - a, hit.wb - a);
        const rawText = rawWords.join(" ");
        const offset = starts[hit.wa - a];
        const shown = rawText.slice(0, hit.rs - offset) + hit.to + rawText.slice(hit.re - offset);
        units.push({ a: hit.wa, b: hit.wb, raw: rawText, text: shown, kind: "rule", entryId: hit.entryId, from: hit.from });
        i = hit.wb;
        continue;
      }
      units.push({ a: i, b: i + 1, raw: words[i].raw, text: words[i].raw, kind: "raw" });
      i++;
    }
    return { a, b, start: words[a].start, end: words[b - 1].end, units };
  });
}

export const plainText = (segs: Seg[], corrected: boolean): string =>
  segs.map((s) => s.units.map((u) => (corrected ? u.text : u.raw)).join(" ")).join("\n");

export function clock(seconds: number, millis = false, comma = false): string {
  const total = Math.max(0, seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const base = `${h ? String(h).padStart(2, "0") + ":" : ""}${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  if (!millis) return base;
  const ms = String(Math.round((total - Math.floor(total)) * 1000) % 1000).padStart(3, "0");
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${comma ? "," : "."}${ms}`;
}
