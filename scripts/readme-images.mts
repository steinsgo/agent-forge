// The dashboard screenshots in the README, taken from a real dashboard over the
// offline demo workspace, in the light and the dark theme. Usage:
//   npx tsx scripts/demo-workspace.mts <ws> && npx tsx scripts/readme-images.mts <ws> <out-dir>
// The committed images in docs/assets/ were then converted to WebP (lossless).
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startDashboard, listEvalRuns, listRuns, workspacePaths } from "../src/index.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const ws = process.argv[2];
const out = process.argv[3];
if (!ws || !out) throw new Error("usage: readme-images <workspace> <out-dir>");
await mkdir(out, { recursive: true });

const dash = await startDashboard({ root: ws, port: 0, pollMs: 60_000 });
const runs = await listRuns(workspacePaths(ws));
const delegated = runs.find((r) => r.agent === "lead");
const evalRun = (await listEvalRuns(join(ws, ".forge"))).find((r) => r.label !== "baseline");
if (!delegated || !evalRun) throw new Error("the workspace needs the demo's delegated run and eval runs (scripts/demo-workspace.mts)");

// Each shot ends 12px below a card of the page (cards counted from 0), from the top or from `from`.
const shots: { name: string; hash: string; to: number; from?: number }[] = [
  { name: "dashboard-trace", hash: `#/trace/${delegated.traceId}`, to: 1 },
  { name: "dashboard-context", hash: `#/trace/${delegated.traceId}`, from: 2, to: 2 },
  { name: "dashboard-eval", hash: `#/evals/${evalRun.suite}/${evalRun.id}`, to: 0 },
];

const browser = await chromium.launch();
try {
  for (const theme of ["light", "dark"] as const) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: theme });
    for (const s of shots) {
      await page.goto(`${dash.url}/${s.hash}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(500);
      const cards = page.locator("section.card");
      const box = async (i: number) => {
        const b = await cards.nth(i).boundingBox();
        if (!b) throw new Error(`${s.name}: no card ${i}`);
        return b;
      };
      const top = s.from === undefined ? 0 : (await box(s.from)).y - 16;
      const end = await box(s.to);
      const file = join(out, `${s.name}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: true, clip: { x: 0, y: top, width: 1280, height: Math.ceil(end.y + end.height + 12 - top) } });
      console.log(file);
    }
    await page.close();
  }
} finally {
  await browser.close();
  await dash.close();
}
