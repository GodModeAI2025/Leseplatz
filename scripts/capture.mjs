import { chromium } from "playwright-core";
import fs from "node:fs";

const phase = process.argv[2] || "all";
const outDir = "/opt/cursor/artifacts";
fs.mkdirSync(outDir, { recursive: true });

const context = await chromium.launchPersistentContext("/tmp/leseplatz-chrome", {
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  viewport: { width: 1440, height: 1000 },
  locale: "de-DE",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = context.pages()[0] || (await context.newPage());
page.on("console", (msg) => {
  const text = msg.text();
  if (msg.type() === "error" || msg.type() === "warning" || text.includes("MCP")) {
    console.log(`CONSOLE ${msg.type()}: ${text}`);
  }
});
page.on("pageerror", (error) => console.log("PAGEERROR", error.message));

const hf = [];
page.on("response", (response) => {
  const url = response.url();
  if (url.includes("huggingface.co") || url.includes("cdn.jsdelivr.net")) {
    const length = response.headers()["content-length"] || "";
    hf.push({ status: response.status(), url: url.slice(0, 140), length });
  }
});

function shot(name) {
  return page.screenshot({ path: `${outDir}/${name}.png`, fullPage: true });
}

await page.goto("http://127.0.0.1:5173/", { waitUntil: "networkidle" });
await page.waitForFunction(() => document.querySelectorAll("#tool-list h3").length >= 3, null, {
  timeout: 30000,
});
const mcp = await page.locator("#mcp-status").innerText();
const runtime = await page.locator("#runtime-note").innerText();
const tools = await page.locator("#tool-list h3").allInnerTexts();
console.log("MCP_STATUS", mcp);
console.log("RUNTIME", runtime);
console.log("TOOLS", tools.join(" | "));
await shot("01-werkzeuge");

if (phase === "tools") {
  await context.close();
  process.exit(0);
}

await page.locator(".chip").first().click();
await page.waitForFunction(() => document.querySelector("#hits .hit"), null, { timeout: 30000 });
const route = await page.locator("#route-line").innerText();
const firstTitle = await page.locator("#hits h3").first().innerText();
console.log("ROUTE", route.replaceAll("\n", " | "));
console.log("FIRST_HIT", firstTitle);
await page.locator("#result-panel").evaluate((node) => node.scrollIntoView({ block: "start" }));
await page.screenshot({ path: `${outDir}/02-treffer-ohne-modell.png` });

if (phase === "ask") {
  await context.close();
  process.exit(0);
}

const before = hf.length;
await page.locator("#load-button").click();
await page.waitForFunction(() => {
  const label = document.querySelector("#progress-label")?.textContent || "";
  return label.includes("%");
}, null, { timeout: 180000 });
await shot("03-download");
await page.waitForFunction(() => (document.querySelector("#model-status")?.textContent || "").startsWith("Geladen:"), null, {
  timeout: 600000,
});
await page.waitForFunction(
  () => (document.querySelector("#cache-status")?.textContent || "").includes("Im Cache"),
  null,
  { timeout: 20000 },
);
const loaded = await page.locator("#model-status").innerText();
const cache = await page.locator("#cache-status").innerText();
console.log("LOADED", loaded);
console.log("CACHE", cache);
console.log("HF_DURING_LOAD", hf.length - before);
await shot("04-modell-geladen");

await page.locator("#ask-button").click();
await page.waitForFunction(() => (document.querySelector("#status-line")?.textContent || "").startsWith("Fertig"), null, {
  timeout: 600000,
});
const answer = await page.locator("#answer").innerText();
const finalStatus = await page.locator("#status-line").innerText();
console.log("STATUS", finalStatus);
console.log("ANSWER", answer.slice(0, 700));
await page.locator("#result-panel").evaluate((node) => node.scrollIntoView({ block: "start" }));
await page.screenshot({ path: `${outDir}/05-antwort.png` });

const hfBeforeReload = hf.length;
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => document.querySelectorAll("#tool-list h3").length >= 3, null, {
  timeout: 30000,
});
const cacheAfter = await page.locator("#cache-status").innerText();
console.log("CACHE_AFTER_RELOAD", cacheAfter);
console.log("HF_DURING_RELOAD", hf.length - hfBeforeReload);
await shot("06-cache-nach-reload");

const hfBeforeSecond = hf.length;
await page.locator("#load-button").click();
await page.waitForFunction(() => (document.querySelector("#model-status")?.textContent || "").startsWith("Geladen:"), null, {
  timeout: 180000,
});
const second = await page.locator("#model-status").innerText();
const weightFetches = hf.slice(hfBeforeSecond).filter((item) => item.url.includes("model_q4"));
console.log("SECOND_LOAD", second);
console.log("WEIGHT_FETCHES_SECOND", JSON.stringify(weightFetches));
await shot("07-zweiter-ladevorgang");

await context.close();
