import assert from "node:assert/strict";
import { isHallucination, QUIET } from "./filter.ts";

assert.equal(isHallucination(["."]), true);
assert.equal(isHallucination(["…"]), true);
assert.equal(isHallucination([" ", "..."]), true);
assert.equal(isHallucination(["Ja."]), false);
assert.equal(isHallucination(["Ja."], QUIET * 3), false);
assert.equal(isHallucination(["Die"], QUIET * 1.2), true);
assert.equal(isHallucination(["Die"], QUIET * 4), false);
assert.equal(isHallucination(["Untertitel", "im", "Auftrag", "des", "ZDF"]), true);
assert.equal(isHallucination(["Thanks", "for", "watching!"]), true);
assert.equal(isHallucination(["Wir", "treffen", "uns", "morgen."]), false);
console.log("filter ok");
