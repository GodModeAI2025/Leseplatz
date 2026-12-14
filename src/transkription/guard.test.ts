import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { stripPreamble, cutRunaway, hasLoop, isBadOutput, pickDtype, repetitionStart, tokenBudget, tooLong } from "./guard.ts";
import { buildSystem, chunkText, relevantTerms, runMode, type Generate, type ModesFile, type RunCtx } from "./modes.ts";
import { parseDict, upsertRule } from "./dictionary.ts";

const cfg: ModesFile = JSON.parse(readFileSync(new URL("../../public/transkription/modes.json", import.meta.url), "utf8"));
const dict = parseDict(readFileSync(new URL("../../public/transkription/woerterbuch-start.json", import.meta.url), "utf8"));
upsertRule(dict, "akme", "Acme");
const mode = (id: string) => cfg.modes.find((x) => x.id === id)!;

// ---- dynamic token limit: rewrite = input * 1.4 + 40 (max 400), meeting/facts max 300, mode value only an upper bound
assert.equal(tokenBudget("rewrite", 100), 180);
assert.equal(tokenBudget("rewrite", 1000), 400);
assert.equal(tokenBudget("summary", 1000), 300);
assert.equal(tokenBudget("extract", 10), 300);
assert.equal(tokenBudget("rewrite", 100, 120), 120);

// ---- loop detection
const unit = "Das ist ein Satz, der sich wiederholt. ";
assert.ok(!hasLoop(unit + unit));
assert.ok(hasLoop(unit.repeat(3)));
assert.ok(hasLoop("Anfang. " + unit.repeat(5)));
assert.ok(!hasLoop("Ein normaler Text mit verschiedenen Sätzen. Jeder Satz sagt etwas anderes. Und der dritte auch."));
assert.ok(hasLoop("a".repeat(80)));
assert.ok(!hasLoop("kurz kurz kurz kurz"));
const cut = cutRunaway("Heute ist Montag. " + unit.repeat(6), "Heute ist Montag und es regnet.");
assert.ok(cut.length < 80 && cut.startsWith("Heute ist Montag."), cut);
assert.ok(tooLong("x".repeat(300), "x".repeat(100)) && !tooLong("x".repeat(150), "x".repeat(100)));
assert.ok(isBadOutput("", "abc") && isBadOutput("  ", "abc"));

// ---- dtype: Safari starts with q4
const chrome = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
assert.equal(pickDtype(true, chrome), "q4f16");
assert.equal(pickDtype(false, chrome), "q4");
assert.equal(pickDtype(true, safari), "q4");

// ---- dictionary only with terms of the chunk, at most 15
const terms = relevantTerms(dict, "Wir reden über akme heute.", 15);
assert.deepEqual(terms, ["Acme"]);
assert.ok(relevantTerms(dict, "Nichts Besonderes hier.", 15).length === 0);
const many = parseDict(JSON.stringify({ ...dict, entries: [] }));
for (let i = 0; i < 30; i++) upsertRule(many, `begriff${i}x`, `Begriff${i}X`);
const text = Array.from({ length: 30 }, (_, i) => `begriff${i}x`).join(" ");
assert.equal(relevantTerms(many, text, 15).length, 15);

// ---- self-correction examples only for 1.5B
const base: RunCtx = { cfg, dict, outputLanguage: "en", generate: async () => "" };
assert.ok(!buildSystem(mode("facts"), base, "x").includes("The deadline is Tuesday"));
assert.ok(buildSystem(mode("facts"), { ...base, largeModel: true }, "x").includes("The deadline is Tuesday"));

// ---- German short prompts and chunk size per model
assert.ok(buildSystem(mode("polished"), { ...base, outputLanguage: "de" }, "x").startsWith("Du wandelst"));
assert.ok(buildSystem(mode("polished"), base, "x").startsWith("You convert"));
const dictation = "ähm also wir treffen uns am Dienstag um zehn Uhr bei akme. Ich bringe die Unterlagen mit, nein eigentlich schickt sie Lisa vorher per Mail. Danach gehen wir noch zusammen essen.";
assert.ok(chunkText(dictation, 600).length === 1);
assert.ok(chunkText(dictation.repeat(8), 600).every((c) => c.length <= 600));
assert.ok(chunkText(dictation.repeat(8), 1200).every((c) => c.length <= 1200));

// ---- lead-ins are cut
assert.equal(stripPreamble("Hier ist die Übersetzung:\nWir treffen uns am Donnerstag."), "Wir treffen uns am Donnerstag.");
assert.equal(stripPreamble("Hier ist der überarbeitete Text: Wir treffen uns."), "Wir treffen uns.");
assert.equal(stripPreamble("Here is the text:\n\nWe meet."), "We meet.");
assert.equal(stripPreamble("„Wir treffen uns.“"), "Wir treffen uns.");
assert.equal(stripPreamble("Hier ist es sehr schön, sagt er."), "Hier ist es sehr schön, sagt er.");
assert.equal(stripPreamble("Wir treffen uns am Donnerstag."), "Wir treffen uns am Donnerstag.");

// ---- word list: instruction wording, 1.5B only
const withTerm = (large: boolean) => buildSystem(mode("polished"), { ...base, outputLanguage: "de", largeModel: large }, "wir sprechen mit akme");
assert.ok(!withTerm(false).includes("Acme") && !withTerm(false).includes("Wörter genau"));
assert.ok(withTerm(true).includes("Schreibe diese Wörter genau so, wenn sie im Text vorkommen: Acme."));

// ---- sample dictation with fillers and a self-correction, both model profiles
const sample = "Ähm also, wir treffen uns am Dienstag, nein Donnerstag um zehn Uhr, halt im Büro.";
for (const [chunkChars, largeModel] of [[600, false], [1200, true]] as const) {
  const seen: string[] = [];
  const gen: Generate = async (msgs) => { seen.push(msgs[0].content); return "Hier ist der überarbeitete Text:\nWir treffen uns am Donnerstag um 10 Uhr im Büro."; };
  const out = await runMode(mode("polished"), sample, { cfg, dict, outputLanguage: "de", generate: gen, chunkChars, largeModel });
  assert.equal(out, "Wir treffen uns am Donnerstag um 10 Uhr im Büro.");
  assert.ok(seen[0].startsWith("Du wandelst") && !seen[0].includes("Hier ist"));
}

(async () => {
  const run = async (id: string, gen: (calls: number, input: string) => string, extra: Partial<RunCtx> = {}) => {
    let calls = 0; const notices: string[] = []; const opts: any[] = [];
    const generate: Generate = async (msgs, o) => { opts.push(o); return gen(++calls, msgs[msgs.length - 1].content); };
    const out = await runMode(mode(id), dictation, { cfg, dict, outputLanguage: "de", generate, onNotice: (n) => notices.push(n), ...extra });
    return { out, calls, notices, opts };
  };

  // good answers pass both model settings; every call carries kind and input text for the token budget
  for (const [chunkChars, largeModel] of [[600, false], [1200, true]] as const) {
    const pol = await run("polished", () => "Wir treffen uns am Dienstag um 10 Uhr bei akme.", { chunkChars, largeModel });
    assert.equal(pol.out, "Wir treffen uns am Dienstag um 10 Uhr bei Acme.");
    assert.equal(pol.calls, 1); assert.equal(pol.opts[0].kind, "rewrite"); assert.ok(pol.opts[0].inputText.includes("Dienstag"));
    const emo = await run("emoji", () => "Dienstag um 10 Uhr bei akme 🤝", { chunkChars, largeModel });
    assert.ok(emo.out.includes("🤝") && emo.out.includes("Acme"));
    const meet = await run("meeting", () => "### Key points\n- Treffen Dienstag 10 Uhr", { chunkChars, largeModel });
    assert.ok(meet.out.startsWith("### Key points") && meet.out.endsWith(dictation.trim().replace("akme", "Acme")), meet.out);
    assert.equal(meet.opts[0].kind, "summary");
  }

  // looping answer: first call loops, retry with halved chunks gives a good result
  const retry = await run("polished", (n) => (n === 1 ? "Das ist ein Satz, der sich wiederholt. ".repeat(10) : "Teilergebnis fein."), { chunkChars: 600 });
  assert.ok(retry.calls >= 3, `calls ${retry.calls}`);
  assert.ok(!hasLoop(retry.out) && retry.out.includes("Teilergebnis"));
  assert.equal(retry.notices.length, 0);

  // empty and far too long answers also trigger the retry
  const empty = await run("polished", (n) => (n === 1 ? "" : "Ok so."));
  assert.ok(empty.calls >= 3 && empty.out.includes("Ok so."));
  const longer = await run("polished", (n) => (n === 1 ? "wort ".repeat(400) : "Kurz und gut."));
  assert.ok(longer.calls >= 3 && longer.out.includes("Kurz und gut."));

  // never garbage: if every attempt is bad the original text stays, with a clear message
  const hopeless = await run("polished", () => "Endlosschleife hier. ".repeat(30));
  assert.equal(hopeless.out, dictation.replace("akme", "Acme"));
  assert.ok(hopeless.notices.some((n) => n.includes("Originaltext")));
  const hopelessEmoji = await run("emoji", () => "");
  assert.equal(hopelessEmoji.out, dictation.replace("akme", "Acme"));

  // facts may legitimately be empty
  const none = await run("facts", () => "");
  assert.equal(none.notices.length, 0);
  console.log("GUARD OK");
})();
