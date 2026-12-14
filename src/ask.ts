import { cleanModelText, type ChatTurn } from "./catalog";
import { stripMarkdown } from "./markdown";
import type { McpTool, McpToolResult } from "./mcp";

export type Hit = {
  title: string;
  url?: string;
  excerpt?: string;
  code?: string;
  language?: string;
};

export type ToolRoute = {
  name: string;
  args: Record<string, string>;
  source: "model" | "fallback";
};

type Generate = (
  messages: ChatTurn[],
  maxNewTokens: number,
  onToken?: (chunk: string) => void,
) => Promise<string>;

const LANGUAGE_HINTS: Array<[RegExp, string]> = [
  [/\btypescript\b|\bts\b/i, "typescript"],
  [/\bjavascript\b|\bjs\b/i, "javascript"],
  [/\bpython\b/i, "python"],
  [/\bc#\b|\bcsharp\b/i, "csharp"],
  [/\bpowershell\b/i, "powershell"],
  [/\bjava\b/i, "java"],
  [/\bgolang\b|\bgo\b/i, "go"],
  [/\brust\b/i, "rust"],
  [/\bsql\b/i, "sql"],
  [/\bphp\b/i, "php"],
  [/\bruby\b/i, "ruby"],
  [/\bc\+\+\b|\bcpp\b/i, "cpp"],
];

function propsOf(tool: McpTool): string[] {
  return Object.keys(tool.inputSchema?.properties ?? {});
}

function requiredOf(tool: McpTool): string[] {
  return tool.inputSchema?.required ?? [];
}

function detectLanguage(question: string): string | undefined {
  return LANGUAGE_HINTS.find(([pattern]) => pattern.test(question))?.[1];
}

function wantsCode(question: string): boolean {
  return /code|beispiel|snippet/i.test(question);
}

const DROP = new Set(
  "wie ich mir man bitte zeig zeige zeigen mal kann können muss soll ein eine einen einer einem der die das den dem des bei an ein stelle richte lege".split(" "),
);
const WORDS: Record<string, string> = {
  mit: "with", ohne: "without", und: "and", oder: "or", im: "in", für: "for", von: "of",
  auf: "on", zu: "to", zum: "to", zur: "to", unter: "under", nicht: "not",
  erstelle: "create", erstellen: "create", erzeuge: "create", erzeugen: "create",
  anlegen: "create", konfiguriere: "configure", konfigurieren: "configure",
  einrichten: "set up", lösche: "delete", löschen: "delete", aktiviere: "enable",
  aktivieren: "enable", deaktiviere: "disable", deaktivieren: "disable",
  verbinde: "connect", verbinden: "connect", bereitstellen: "deploy", bereit: "deploy",
  nutze: "use", nutzen: "use", verwende: "use", verwenden: "use", sichere: "secure",
  überwache: "monitor", überwachen: "monitor", skaliere: "scale", skalieren: "scale",
  migriere: "migrate", migrieren: "migrate", aktualisiere: "update", aktualisieren: "update",
  teste: "test", testen: "test", veröffentliche: "publish", veröffentlichen: "publish",
  installiere: "install", installieren: "install", starte: "start", starten: "start",
  bereitstellung: "deployment", funktion: "function", funktionen: "functions",
  speicher: "storage", datenbank: "database", konto: "account", anmeldung: "sign-in",
  authentifizierung: "authentication", berechtigung: "permission", berechtigungen: "permissions",
  schlüssel: "key", netzwerk: "network", skalierung: "scaling", überwachung: "monitoring",
  kosten: "cost", preis: "pricing", preise: "pricing", sicherheit: "security", fehler: "error",
  protokolle: "logs", abfrage: "query", tabelle: "table", ressource: "resource",
  ressourcen: "resources", ressourcengruppe: "resource group", abonnement: "subscription",
  richtlinie: "policy", dienst: "service", dokumentation: "documentation", beispiel: "example",
  anwendung: "application", webanwendung: "web app", umgebung: "environment",
  einstellungen: "settings", verbindung: "connection", zertifikat: "certificate",
  benutzer: "user", rolle: "role", rollen: "roles", unterschied: "difference",
  vergleich: "comparison", warum: "why", wann: "when", wo: "where", welche: "which",
};

/** Builds an English search query from a German question using a small word list. */
export function englishQuery(question: string): string {
  let text = question.trim().replace(/[?!]+$/, "");
  let prefix = "";
  let suffix = "";
  const create = text.match(/^wie\s+(?:erstelle|erzeuge|lege)\s+ich\s+(.+?)(?:\s+an)?$/i);
  const what = text.match(/^was\s+(?:ist|sind|bedeutet)\s+(.+)$/i);
  const works = text.match(/^wie\s+funktioniert\s+(.+)$/i);
  if (create) {
    prefix = "quickstart create ";
    text = create[1];
  } else if (what) {
    prefix = "what is ";
    text = what[1];
  } else if (works) {
    suffix = " works";
    text = `how ${works[1]}`;
  }
  const out: string[] = [];
  for (const raw of text.split(/[\s,;:()"„“]+|-(?=\p{L})/u)) {
    const token = raw.replace(/\.+$/, "");
    if (!token) continue;
    const key = token.toLowerCase();
    if (DROP.has(key)) continue;
    out.push(WORDS[key] ?? token);
  }
  const query = `${prefix}${out.join(" ")}${suffix}`.replace(/\s+/g, " ").trim();
  return query || question;
}

export function fallbackRoute(tools: McpTool[], question: string): ToolRoute {
  const url = question.match(/https:\/\/learn\.microsoft\.com\/\S+/)?.[0];
  if (url) {
    const fetchTool = tools.find((tool) => propsOf(tool).includes("url"));
    if (fetchTool) {
      return { name: fetchTool.name, args: { url: url.replace(/[)\].,]+$/, "") }, source: "fallback" };
    }
  }

  const english = englishQuery(question);

  if (wantsCode(question)) {
    const codeTool = tools.find(
      (tool) => /code/i.test(tool.name) && propsOf(tool).includes("query"),
    );
    if (codeTool) {
      const args: Record<string, string> = { query: english };
      const language = detectLanguage(question);
      if (language && propsOf(codeTool).includes("language")) args.language = language;
      return { name: codeTool.name, args, source: "fallback" };
    }
  }

  const search =
    tools.find((tool) => /search/i.test(tool.name) && !/code/i.test(tool.name) && propsOf(tool).includes("query")) ??
    tools.find((tool) => propsOf(tool).includes("query"));
  if (!search) {
    throw new Error("Der Server hat kein Werkzeug mit einem Suchargument gemeldet.");
  }
  // Learn's search is semantic and strongest in English.
  return { name: search.name, args: { query: english }, source: "fallback" };
}

function routerPrompt(tools: McpTool[]): string {
  const lines = tools.map((tool) => {
    const required = new Set(requiredOf(tool));
    const args = propsOf(tool)
      .map((name) => (required.has(name) ? name : `${name}?`))
      .join(", ");
    return `- ${tool.name}(${args || "keine"})`;
  });
  return [
    "Choose exactly one tool. Reply with JSON only, no markdown.",
    '{"tool":"<name>","arguments":{...}}',
    "Write search queries in English.",
    "Use a tool that takes url only when the question contains a documentation URL.",
    "Use a code tool only when the user wants a code sample.",
    "Otherwise use the documentation search tool.",
    "Tools:",
    ...lines,
  ].join("\n");
}

export function parseRoute(raw: string, tools: McpTool[]): ToolRoute | null {
  const text = cleanModelText(raw);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as { tool?: unknown; name?: unknown; arguments?: unknown };
  const name = typeof record.tool === "string" ? record.tool : typeof record.name === "string" ? record.name : "";
  const tool = tools.find((item) => item.name === name);
  if (!tool || !record.arguments || typeof record.arguments !== "object" || Array.isArray(record.arguments)) {
    return null;
  }
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(record.arguments as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) args[key] = value.trim();
  }
  for (const key of requiredOf(tool)) {
    if (!args[key]) return null;
  }
  if (propsOf(tool).includes("query") && !args.query && requiredOf(tool).includes("query")) return null;
  if (propsOf(tool).includes("query") && !args.query && !propsOf(tool).includes("url")) return null;
  return { name, args, source: "model" };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function hitFromUnknown(value: unknown): Hit | null {
  const record = asRecord(value);
  if (!record) return null;
  const description = asString(record.description);
  const content = asString(record.content) || asString(record.excerpt);
  const code = asString(record.codeSnippet) || asString(record.code);
  const url = asString(record.contentUrl) || asString(record.url) || asString(record.link);
  const language = asString(record.language);
  const title =
    asString(record.title) ||
    (description ? description.slice(0, 110) : undefined) ||
    "Treffer";
  const excerpt = content || (code ? description : description);
  if (!title && !excerpt && !code) return null;
  return { title, url, excerpt, code, language };
}

function urlKey(url: string | undefined): string | null {
  if (!url) return null;
  return url.split("#")[0].replace(/\/+$/, "").toLowerCase();
}

/** Merges hits that point to the same page, ignoring #anchors. */
export function mergeHits(hits: Hit[]): Hit[] {
  const merged: Hit[] = [];
  const byUrl = new Map<string, Hit>();
  for (const hit of hits) {
    const key = urlKey(hit.url);
    const existing = key ? byUrl.get(key) : undefined;
    if (!existing) {
      const copy = { ...hit };
      merged.push(copy);
      if (key) byUrl.set(key, copy);
      continue;
    }
    if (hit.excerpt && !existing.excerpt?.includes(hit.excerpt)) {
      existing.excerpt = existing.excerpt ? `${existing.excerpt}\n\n${hit.excerpt}` : hit.excerpt;
    }
    if (!existing.code && hit.code) {
      existing.code = hit.code;
      existing.language = existing.language ?? hit.language;
    }
  }
  return merged;
}

function parseHits(result: McpToolResult): Hit[] {
  const structured = asRecord(result.structuredContent);
  const structuredResults = structured?.results;
  if (Array.isArray(structuredResults)) {
    return structuredResults.map(hitFromUnknown).filter((hit): hit is Hit => hit !== null);
  }
  const text = result.content?.find((block) => block.type === "text")?.text?.trim() ?? "";
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const record = asRecord(parsed);
    const list = Array.isArray(parsed) ? parsed : record && Array.isArray(record.results) ? record.results : null;
    if (list) return list.map(hitFromUnknown).filter((hit): hit is Hit => hit !== null);
  } catch {
    // Fetch returns markdown rather than a JSON list.
  }
  const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return [{ title: heading || "Dokument", excerpt: text }];
}

export const TOO_SMALL_HINT =
  "Das Modell ist zu klein für eine brauchbare Antwort – bitte Qwen 0.5B wählen.";

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function looksBroken(text: string, source: string): boolean {
  const own = words(text);
  if (own.length < 4) return true;
  // Many repeated 3-word groups: the model loops.
  const grams = own.slice(0, -2).map((_, i) => own.slice(i, i + 3).join(" "));
  if (grams.length >= 6 && new Set(grams).size / grams.length < 0.6) return true;
  // Most 4-word groups already appear in the prompt: the model echoes it.
  const src = words(source);
  const srcGrams = new Set(src.slice(0, -3).map((_, i) => src.slice(i, i + 4).join(" ")));
  const own4 = own.slice(0, -3).map((_, i) => own.slice(i, i + 4).join(" "));
  if (own4.length >= 4 && own4.filter((g) => srcGrams.has(g)).length / own4.length > 0.6) return true;
  return false;
}

export function hitsFromResult(result: McpToolResult): Hit[] {
  return mergeHits(parseHits(result));
}

export function presentAnswer(answer: string, question: string, notes = ""): string {
  let text = cleanModelText(answer);
  const asked = question.trim();
  if (asked && text.toLowerCase().startsWith(asked.toLowerCase())) {
    text = text.slice(asked.length).replace(/^[\s:?]+/, "");
  }
  text = text.replace(/^(fragen?|notizen)\s*:\s*/i, "");
  // The model sometimes continues with the prompt's own labels. Cut there.
  const echo = text.search(/\b(?:fragen?|notizen)\s*:/i);
  if (echo > 0) text = text.slice(0, echo);
  text = text.replace(/\s*-{3,}\s*/g, " ");
  text = text
    .replace(/```[a-z#+]*[ \t]*/gi, "")
    .replace(/^\s*(?:bash|sh|shell|powershell|json|yaml|xml|sql|python|csharp|typescript|javascript)\s*$/gim, "")
    .replace(/`/g, "")
    .replace(/\*\*/g, "").replace(/^\s*#+\s*/gm, "").trim();
  if (looksBroken(text, `${question}\n${notes}`)) return TOO_SMALL_HINT;
  // Cut a sentence that the token limit broke off.
  const end = Math.max(text.lastIndexOf("."), text.lastIndexOf("!"), text.lastIndexOf("?"));
  if (end > 0) text = text.slice(0, end + 1);
  return text;
}

const GERMAN_WORDS = new Set(
  "der die das den dem des ein eine einer einem und oder ist sind wird werden mit von für auf im in zu zur zum nicht auch als bei kann können dass wie wenn eine".split(" "),
);
const ENGLISH_WORDS = new Set(
  "the a an and or is are was were be with of for on in to not also as at can that this it by from you your which".split(" "),
);

export function mostlyEnglish(text: string): boolean {
  const tokens = words(text);
  if (tokens.length < 6) return false;
  const en = tokens.filter((w) => ENGLISH_WORDS.has(w)).length;
  const de = tokens.filter((w) => GERMAN_WORDS.has(w)).length;
  return en > de * 1.5 && en >= 3;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function answerPrompt(question: string, hits: Hit[]): string {
  const blocks = hits.slice(0, 3).map((hit) => {
    const body = clip(stripMarkdown(hit.excerpt || hit.code || ""), 220);
    return `- ${hit.title}: ${body}`;
  });
  return [
    `Frage: ${question}`,
    "",
    "Notizen:",
    blocks.join("\n") || "(keine)",
  ].join("\n");
}

const ANSWER_SYSTEM =
  "Antworte NUR auf Deutsch, in 2–4 ganzen Sätzen, ohne Markdown, nur anhand der Notizen. Beispiel: Frage 'Was ist X?' → 'X ist …'. Wiederhole weder Frage noch Notizen.";

export async function askLearn(options: {
  question: string;
  tools: McpTool[];
  callTool: (name: string, args: Record<string, string>) => Promise<McpToolResult>;
  generate: Generate | null;
  /** False skips the model's tool choice (CPU/WASM) and uses the fallback search. */
  routeWithModel?: boolean;
  onStatus: (status: string) => void;
  onAnswerChunk: (chunk: string) => void;
}): Promise<{ route: ToolRoute; hits: Hit[]; answer: string | null; answerError: string | null }> {
  const fallback = fallbackRoute(options.tools, options.question);
  let route = fallback;
  if (options.generate && options.routeWithModel !== false) {
    options.onStatus("Das Modell wählt ein Werkzeug …");
    try {
      const raw = await options.generate(
        [
          { role: "system", content: routerPrompt(options.tools) },
          { role: "user", content: options.question },
        ],
        80,
      );
      const parsed = parseRoute(raw, options.tools);
      if (parsed) route = parsed;
    } catch (error) {
      console.warn("Werkzeugwahl", error);
    }
  }

  options.onStatus(`Frage ${route.name} …`);
  const result = await options.callTool(route.name, route.args);
  if (result.isError) {
    const text = result.content?.find((block) => block.type === "text")?.text;
    throw new Error(text || "Das Werkzeug hat einen Fehler gemeldet.");
  }
  const hits = hitsFromResult(result);

  if (!options.generate) {
    return { route, hits, answer: null, answerError: null };
  }

  options.onStatus("Das Modell schreibt eine Antwort …");
  try {
    let streamed = "";
    const prompt = answerPrompt(options.question, hits);
    const run = (userContent: string, stream: boolean) =>
      options.generate!(
        [
          { role: "system", content: ANSWER_SYSTEM },
          { role: "user", content: userContent },
        ],
        200,
        stream
          ? (chunk) => {
              streamed += chunk;
              options.onAnswerChunk(streamed);
            }
          : undefined,
      );
    let answer = (await run(prompt, true)) || streamed;
    if (mostlyEnglish(answer)) {
      options.onStatus("Antwort war Englisch, neuer Versuch auf Deutsch …");
      streamed = "";
      answer = (await run(`${prompt}\n\nAntworte jetzt auf Deutsch:`, true)) || streamed;
    }
    const raw = answer;
    return { route, hits, answer: presentAnswer(raw, options.question, prompt), answerError: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { route, hits, answer: null, answerError: message };
  }
}
