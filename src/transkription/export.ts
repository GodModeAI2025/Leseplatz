import { clock, plainText, type Seg } from "./transcript";
import type { Word } from "./asr.ts";

export type ExportMeta = { lang: string; model: string; device: string };

export function toTxt(segs: Seg[], withTimes: boolean): string {
  if (!withTimes) return plainText(segs, true) + "\n";
  return segs.map((s) => `[${clock(s.start)}] ${s.units.map((u) => u.text).join(" ")}`).join("\n") + "\n";
}

type Cue = { start: number; end: number; text: string };

export function toSrt(segs: Seg[], words: Word[]): string {
  const cues = buildCues(segs, words);
  return cues.map((c, i) => `${i + 1}\n${clock(c.start, true, true)} --> ${clock(c.end, true, true)}\n${wrap(c.text)}\n`).join("\n");
}

export function toVtt(segs: Seg[], words: Word[]): string {
  const cues = buildCues(segs, words);
  return "WEBVTT\n\n" + cues.map((c) => `${clock(c.start, true)} --> ${clock(c.end, true)}\n${wrap(c.text)}\n`).join("\n");
}

export function buildCues(segs: Seg[], words: Word[]): Cue[] {
  const cues: Cue[] = [];
  let cur: Cue | null = null;
  const units = segs.flatMap((s) => s.units);
  units.forEach((u, index) => {
    const start = words[u.a].start;
    const end = words[u.b - 1].end;
    const next = units[index + 1];
    if (cur && (cur.text.length + 1 + u.text.length > 84 || end - cur.start > 6)) {
      cues.push(cur);
      cur = null;
    }
    if (!cur) cur = { start, end, text: u.text };
    else {
      cur.text += " " + u.text;
      cur.end = end;
    }
    const gap = next ? words[next.a].start - end : Infinity;
    const sentenceEnd = /[.!?…]$/.test(u.text);
    if (gap > 0.6 || (sentenceEnd && cur.text.length > 20)) {
      cues.push(cur);
      cur = null;
    }
  });
  if (cur) cues.push(cur);
  return cues;
}

function wrap(text: string): string {
  if (text.length <= 42) return text;
  const middle = Math.floor(text.length / 2);
  let at = -1;
  for (let d = 0; d < middle; d++) {
    if (text[middle + d] === " ") { at = middle + d; break; }
    if (text[middle - d] === " ") { at = middle - d; break; }
  }
  return at < 0 ? text : text.slice(0, at) + "\n" + text.slice(at + 1);
}

export function toJson(segs: Seg[], words: Word[], meta: ExportMeta): string {
  return JSON.stringify(
    {
      schema: "transkription-export/v1",
      createdAt: new Date().toISOString(),
      language: meta.lang,
      model: meta.model,
      device: meta.device,
      segments: segs.map((s) => ({
        start: s.start,
        end: s.end,
        raw: s.units.map((u) => u.raw).join(" "),
        text: s.units.map((u) => u.text).join(" "),
        units: s.units.map((u) => ({
          raw: u.raw,
          text: u.text,
          kind: u.kind,
          entryId: u.entryId ?? null,
          start: words[u.a].start,
          end: words[u.b - 1].end,
        })),
      })),
    },
    null,
    2,
  );
}

export function toMarkdown(segs: Seg[], meta: ExportMeta, styles: Array<{ name: string; text: string }>): string {
  const lines = [
    "# Transkript",
    "",
    `Erstellt: ${new Date().toLocaleString("de-DE")} · Sprache: ${meta.lang} · Modell: ${meta.model} (${meta.device})`,
    "",
    "## Original",
    "",
    ...segs.map((s) => `**[${clock(s.start)}]** ${s.units.map((u) => u.text).join(" ")}\n`),
  ];
  for (const style of styles) lines.push(`## ${style.name}`, "", style.text, "");
  return lines.join("\n");
}

export function download(name: string, content: string, type = "text/plain"): void {
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
