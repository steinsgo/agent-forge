// The dashboard screenshots in the README, taken from a real dashboard over the
// offline demo workspace, in the light and the dark theme. Usage:
//   npx tsx scripts/demo-workspace.mts <ws> && npx tsx scripts/readme-images.mts <ws> <out-dir>
// The committed images in docs/assets/ were then converted to WebP (lossless). The compare shot runs the
// demo post's review step again on another model first (a scripted reply), as issue #3's loop does.
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  Forge,
  ScriptedProvider,
  applyNodeSettings,
  buildWorkflow,
  fileArtifactStore,
  findTraces,
  listEvalRuns,
  listRuns,
  loadWorkflowFiles,
  planEdits,
  readTrace,
  recordedWorkflowRun,
  rerunCheckpoint,
  resolveNodeSettings,
  startDashboard,
  workspacePaths,
} from "../src/index.ts";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const ws = process.argv[2];
const out = process.argv[3];
if (!ws || !out) throw new Error("usage: readme-images <workspace> <out-dir>");
await mkdir(out, { recursive: true });

// The demo's launch post, its review step run again on another model with a note — issue #3's loop —
// so the compare page has two runs to set side by side (the cover is reused, not drawn again).
const paths = workspacePaths(ws);
const promote = (await loadWorkflowFiles(join(ws, ".forge", "workflows"))).workflows.find((w) => w.name === "promote");
const [launch] = await findTraces(paths, (e) => e["type"] === "workflow.start" && e["workflow"] === "promote" && String(e["task"]).startsWith("agent-forge 发布"), 2000, 1);
const recorded = launch ? recordedWorkflowRun(await readTrace(paths, launch)) : undefined;
if (!promote || !launch || !recorded) throw new Error("the workspace needs the demo's promote run (scripts/demo-workspace.mts)");
const shorter = [
  "🔥 钱花哪了？跑 agent 的人都懂这种心慌。",
  "",
  "agent-forge 帮你把账算清：",
  "✅ 每个 agent 花了多少，一眼看清",
  "✅ 设好预算，超了自动停",
  "✅ 多个 agent 一起干活，一个面板看全",
  "",
  "全部本地运行，数据不出你的电脑。",
  "",
  "#AI工具 #开发者 #效率工具 #开源",
].join("\n");
const f = await Forge.open({ root: ws, provider: new ScriptedProvider(() => shorter), userSkills: false });
const { again, edits } = planEdits(undefined, promote.nodes, ["review"]);
const settings = resolveNodeSettings(promote.nodes, (a) => f.agentSettings(a), { review: { model: "claude-sonnet-5-5" } }, recorded.settings);
const rerun = await buildWorkflow(promote, (name, node) => applyNodeSettings(f.agent(name), settings[node])).run(f.runtime, recorded.task, {
  artifacts: fileArtifactStore({ root: ws, forgeDir: join(ws, ".forge") }),
  nodeSettings: settings,
  notes: { review: "更短、更口语一点" },
  rerunOf: { traceId: launch, steps: ["review"] },
  checkpoint: rerunCheckpoint(recorded, again, { load: async () => undefined, save: async () => undefined }, edits),
});
await f.close();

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
  { name: "dashboard-compare", hash: `#/compare?a=${launch}&b=${rerun.traceId}`, to: 0 },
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
