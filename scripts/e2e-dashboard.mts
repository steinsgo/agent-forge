// End-to-end dashboard check: real server + workspace data + Chromium (Playwright must be
// installed). Usage: npx tsx scripts/demo-workspace.mts /tmp/ws && npx tsx scripts/e2e-dashboard.mts /tmp/ws /tmp/shots
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startDashboard, listEvalRuns, listRuns, workspacePaths } from "../src/index.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const ws = process.argv[2];
const shots = process.argv[3];
if (!ws || !shots) throw new Error("usage: check-dashboard <workspace> <shots-dir>");
await mkdir(shots, { recursive: true });

const dash = await startDashboard({ root: ws, port: 0, pollMs: 200 });
const runs = await listRuns(workspacePaths(ws));
const delegated = runs.find((r) => r.agent === "lead") ?? runs[0];
const compacted = runs.find((r) => r.agent === "explorer") ?? runs[0];
const latestEval = (await listEvalRuns(join(ws, ".forge")))[0];
const problems: string[] = [];
const pages: [string, string][] = [
  ["overview", "#/"],
  ["runs", "#/runs"],
  ["trace-delegation", `#/trace/${delegated?.traceId}`],
  ["trace-compaction", `#/trace/${compacted?.traceId}`],
  ["skills", "#/skills"],
  ["memory", "#/memory"],
  ["budgets", "#/budgets"],
  ["evals", "#/evals"],
  ["integrations", "#/integrations"],
  ...(latestEval ? ([["eval-run", `#/evals/${latestEval.suite}/${latestEval.id}`]] as [string, string][]) : []),
];
if (!latestEval) problems.push("the workspace has no saved eval run to show");

const browser = await chromium.launch();
for (const [vpName, viewport] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 844 }]] as const) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.on("console", (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error" || msg.type() === "warning") problems.push(`[${vpName}] console ${msg.type()}: ${msg.text()}`);
  });
  page.on("pageerror", (err: Error) => problems.push(`[${vpName}] pageerror: ${err.message}`));
  page.on("response", (res: { status(): number; url(): string }) => {
    if (res.status() >= 400) problems.push(`[${vpName}] HTTP ${res.status()} ${res.url()}`);
  });
  for (const [name, hash] of pages) {
    await page.goto(`${dash.url}/${hash}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(400);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 1) problems.push(`[${vpName}] ${name}: horizontal overflow ${overflow}px`);
    const alert = await page.locator("[role=alert]").count();
    if (alert > 0) problems.push(`[${vpName}] ${name}: page shows an error banner`);
    await page.screenshot({ path: join(shots, `${name}-${vpName}.png`), fullPage: name.startsWith("trace") ? false : true });
  }
  await page.close();
}

// Live refresh: append a run while the page is open and check that the runs list updates.
// A marker of its own, so the script can run again on the same workspace.
const marker = `live-refresh-check-${Date.now().toString(36)}`;
const live = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await live.goto(`${dash.url}/#/runs`, { waitUntil: "networkidle" });
const before = await live.evaluate((m) => document.body.innerText.includes(m), marker);
const { main } = await import("../src/cli/main.ts");
await main(["run", "--provider", "echo", "--json", "--root", ws, marker], { out: () => {}, err: () => {}, cwd: ws, env: {}, color: false });
await live.waitForTimeout(2500);
const after = await live.evaluate((m) => document.body.innerText.includes(m), marker);
if (before || !after) problems.push(`live refresh: before=${before} after=${after}`);
await live.close();

// Broken config: the overview lists it (and still renders), the budgets page explains it.
const { readFile, rm, writeFile } = await import("node:fs/promises");
const paths = workspacePaths(ws);
const budgetsBefore = await readFile(paths.budgetsFile, "utf8").catch(() => undefined);
await writeFile(paths.budgetsFile, '{"limits": [{"scope": "global", "maxUsd": "five"}]}');
try {
  const broken = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  broken.on("pageerror", (err: Error) => problems.push(`[broken config] pageerror: ${err.message}`));
  broken.on("response", (res: { status(): number; url(): string }) => {
    if (res.status() >= 400) problems.push(`[broken config] HTTP ${res.status()} ${res.url()}`);
  });
  await broken.goto(`${dash.url}/#/`, { waitUntil: "networkidle" });
  await broken.waitForTimeout(400);
  const shown = await broken.evaluate(() => document.body.innerText);
  if (!shown.includes("configuration problem") || !shown.includes(".forge/budgets.json")) problems.push("broken config: the overview does not list budgets.json as a problem");
  if (!shown.includes("Total spend")) problems.push("broken config: the overview's figures are gone");
  await broken.screenshot({ path: join(shots, "overview-problems-desktop.png") });
  await broken.goto(`${dash.url}/#/budgets`, { waitUntil: "networkidle" });
  await broken.waitForTimeout(400);
  if (!(await broken.evaluate(() => document.body.innerText.includes("budgets.json did not load")))) problems.push("broken config: the budgets page does not explain the error");
  await broken.close();
} finally {
  // The workspace as it was: no budgets.json if there was none (an empty object is not a valid policy).
  if (budgetsBefore === undefined) await rm(paths.budgetsFile, { force: true });
  else await writeFile(paths.budgetsFile, budgetsBefore);
}

await browser.close();
await dash.close();
console.log(problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "OK: no console errors, no HTTP errors, no overflow, live refresh works, config problems shown");
