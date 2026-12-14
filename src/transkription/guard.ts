/** Pure helpers that keep small instruction models from running away. No browser or model imports. */

export const LOOP_NOTICE = "Das Modell hat sich wiederholt – Ergebnis gekürzt.";
const MIN_REPEAT_CHARS = 20;
const MAX_REPEATS = 3;

/** Output token limit: the mode's own cap is only an upper bound. */
export function tokenBudget(kind: string, inputTokens: number, upper = 600): number {
  const wanted =
    kind === "summary" || kind === "extract" ? 300 : Math.min(400, Math.ceil(inputTokens * 1.4) + 40);
  return Math.max(16, Math.min(wanted, upper));
}

function occurrences(text: string, needle: string): number[] {
  const found: number[] = [];
  let at = text.indexOf(needle);
  while (at !== -1) {
    found.push(at);
    at = text.indexOf(needle, at + needle.length);
  }
  return found;
}

/** Start index of the second copy of a repeated piece (>= 20 chars, 3 or more times), or -1. */
export function repetitionStart(text: string): number {
  if (text.length < MIN_REPEAT_CHARS * MAX_REPEATS) return -1;
  const tail = text.slice(-MIN_REPEAT_CHARS);
  if (!tail.trim()) return text.length > MIN_REPEAT_CHARS * MAX_REPEATS ? MIN_REPEAT_CHARS : -1;
  // The tail may first appear early inside one period; non-overlapping hits are enough for the count.
  const hits = occurrences(text, tail);
  return hits.length >= MAX_REPEATS ? hits[1] : -1;
}

export const hasLoop = (text: string): boolean => repetitionStart(text) !== -1;

/** More than twice the input (plus a little room for headings) is not a rewrite any more. */
export const tooLong = (output: string, input: string): boolean => output.length > input.length * 2 + 60;

const trimToSentence = (text: string): string => {
  const end = Math.max(text.lastIndexOf(". "), text.lastIndexOf("! "), text.lastIndexOf("? "), text.lastIndexOf("\n"));
  if (/[.!?…]$/.test(text.trimEnd())) return text.trimEnd();
  return end > text.length * 0.3 ? text.slice(0, end + 1).trimEnd() : text.trimEnd();
};

/** Cuts a repeated passage (and anything beyond twice the input) off the end of the output. */
export function cutRunaway(text: string, input: string): string {
  let out = text;
  const start = repetitionStart(out);
  if (start !== -1) out = out.slice(0, start);
  const limit = input.length * 2 + 60;
  if (out.length > limit) out = out.slice(0, limit);
  return trimToSentence(out);
}

export const isBadOutput = (output: string, input: string): boolean =>
  !output.trim() || hasLoop(output) || tooLong(output, input);

/** Safari's fp16 shaders sometimes produce garbage, so it starts with q4. */
export function pickDtype(hasShaderF16: boolean, userAgent: string): "q4" | "q4f16" {
  const safari = /Safari\//.test(userAgent) && !/Chrome\/|Chromium\/|Edg\/|OPR\//.test(userAgent);
  return hasShaderF16 && !safari ? "q4f16" : "q4";
}

/** Cuts a lead-in line such as "Hier ist die Übersetzung:" and wrapping quotes off the start of a model answer. */
export function stripPreamble(text: string): string {
  let out = text.trim();
  const lead = /^(?:(?:hier\s+(?:ist|sind)|gerne|natürlich|klar|sicher|ok(?:ay)?|here\s+(?:is|are)|sure|certainly|of course)\b[^\n]{0,80}?:|(?:überarbeiteter?|fertiger?|korrigierter?|übersetzter?|umformulierter?)\s+(?:text|beitrag|post|version)\s*:|(?:übersetzung|ergebnis|zusammenfassung|antwort|output|result|translation)\s*:)\s*/i;
  for (let i = 0; i < 2; i++) {
    const next = out.replace(lead, "");
    if (next === out) break;
    out = next.trim();
  }
  const quoted = /^["„“»](.+)["“”«]$/s.exec(out);
  if (quoted && !/["„“”»«]/.test(quoted[1])) out = quoted[1].trim();
  return out;
}
