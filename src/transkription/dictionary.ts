/**
 * dictionary.ts – lernendes Wörterbuch für die Transkriptions-Seite (Referenzimplementierung)
 *
 * - Reines TypeScript, keine Abhängigkeiten, läuft im Browser und in Node (>= 22, getestet mit Node 24).
 * - Persistenz (IndexedDB) ist bewusst getrennt: siehe unten "Store".
 * - Wichtig: Die Regeln werden IMMER auf den Rohtext des Modells (raw) angewendet, nie auf bereits
 *   korrigierten Text. So bleibt alles nachvollziehbar und Regeln lassen sich ändern/löschen.
 */

export const SCHEMA = "transkription-woerterbuch/v1";

export type Lang = "*" | "de" | "en";

export interface Entry {
  id: string;
  /** Falsch erkannte Schreibweisen / Phrasen (auch mehrere Wörter), z. B. ["Encore", "En BW"] */
  wrong: string[];
  /** Richtige Schreibweise, wird exakt so eingesetzt, z. B. "Acme" */
  correct: string;
  /** Sprache, für die die Regel gilt; "*" = immer */
  lang: Lang;
  /** Groß-/Kleinschreibung beim Suchen ignorieren (Standard true) */
  ignoreCase: boolean;
  /**
   * BrainSpeak-Prinzip ("Wörter"): Die richtige Schreibweise selbst wird ebenfalls case-insensitiv gesucht
   * und in genau dieser Schreibung erzwungen ("acme" -> "Acme"). Standard true.
   * Ein Eintrag mit leerer wrong-Liste ist also eine reine Wortliste wie in BrainSpeak.
   */
  enforceCase: boolean;
  /** Nur ganze Wörter ersetzen (Standard true) */
  wholeWord: boolean;
  /** Begriff in den Whisper-Prompt aufnehmen (Standard true) */
  inPrompt: boolean;
  enabled: boolean;
  source: "starter" | "user" | "import";
  /** Wie oft angewendet bzw. vom Nutzer bestätigt – steuert Priorität im Prompt */
  uses: number;
  createdAt: string;
  lastUsedAt: string | null;
  category?: string;
  note?: string;
}

export interface Dict {
  schema: typeof SCHEMA;
  name: string;
  updatedAt: string;
  entries: Entry[];
}

// ---------------------------------------------------------------- Hilfen

const HAS_LOOKBEHIND = (() => { try { new RegExp("(?<!a)b"); return true; } catch { return false; } })();
const L = "\\p{L}\\p{N}_"; // Zeichen, die zu einem Wort gehören
const nowIso = () => new Date().toISOString();
const uid = () => (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36));

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whitespace vereinheitlichen, Ränder trimmen. */
export const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Satzzeichen an den Rändern entfernen ("Encore," -> "Encore"), Innenleben (c't, Mac & i) bleibt. */
export const stripEdgePunct = (s: string) =>
  norm(s).replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+$/u, "");

export function emptyDict(name = "Mein Wörterbuch"): Dict {
  return { schema: SCHEMA, name, updatedAt: nowIso(), entries: [] };
}

// ---------------------------------------------------------------- Anwenden

export interface Hit { start: number; end: number; entryId: string; from: string; to: string }
export interface ApplyResult { text: string; hits: Hit[] }

/**
 * Wendet alle aktiven Regeln in EINEM Durchlauf an (keine Kettenersetzung A→B→C).
 * - Längere Phrasen haben Vorrang vor kürzeren.
 * - Ganze Wörter (Unicode-aware, Umlaute!) per Lookaround, nicht per \b.
 * - Leerzeichen in Phrasen passen auf beliebig viel Whitespace.
 * - Hat eine Regel ignoreCase=false, muss die Schreibweise exakt passen.
 * Die Trefferpositionen (hits) beziehen sich auf den NEUEN Text.
 */
export function applyDictionary(raw: string, dict: Dict, lang: Lang | "auto" = "auto"): ApplyResult {
  type Variant = { entry: Entry; phrase: string; key: string; ci: boolean; canon: boolean };
  const variants: Variant[] = [];
  for (const e of dict.entries) {
    if (!e.enabled) continue;
    if (lang !== "auto" && e.lang !== "*" && e.lang !== lang) continue;
    const phrases = e.enforceCase ? [...e.wrong, e.correct] : e.wrong;
    for (const w of phrases) {
      const phrase = norm(w);
      // die kanonische Schreibweise (correct) wird immer case-insensitiv gesucht
      const ci = e.ignoreCase || w === e.correct;
      if (phrase) variants.push({ entry: e, phrase, ci, canon: w === e.correct && !e.wrong.includes(w), key: ci ? phrase.toLowerCase() : phrase });
    }
  }
  if (!variants.length) return { text: raw, hits: [] };
  // längere Phrasen zuerst; bei Gleichstand haben explizite "wrong"-Varianten Vorrang vor der kanonischen Schreibweise
  variants.sort((a, b) => b.phrase.length - a.phrase.length || Number(a.canon) - Number(b.canon));

  // Lookup: normalisierter Treffer -> Variante (case-insensitiv und case-sensitiv getrennt)
  const ci = new Map<string, Variant>();
  const cs = new Map<string, Variant>();
  for (const v of variants) {
    const m = v.ci ? ci : cs;
    if (!m.has(v.key)) m.set(v.key, v);
  }

  const alt = variants
    .map((v) => {
      const body = v.phrase.split(" ").map(escapeRe).join("\\s+");
      const left = v.entry.wholeWord && HAS_LOOKBEHIND ? "(?<![" + L + "])" : "";
      const right = v.entry.wholeWord ? "(?![" + L + "])" : "";
      return left + "(?:" + body + ")" + right;
    })
    .join("|");
  // Ein kombiniertes Regex mit i-Flag; Regeln mit ignoreCase=false prüfen wir danach exakt nach.
  const re = new RegExp(alt, "giu");

  const hits: Hit[] = [];
  let out = "";
  let last = 0;
  const leftOk = new RegExp("[" + L + "]", "u");
  const found_ = (function* () {
    if (HAS_LOOKBEHIND) { yield* raw.matchAll(re); return; }
    // Fallback ohne Lookbehind (ältere Safari-Versionen): Wortanfang nachträglich prüfen
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      yield m;
      if (m[0].length === 0) re.lastIndex++;
    }
  })();
  for (const m of found_) {
    const found = m[0];
    const key = norm(found);
    let v = cs.get(key) ?? ci.get(key.toLowerCase());
    // Treffer, der nur wegen des i-Flags passte, aber zu einer case-sensitiven Regel gehört, ignorieren
    if (!v) continue;
    const start = m.index!;
    if (!HAS_LOOKBEHIND && v.entry.wholeWord && start > 0 && leftOk.test(raw[start - 1])) continue;
    out += raw.slice(last, start);
    const outStart = out.length;
    out += v.entry.correct;
    hits.push({ start: outStart, end: out.length, entryId: v.entry.id, from: found, to: v.entry.correct });
    last = start + found.length;
  }
  out += raw.slice(last);
  return { text: out, hits };
}

// ---------------------------------------------------------------- Lernen aus Korrekturen

export interface Candidate { wrong: string; correct: string; reason?: string }

/** Sehr häufige Wörter: nie automatisch als "falsch" lernen (Nutzer muss explizit bestätigen). */
const STOP = new Set(
  ("der die das den dem des ein eine einen einem einer und oder aber nicht ist sind war es ich du er sie wir ihr zu im in an auf mit von für " +
    "the a an and or but not is are was it i you he she we they to of in on at with for").split(" "),
);

const tokenize = (s: string) => norm(s).split(" ").filter(Boolean);

/**
 * Vergleicht den Rohtext des Modells mit dem vom Nutzer bearbeiteten Text (Wort-Diff per LCS)
 * und liefert Lernvorschläge: zusammenhängende ersetzte Wortgruppen (1–4 Wörter) → Kandidaten.
 * Reine Zeichensetzungsänderungen und Ein-Zeichen-Wörter werden ignoriert.
 * Reine Groß-/Kleinschreibungsänderungen sind erlaubt ("acme" -> "Acme").
 */
export function learnFromEdit(rawText: string, editedText: string, maxWords = 4): Candidate[] {
  const a = tokenize(rawText);
  const b = tokenize(editedText);
  const key = (t: string) => stripEdgePunct(t).toLowerCase();
  // LCS-Tabelle über normalisierte Tokens
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = key(a[i]) === key(b[j]) && !caseChanged(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);

  const out: Candidate[] = [];
  let i = 0, j = 0, ra: string[] = [], rb: string[] = [];
  const flush = () => {
    if (ra.length && rb.length) {
      const wrong = stripEdgePunct(ra.join(" "));
      const correct = stripEdgePunct(rb.join(" "));
      if (wrong && correct && wrong !== correct && ra.length <= maxWords && rb.length <= maxWords + 1) {
        const reason = wrong.length < 2 ? "zu kurz" : STOP.has(wrong.toLowerCase()) ? "sehr häufiges Wort" : undefined;
        out.push({ wrong, correct, reason });
      }
    }
    ra = []; rb = [];
  };
  while (i < n && j < m) {
    if (key(a[i]) === key(b[j]) && !caseChanged(a[i], b[j])) { flush(); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) ra.push(a[i++]);
    else rb.push(b[j++]);
  }
  while (i < n) ra.push(a[i++]);
  while (j < m) rb.push(b[j++]);
  flush();
  return out;
}
const caseChanged = (x: string, y: string) => {
  const sx = stripEdgePunct(x), sy = stripEdgePunct(y);
  return sx !== sy && sx.toLowerCase() === sy.toLowerCase();
};

/**
 * Regel anlegen oder erweitern. Existiert schon eine Regel mit gleichem "correct" (case-sensitiv),
 * wird die falsche Schreibweise dort ergänzt; sonst entsteht ein neuer Eintrag.
 * Widerspricht die neue Regel einer bestehenden (gleiches "wrong", anderes "correct"), gewinnt die neue.
 */
export function upsertRule(dict: Dict, wrong: string, correct: string, opts: Partial<Entry> = {}): Entry {
  wrong = norm(wrong); correct = norm(correct);
  const t = nowIso();
  // Widerspruch auflösen: gleiches wrong bei anderem Eintrag entfernen
  for (const e of dict.entries)
    if (e.correct !== correct) e.wrong = e.wrong.filter((w) => w.toLowerCase() !== wrong.toLowerCase());
  let e = dict.entries.find((x) => x.correct === correct);
  if (!e) {
    e = {
      id: uid(), wrong: [], correct, lang: "*", ignoreCase: true, enforceCase: true, wholeWord: true, inPrompt: true,
      enabled: true, source: "user", uses: 0, createdAt: t, lastUsedAt: null, ...opts,
    };
    dict.entries.push(e);
  }
  if (!e.wrong.some((w) => w.toLowerCase() === wrong.toLowerCase())) e.wrong.push(wrong);
  e.uses += 1; e.lastUsedAt = t; dict.updatedAt = t;
  return e;
}

/**
 * BrainSpeak-kompatibel: reine Wortliste (eine pro Zeile oder Komma-getrennt) -> Einträge ohne wrong.
 * Bereits vorhandene Begriffe (case-insensitiv) werden übersprungen.
 */
export function importWordList(dict: Dict, text: string): number {
  let added = 0;
  const t = nowIso();
  for (const w of text.split(/[\n,;]+/).map(norm).filter(Boolean)) {
    if (dict.entries.some((e) => e.correct.toLowerCase() === w.toLowerCase())) continue;
    dict.entries.push({ id: uid(), wrong: [], correct: w, lang: "*", ignoreCase: true, enforceCase: true, wholeWord: true,
      inPrompt: true, enabled: true, source: "import", uses: 0, createdAt: t, lastUsedAt: null });
    added++;
  }
  dict.updatedAt = t;
  return added;
}

/** Nur die richtigen Schreibweisen als Liste (z. B. für den LLM-Prompt der Schreibstile, wie BrainSpeak "vocabulary"). */
export const vocabularyList = (dict: Dict): string[] => [...new Set(dict.entries.filter((e) => e.enabled).map((e) => e.correct))];

// ---------------------------------------------------------------- Whisper-Prompt

/**
 * Baut den Whisper-Prompt aus den "correct"-Begriffen (inPrompt=true).
 * Whisper erlaubt maximal ~224 Prompt-Token; wir begrenzen konservativ nach Zeichen (Standard 600)
 * und priorisieren häufig/zuletzt benutzte Einträge. Der Text soll wie normaler Text klingen,
 * nicht wie eine Liste von Befehlen.
 */
export function buildPrompt(dict: Dict, lang: Lang | "auto" = "auto", maxChars = 600): string {
  const terms = dict.entries
    .filter((e) => e.enabled && e.inPrompt && (lang === "auto" || e.lang === "*" || e.lang === lang))
    .sort((x, y) => y.uses - x.uses || (y.lastUsedAt ?? "").localeCompare(x.lastUsedAt ?? ""))
    .map((e) => e.correct);
  const prefix = lang === "en" ? "Glossary: " : "Glossar: ";
  let s = prefix;
  const seen = new Set<string>();
  for (const t of terms) {
    if (seen.has(t)) continue;
    const next = s + (seen.size ? ", " : "") + t;
    if (next.length + 1 > maxChars) break;
    s = next; seen.add(t);
  }
  return seen.size ? s + "." : "";
}

// ---------------------------------------------------------------- Import / Export

export function exportJson(dict: Dict): string {
  return JSON.stringify({ ...dict, updatedAt: nowIso() }, null, 2);
}

/** Validiert und bereinigt fremde JSON-Dateien. Wirft bei falschem Schema. */
export function parseDict(json: string): Dict {
  const o = JSON.parse(json);
  if (o?.schema !== SCHEMA || !Array.isArray(o.entries)) throw new Error("Kein gültiges Wörterbuch (schema " + SCHEMA + " erwartet)");
  const t = nowIso();
  const entries: Entry[] = [];
  for (const e of o.entries) {
    if (typeof e?.correct !== "string" || !Array.isArray(e.wrong)) continue;
    entries.push({
      id: typeof e.id === "string" ? e.id : uid(),
      wrong: e.wrong.filter((w: unknown) => typeof w === "string" && norm(w)).map(norm),
      correct: norm(e.correct),
      lang: e.lang === "de" || e.lang === "en" ? e.lang : "*",
      ignoreCase: e.ignoreCase !== false,
      enforceCase: e.enforceCase !== false,
      wholeWord: e.wholeWord !== false,
      inPrompt: e.inPrompt !== false,
      enabled: e.enabled !== false,
      source: e.source === "starter" || e.source === "user" ? e.source : "import",
      uses: Number.isFinite(e.uses) ? e.uses : 0,
      createdAt: typeof e.createdAt === "string" ? e.createdAt : t,
      lastUsedAt: typeof e.lastUsedAt === "string" ? e.lastUsedAt : null,
      category: typeof e.category === "string" ? e.category : undefined,
      note: typeof e.note === "string" ? e.note : undefined,
    });
  }
  return { schema: SCHEMA, name: typeof o.name === "string" ? o.name : "Import", updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : t, entries };
}

/** Zusammenführen: gleicher "correct" -> wrong-Listen vereinigen, uses addieren; sonst anhängen. */
export function mergeDicts(base: Dict, incoming: Dict): Dict {
  for (const inc of incoming.entries) {
    const e = base.entries.find((x) => x.correct === inc.correct);
    if (!e) { base.entries.push({ ...inc, id: uid() }); continue; }
    for (const w of inc.wrong) if (!e.wrong.some((x) => x.toLowerCase() === w.toLowerCase())) e.wrong.push(w);
    e.uses += inc.uses;
    e.inPrompt = e.inPrompt || inc.inPrompt;
  }
  base.updatedAt = nowIso();
  return base;
}

// ---------------------------------------------------------------- Store (IndexedDB, minimal)
// Empfehlung: Object Store "dict" mit einem einzigen Schlüssel "main" (ganzes Dict-Objekt).
// Bei jeder Änderung speichern (debounced) und beim Start laden; ist nichts da, woerterbuch-start.json laden.

const DB = "transkription", STORE = "dict", SESSIONS = "sessions";
let dbPromise: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const attempt = new Promise<IDBDatabase>((res, rej) => {
    const timer = setTimeout(() => rej(new Error("IndexedDB antwortet nicht")), 3000);
    const done = <T,>(fn: (v: T) => void) => (v: T) => { clearTimeout(timer); fn(v); };
    try {
      const r = indexedDB.open(DB, 2);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        if (!db.objectStoreNames.contains(SESSIONS)) db.createObjectStore(SESSIONS);
      };
      r.onsuccess = done(() => res(r.result));
      r.onerror = done(() => rej(r.error ?? new Error("IndexedDB nicht verfügbar")));
      r.onblocked = done(() => rej(new Error("IndexedDB blockiert (anderer Tab offen?)")));
    } catch (error) {
      clearTimeout(timer);
      rej(error);
    }
  });
  dbPromise = attempt;
  attempt.catch(() => { if (dbPromise === attempt) dbPromise = null; });
  return attempt;
}
function get<T>(store: string, key: string): Promise<T | null> {
  return open().then((db) => new Promise<T | null>((res, rej) => { const q = db.transaction(store).objectStore(store).get(key); q.onsuccess = () => res((q.result as T) ?? null); q.onerror = () => rej(q.error); }));
}
function put(store: string, key: string, value: unknown): Promise<void> {
  return open().then((db) => new Promise<void>((res, rej) => { const tx = db.transaction(store, "readwrite"); tx.objectStore(store).put(value, key); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }));
}
export const loadDict = (): Promise<Dict | null> => get<Dict>(STORE, "main");
export const saveDict = (d: Dict): Promise<void> => put(STORE, "main", d);

/** Gespeichertes Transkript (Rohwörter, lokale Korrekturen, Sprache, Modell). */
export interface Session { words: unknown[]; overrides: unknown[]; lang: string; model: string; savedAt: string }
export const loadSession = (): Promise<Session | null> => get<Session>(SESSIONS, "last");
export const saveSession = (s: Session): Promise<void> => put(SESSIONS, "last", s);
export async function clearSession(): Promise<void> {
  const db = await open();
  await new Promise<void>((res, rej) => { const tx = db.transaction(SESSIONS, "readwrite"); tx.objectStore(SESSIONS).delete("last"); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
}
