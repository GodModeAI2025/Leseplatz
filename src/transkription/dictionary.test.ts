import { applyDictionary, learnFromEdit, upsertRule, buildPrompt, emptyDict, parseDict, exportJson, mergeDicts } from "./dictionary.ts";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const d = parseDict(readFileSync(new URL("../../public/transkription/woerterbuch-start.json", import.meta.url), "utf8"));
console.log("Starter-Einträge:", d.entries.length);

// 1. Lernen aus Korrektur
const raw = "Wir arbeiten bei Encore in Karlsruhe an dem Model Context Protokoll.";
const edited = "Wir arbeiten bei EnBW in Karlsruhe an dem Model Context Protocol.";
const c = learnFromEdit(raw, edited);
console.log(c);
assert.deepEqual(c.map((x) => x.wrong + "->" + x.correct), ["Encore->EnBW", "Protokoll->Protocol"]);

// 2. Regel anlegen & anwenden
const u = emptyDict();
upsertRule(u, "Encore", "EnBW");
upsertRule(u, "En BW", "EnBW");
assert.equal(u.entries.length, 1);
assert.equal(applyDictionary("Das ist encore, nicht Encoreb.", u).text, "Das ist EnBW, nicht Encoreb.");
assert.equal(applyDictionary("Bei En   BW", u).text, "Bei EnBW");
// Umlaute / ganze Wörter
upsertRule(u, "Mueller", "Müller");
assert.equal(applyDictionary("Herr Mueller und Muellerin", u).text, "Herr Müller und Muellerin");
// Keine Kettenersetzung
const k = emptyDict(); upsertRule(k, "a b", "c d"); upsertRule(k, "c d", "e f");
assert.equal(applyDictionary("a b und c d", k).text, "c d und e f");
// Widerspruch: neue Regel gewinnt
upsertRule(u, "Encore", "Encore Energie");
assert.equal(applyDictionary("Encore", u).text, "Encore Energie");

// 3. Starter-Glossar
const r = applyDictionary("Bei Encore und En B W nutzen wir Co-Pilot, Azur Open AI und den M C P Server in Karlsruhe.", d, "de");
console.log(r.text);
// 4. Prompt
console.log(buildPrompt(d, "de"));
assert.ok(buildPrompt(d, "de").length <= 601);
// 5. Export/Import-Roundtrip
const rt = parseDict(exportJson(d)); assert.equal(rt.entries.length, d.entries.length);
mergeDicts(rt, u); assert.ok(rt.entries.some((e) => e.correct === "Müller"));
console.log("ALLE TESTS OK");
