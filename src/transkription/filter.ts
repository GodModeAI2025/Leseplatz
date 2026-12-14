/** Phrases Whisper invents for silence or noise. */
export const HALLUCINATIONS: RegExp[] = [
  /wir sehen uns im n(ä|ae)chsten video/, /untertitel/, /vielen dank f(ü|ue)rs? zuschauen/, /danke f(ü|ue)rs? zuschauen/,
  /bis zum n(ä|ae)chsten mal/, /vielen dank f(ü|ue)r( ihre| eure)? aufmerksamkeit/, /thanks? for watching/, /thank you for watching/,
  /subtitles? by/, /please subscribe/, /see you (in the )?next/, /amara\.org/, /copyright/,
];

/** Segments at this RMS or below count as silence and are not transcribed. */
export const QUIET = 0.01;

/**
 * True when a recognised batch is probably noise, not speech.
 * `level` is the RMS of the audio the batch came from, when known.
 */
export function isHallucination(texts: string[], level?: number): boolean {
  const joined = texts.join(" ");
  // Only punctuation, spaces or ellipses: nothing a person said.
  if (!/[\p{L}\p{N}]/u.test(joined)) return true;
  const wordCount = texts.filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
  // A single word at barely audible level ("Die") is almost always noise.
  if (wordCount <= 1 && level !== undefined && level < QUIET * 2) return true;
  if (texts.length > 14) return false;
  const plain = joined.toLowerCase().replace(/[^\p{L}\p{N} .]+/gu, " ").replace(/\s+/g, " ").trim();
  return HALLUCINATIONS.some((re) => re.test(plain));
}
