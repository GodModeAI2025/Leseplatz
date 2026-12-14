import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { chunkText, buildSystem, runMode, mergeSections, type ModesFile } from "./modes.ts";
import { parseDict, importWordList, applyDictionary, emptyDict } from "./dictionary.ts";

const cfg: ModesFile = JSON.parse(readFileSync(new URL("../../public/transkription/modes.json", import.meta.url), "utf8"));
const dict = parseDict(readFileSync(new URL("../../public/transkription/woerterbuch-start.json", import.meta.url), "utf8"));

// Chunker: lange Texte ohne Satzzeichen bleiben <= 1500
const long = "wort ".repeat(2000);
const ch = chunkText(long); assert.ok(ch.length > 1 && ch.every((c) => c.length <= 1500)); console.log("chunks:", ch.length);
assert.deepEqual(chunkText("Kurz."), ["Kurz."]);

// Wortliste wie BrainSpeak: Schreibweise erzwingen
const w = emptyDict(); importWordList(w, "EnBW\nAnthropic, Claude"); assert.equal(applyDictionary("bei enbw und anthropic", w).text, "bei EnBW und Anthropic");

// Prompts
const ctx: any = { cfg, dict, outputLanguage: "de", generate: async (m: any) => { calls.push(m); return fake; } };
const calls: any[] = []; let fake = "Hallo 😀 bei encore";
const m = (id: string) => cfg.modes.find((x) => x.id === id)!;
console.log(buildSystem(m("polished"), ctx).slice(-260));
assert.ok(buildSystem(m("emoji"), ctx).includes("Add emojis moderately (about one emoji per sentence)."));
assert.ok(!buildSystem(m("facts"), ctx).includes("Proper nouns")); // wie BrainSpeak: Facts/Meeting ohne Vokabelzeile
assert.ok(buildSystem(m("facts"), ctx).includes("No personal relevance filter"));
(async () => {
  assert.equal(await runMode(m("raw"), "  Das ist encore  ", ctx), "Das ist EnBW");
  assert.equal(await runMode(m("emoji"), "x", ctx), "Hallo 😀 bei EnBW");
  fake = "kein emoji"; calls.length = 0;
  await assert.rejects(runMode(m("emoji"), "x", ctx)); assert.equal(calls.length, 2); // Retry
  assert.equal(mergeSections(["### Key points\n- a\n### Action items\n- [ ] x", "### Key points\n- b"], m("meeting").sectionTitles!),
    "### Key points\n- a\n- b\n\n### Action items\n- [ ] x");
  fake = "### Key points\n- Encore plant";
  const r = await runMode(m("meeting"), "Original text", ctx); assert.ok(r.startsWith("### Key points\n- EnBW plant") && r.endsWith("Original text"));
  console.log("MODES OK");
})();
