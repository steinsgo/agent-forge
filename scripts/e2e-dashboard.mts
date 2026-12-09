// End-to-end dashboard check: real server + workspace data + Chromium (Playwright must be
// installed). Usage: npx tsx scripts/demo-workspace.mts /tmp/ws && npx tsx scripts/e2e-dashboard.mts /tmp/ws /tmp/shots
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startDashboard, listEvalRuns, listRuns, parseWorkflowFile, ScriptedProvider, workspacePaths } from "../src/index.ts";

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
// The promotion workflow's two runs (scripts/demo-workspace.mts): all outputs final, and one whose edit failed.
// (Picked by the editor's prompt: the launch workflow's editor, below, answers too.)
// The oldest: re-runs this script starts (below) add newer ones, and the script can run again on the same workspace.
const promoted = runs.findLast((r) => r.agent === "editor" && r.status === "ok" && r.task.includes("(brief:"));
const partial = runs.find((r) => r.agent === "editor" && r.status !== "ok" && r.task.includes("(brief:"));
const problems: string[] = [];
const pages: [string, string][] = [
  ["overview", "#/"],
  ["runs", "#/runs"],
  ["trace-delegation", `#/trace/${delegated?.traceId}`],
  ["trace-compaction", `#/trace/${compacted?.traceId}`],
  ...(promoted ? ([["trace-outputs", `#/trace/${promoted.traceId}`]] as [string, string][]) : []),
  ...(partial ? ([["trace-partial", `#/trace/${partial.traceId}`]] as [string, string][]) : []),
  ["skills", "#/skills"],
  ["memory", "#/memory"],
  ["budgets", "#/budgets"],
  ["evals", "#/evals"],
  ["integrations", "#/integrations"],
  ["render", "#/render"],
  ...(latestEval ? ([["eval-run", `#/evals/${latestEval.suite}/${latestEval.id}`]] as [string, string][]) : []),
];
if (!latestEval) problems.push("the workspace has no saved eval run to show");
if (!promoted || !partial) problems.push("the workspace has no promotion workflow runs (final outputs) to show");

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

// Final outputs (issue #2): right below the summary, the post (copyable) and the cover (previewed,
// downloadable as SVG and as a PNG the browser draws); a failed edit leaves the draft, marked partial.
if (promoted && partial) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, permissions: ["clipboard-read", "clipboard-write"] });
  const fo = await ctx.newPage();
  fo.on("pageerror", (err: Error) => problems.push(`[final outputs] pageerror: ${err.message}`));
  await fo.goto(`${dash.url}/#/trace/${promoted.traceId}`, { waitUntil: "networkidle" });
  await fo.waitForTimeout(400);
  const layout = await fo.evaluate(() => {
    const next = document.querySelector(".trace-title")?.closest("section")?.nextElementSibling;
    const img = document.querySelector<HTMLImageElement>(".fo-figure img");
    return { second: next?.classList.contains("fo") ? "fo" : (next?.className ?? "nothing"), items: document.querySelectorAll(".fo-item").length, partial: document.querySelectorAll(".fo-partial").length, img: img ? [img.naturalWidth, img.naturalHeight] : null };
  });
  if (layout.second !== "fo") problems.push(`final outputs: not right below the trace summary (got ${layout.second})`);
  if (layout.items !== 2 || layout.partial !== 0) problems.push(`final outputs: expected 2 final items, got ${layout.items} (${layout.partial} partial)`);
  if (!layout.img || layout.img[0] !== 1080 || layout.img[1] !== 1440) problems.push(`final outputs: the cover preview did not load at 1080×1440 (${JSON.stringify(layout.img)})`);
  await fo.getByRole("button", { name: "Copy text" }).click();
  const copied = await fo.evaluate(() => navigator.clipboard.readText());
  if (!copied.includes("agent-forge") || !copied.startsWith("🔥")) problems.push(`final outputs: Copy text copied ${JSON.stringify(copied.slice(0, 40))}`);
  const [png] = await Promise.all([fo.waitForEvent("download"), fo.getByRole("button", { name: "Download cover.svg as PNG" }).click()]);
  const pngPath = join(shots, "cover-download.png");
  await png.saveAs(pngPath);
  const bytes = await (await import("node:fs/promises")).readFile(pngPath);
  const isPng = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!isPng || bytes.readUInt32BE(16) !== 1080 || bytes.readUInt32BE(20) !== 1440 || png.suggestedFilename() !== "cover.png") {
    problems.push(`final outputs: Download PNG gave ${png.suggestedFilename()} (${isPng ? `${bytes.readUInt32BE(16)}×${bytes.readUInt32BE(20)}` : "not a PNG"})`);
  }
  const [svgFile] = await Promise.all([fo.waitForEvent("download"), fo.getByRole("link", { name: "Download cover.svg as SVG" }).click()]);
  if (svgFile.suggestedFilename() !== "cover.svg") problems.push(`final outputs: Download SVG gave ${svgFile.suggestedFilename()}`);
  // Download all (ROADMAP 150): one .zip with the post, the cover as SVG and as PNG, and a list of what is what;
  // checked with Python's zipfile (CRC of every entry).
  const [zip] = await Promise.all([fo.waitForEvent("download"), fo.getByRole("button", { name: "Download all (.zip)" }).click()]);
  const zipPath = join(shots, "outputs.zip");
  await zip.saveAs(zipPath);
  const { execFileSync } = await import("node:child_process");
  const listing = JSON.parse(
    execFileSync("python3", ["-I", "-c", "import json,sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);bad=z.testzip();print(json.dumps({'bad':bad,'names':z.namelist(),'post':z.read([n for n in z.namelist() if n.endswith('.txt') and not n.endswith('outputs.txt')][0]).decode(),'list':z.read([n for n in z.namelist() if n.endswith('outputs.txt')][0]).decode(),'png':z.read([n for n in z.namelist() if n.endswith('.png')][0])[:8].hex()}))", zipPath], { encoding: "utf8" }),
  ) as { bad: string | null; names: string[]; post: string; list: string; png: string };
  const folder = `promote-${promoted.traceId.slice(-6)}`;
  const expected = [`${folder}/01 Final post.txt`, `${folder}/02 cover.svg`, `${folder}/02 cover.png`, `${folder}/outputs.txt`];
  if (listing.bad !== null || JSON.stringify(listing.names) !== JSON.stringify(expected)) problems.push(`download all: ${JSON.stringify({ bad: listing.bad, names: listing.names })}`);
  if (listing.post !== copied || listing.png !== "89504e470d0a1a0a" || !listing.list.includes("01 Final post — final (from review)") || zip.suggestedFilename() !== `${folder}-outputs.zip`) problems.push(`download all: contents ${JSON.stringify({ list: listing.list.slice(0, 200), png: listing.png, file: zip.suggestedFilename() })}`);
  await fo.getByRole("link", { name: "review" }).first().click();
  await fo.waitForTimeout(600);
  if (!(await fo.evaluate(() => document.querySelector(".run-sec.flash h2")?.textContent === "editor"))) problems.push("final outputs: 'from review' does not lead to the editor's run");
  await fo.goto(`${dash.url}/#/trace/${partial.traceId}`, { waitUntil: "networkidle" });
  await fo.waitForTimeout(400);
  const shown = await fo.evaluate(() => ({ partial: document.querySelectorAll(".fo-partial").length, text: document.querySelector(".fo-partial")?.textContent ?? "" }));
  if (shown.partial !== 1 || !shown.text.includes("Partial") || !shown.text.includes("review failed") || !shown.text.includes("draft's result")) problems.push(`final outputs: the failed run's draft is not marked partial (${JSON.stringify(shown)})`);
  // Existing images attached by the launch workflow (issue #5): after the post, the cover and the cards, in
  // the order listed, and the one that is missing named with its reason. The cards (ROADMAP 158): the
  // post's six points as two numbered images.
  const launchRun = runs.find((r) => r.agent === "editor" && r.task.startsWith("Edit this draft into its final version:"));
  if (!launchRun) problems.push("final outputs: the demo workspace has no launch run (attached images)");
  else {
    await fo.goto(`${dash.url}/#/trace/${launchRun.traceId}`, { waitUntil: "networkidle" });
    await fo.waitForTimeout(500);
    const att = await fo.evaluate(() => {
      const items = [...document.querySelectorAll(".fo-item")];
      const shots = items[3];
      const cards = items[2];
      return {
        titles: items.map((i) => i.querySelector(".fo-title")?.textContent),
        cards: [...(cards?.querySelectorAll(".fo-figure") ?? [])].map((f) => ({ loaded: ((f.querySelector("img") as HTMLImageElement | null)?.naturalWidth ?? 0) > 0, name: (f.querySelector("figcaption")?.textContent ?? "").split(" · ")[0] })),
        images: [...(shots?.querySelectorAll(".fo-figure img") ?? [])].map((i) => (i as HTMLImageElement).naturalWidth > 0),
        names: [...(shots?.querySelectorAll("figcaption") ?? [])].map((c) => (c.textContent ?? "").split(" · ")[0]),
        notAttached: shots?.querySelector(".fo-unattached")?.textContent ?? "",
      };
    });
    if (JSON.stringify(att.titles) !== JSON.stringify(["Final post", "Cover", "Cards", "Screenshots"])) problems.push(`final outputs: launch outputs in the wrong order ${JSON.stringify(att.titles)}`);
    if (JSON.stringify(att.cards) !== JSON.stringify([{ loaded: true, name: "cards-1.svg" }, { loaded: true, name: "cards-2.svg" }])) problems.push(`final outputs: cards ${JSON.stringify(att.cards)}`);
    if (att.images.length !== 2 || !att.images.every(Boolean) || att.names[0] !== "screenshots-1-terminal.svg" || att.names[1] !== "screenshots-2-logo.svg") problems.push(`final outputs: attached images ${JSON.stringify(att)}`);
    if (!att.notAttached.includes("assets/diagram.png") || !att.notAttached.includes("no such file")) problems.push(`final outputs: the missing attachment is not named (${JSON.stringify(att.notAttached)})`);
    await fo.screenshot({ path: join(shots, "trace-attach-desktop.png"), fullPage: true });
    const [launchZip] = await Promise.all([fo.waitForEvent("download"), fo.getByRole("button", { name: "Download all (.zip)" }).click()]);
    await launchZip.saveAs(join(shots, "launch-outputs.zip"));
    const { execFileSync } = await import("node:child_process");
    const got = JSON.parse(execFileSync("python3", ["-I", "-c", "import json,sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(json.dumps({'bad':z.testzip(),'names':[n.split('/',1)[1] for n in z.namelist()],'list':z.read([n for n in z.namelist() if n.endswith('outputs.txt')][0]).decode()}))", join(shots, "launch-outputs.zip")], { encoding: "utf8" })) as { bad: string | null; names: string[]; list: string };
    const want = ["01 Final post.txt", "02 cover.svg", "02 cover.png", "03 cards-1.svg", "03 cards-1.png", "03 cards-2.svg", "03 cards-2.png", "04 screenshots-1-terminal.svg", "04 screenshots-1-terminal.png", "04 screenshots-2-logo.svg", "04 screenshots-2-logo.png", "outputs.txt"];
    if (got.bad !== null || JSON.stringify(got.names) !== JSON.stringify(want) || !got.list.includes("not attached: assets/diagram.png — no such file")) problems.push(`download all (launch): ${JSON.stringify(got)}`);
    // "Make cards" on the final post (ROADMAP 162): the Covers & cards page opens with that text, as cards,
    // and the page's own saved draft stays as it was until that text is edited.
    await fo.evaluate(() => localStorage.setItem("agent-forge.render", JSON.stringify({ template: "cover", text: "- my own draft" })));
    await fo.getByRole("link", { name: "Make cards" }).first().click();
    await fo.waitForFunction(() => document.querySelectorAll(".studio-images img").length === 2, null, { timeout: 5000 }).catch(() => undefined);
    const made = await fo.evaluate(() => ({
      hash: location.hash,
      source: document.querySelector(".studio-source")?.textContent ?? "",
      text: (document.querySelector("#studio-text") as HTMLTextAreaElement | null)?.value.split("\n")[0] ?? "",
      cards: document.querySelectorAll(".studio-images img").length,
      draft: (JSON.parse(localStorage.getItem("agent-forge.render") ?? "{}") as { text?: string }).text,
    }));
    if (!made.hash.startsWith("#/render?trace=") || !made.source.startsWith("Text from Final post · ") || !made.text.startsWith("🔥 agent-forge v0.1") || made.cards !== 2 || made.draft !== "- my own draft") problems.push(`make cards: ${JSON.stringify(made)}`);
  }
  await ctx.close();
}

// Covers & cards (ROADMAP 161): the render templates on pasted text, drawn by the server, downloaded by the browser.
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const st = await ctx.newPage();
  st.on("console", (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error") problems.push(`covers & cards: console error ${msg.text()}`);
  });
  await st.goto(`${dash.url}/#/render`, { waitUntil: "networkidle" });
  await st.fill("#studio-text", Array.from({ length: 8 }, (_, i) => `- 第 ${i + 1} 点：一句要点`).join("\n"));
  await st.fill("#studio-title", "八个要点");
  await st.waitForFunction(() => document.querySelectorAll(".studio-images img").length === 2, null, { timeout: 5000 }).catch(() => undefined);
  const cards = await st.evaluate(async () => {
    const imgs = [...document.querySelectorAll(".studio-images img")] as HTMLImageElement[];
    await Promise.all(imgs.map((i) => i.decode().catch(() => undefined)));
    return imgs.map((i) => [i.naturalWidth, i.naturalHeight, i.alt]);
  });
  if (JSON.stringify(cards) !== JSON.stringify([[1080, 1440, "Card 1 preview"], [1080, 1440, "Card 2 preview"]])) problems.push(`covers & cards: cards ${JSON.stringify(cards)}`);
  const [zip] = await Promise.all([st.waitForEvent("download"), st.getByRole("button", { name: "Download all (.zip)" }).click()]);
  await zip.saveAs(join(shots, "studio.zip"));
  const { execFileSync } = await import("node:child_process");
  const names = JSON.parse(execFileSync("python3", ["-I", "-c", "import json,sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps(z.namelist()))", join(shots, "studio.zip")], { encoding: "utf8" })) as string[];
  if (JSON.stringify(names) !== JSON.stringify(["cards-1.svg", "cards-1.png", "cards-2.svg", "cards-2.png"])) problems.push(`covers & cards: zip ${JSON.stringify(names)}`);
  // A logo picked from a file (ROADMAP 164): drawn on every card.
  await st.setInputFiles("#studio-logo", { name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f24"/></svg>') });
  await st.waitForTimeout(800);
  const logos = await st.evaluate(async () => Promise.all([...document.querySelectorAll(".studio-images img")].map(async (i) => (await (await fetch((i as HTMLImageElement).src)).text()).includes('<image href="data:image/svg+xml;base64,'))));
  if (JSON.stringify(logos) !== JSON.stringify([true, true])) problems.push(`covers & cards: logo ${JSON.stringify(logos)}`);
  // The look as a workflow step and a terminal command (ROADMAP 172): the step parses as a workflow's and
  // keeps the fields; the command, run by a shell, draws the same cards.
  await st.fill("#studio-kicker", "It's \"new\" · 2026");
  await st.check("#studio-brand");
  await st.getByText("Use this look in a workflow or a terminal").click();
  const use = await st.evaluate(() => ({ step: document.querySelector("#studio-step")?.textContent ?? "", command: document.querySelector("#studio-command")?.textContent ?? "" }));
  try {
    const def = parseWorkflowFile(`name: look\nnodes:\n  - id: post\n    agent: assistant\n    prompt: "{{task}}"\n${use.step}\n`);
    const node = def.nodes.find((n) => n.id === "cards");
    const want = { template: "cards", from: "post", fields: { title: "八个要点", kicker: 'It\'s "new" · 2026', footer: "github.com/steinsgo/agent-forge", theme: "warm", accent: "#FF2442", logo: "logo.svg" }, size: { width: 1080, height: 1440 } };
    if (JSON.stringify(node?.render) !== JSON.stringify(want)) problems.push(`covers & cards: the step reads back as ${JSON.stringify(node?.render)}`);
  } catch (err) {
    problems.push(`covers & cards: the step does not parse (${String(err)}): ${use.step}`);
  }
  {
    const { mkdtemp, writeFile: write, readdir: list } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const cwd = await mkdtemp(join(tmpdir(), "forge-e2e-look-"));
    await write(join(cwd, "post.md"), Array.from({ length: 8 }, (_, i) => `- 第 ${i + 1} 点：一句要点`).join("\n"));
    await write(join(cwd, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f24"/></svg>');
    const cli = `npx tsx ${join(process.cwd(), "src/cli/main.ts")}`;
    try {
      execFileSync("bash", ["-c", use.command.replace(/^forge /, `${cli} `)], { cwd, stdio: "pipe" });
      const made = (await list(cwd)).filter((n) => n.startsWith("cards-")).sort();
      if (JSON.stringify(made) !== JSON.stringify(["cards-1.svg", "cards-2.svg"])) problems.push(`covers & cards: the command made ${JSON.stringify(made)}: ${use.command}`);
    } catch (err) {
      problems.push(`covers & cards: the command failed (${String((err as { stderr?: Buffer }).stderr ?? err)}): ${use.command}`);
    }
  }
  await st.screenshot({ path: join(shots, "render-use-desktop.png"), fullPage: true });
  await st.uncheck("#studio-brand");
  await st.fill("#studio-kicker", "");
  // A cover in a brand colour, then an empty title: said on the page, no failing request.
  await st.getByRole("button", { name: "Cover", exact: true }).click();
  await st.fill("#studio-title", "春季新品上线");
  await st.check("#studio-brand");
  await st.waitForTimeout(700);
  const cover = await st.evaluate(() => ({ imgs: document.querySelectorAll(".studio-images img").length, zip: (document.querySelector(".studio-bar .btn") as HTMLElement | null)?.hidden }));
  if (cover.imgs !== 1 || cover.zip !== true) problems.push(`covers & cards: cover ${JSON.stringify(cover)}`);
  const [png] = await Promise.all([st.waitForEvent("download"), st.getByRole("button", { name: "Download cover.svg as PNG" }).click()]);
  await png.saveAs(join(shots, "studio-cover.png"));
  const head = execFileSync("python3", ["-I", "-c", "import sys;print(open(sys.argv[1],'rb').read(8).hex())", join(shots, "studio-cover.png")], { encoding: "utf8" }).trim();
  if (head !== "89504e470d0a1a0a" || png.suggestedFilename() !== "cover.png") problems.push(`covers & cards: PNG ${head} ${png.suggestedFilename()}`);
  let failed = 0;
  st.on("response", (res: { status(): number }) => {
    if (res.status() >= 400) failed++;
  });
  await st.fill("#studio-title", "");
  await st.waitForTimeout(600);
  const said = await st.evaluate(() => document.querySelector("#studio-msg")?.textContent ?? "");
  if (!said.includes("The cover needs a title") || failed) problems.push(`covers & cards: empty title (${JSON.stringify(said)}, ${failed} failed requests)`);
  await st.screenshot({ path: join(shots, "render-cover-desktop.png") });
  // Leaving the page during typing's pause: the drawing it waited for is not made (no request after it).
  let drawnAfter = 0;
  await st.fill("#studio-title", "Left before the pause ended");
  await st.evaluate(() => {
    location.hash = "#/runs";
  });
  st.on("request", (req: { url(): string }) => {
    if (req.url().endsWith("/api/render")) drawnAfter++;
  });
  await st.waitForTimeout(600);
  if (drawnAfter) problems.push(`covers & cards: ${drawnAfter} drawing(s) made after leaving the page`);
  await ctx.close();
}

// Runs → Final outputs (issue #7): a workflow run that declares outputs has one row of its own, its
// steps under it, and that row's link opens the trace on the Final outputs card, focused; by keyboard
// too, and the partial run the same way. Agent runs keep their own links.
if (promoted && partial) {
  const rl = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  rl.on("pageerror", (err: Error) => problems.push(`[runs → outputs] pageerror: ${err.message}`));
  const link = (traceId: string) => rl.locator(`a.fo-link[href="#/trace/${traceId}?section=outputs"]`);
  const landed = () =>
    rl.evaluate(() => {
      const card = document.querySelector(".fo")?.getBoundingClientRect();
      return { hash: location.hash, focus: document.activeElement?.id ?? "", top: card ? Math.round(card.top) : null, partial: document.querySelectorAll(".fo-partial").length };
    });
  await rl.goto(`${dash.url}/#/runs`, { waitUntil: "networkidle" });
  await rl.waitForTimeout(300);
  const rows = await rl.evaluate((traceId) => {
    const row = document.querySelector(`a.fo-link[href="#/trace/${traceId}?section=outputs"]`)?.closest("tr");
    const steps: string[] = [];
    for (let tr = row?.nextElementSibling; tr && tr.getAttribute("data-depth") !== "0"; tr = tr.nextElementSibling) steps.push(tr.querySelector(".c-agent a")?.textContent ?? "");
    return { links: document.querySelectorAll("a.fo-link").length, steps, name: row?.querySelector(".c-agent")?.textContent ?? "" };
  }, promoted.traceId);
  if ((await link(promoted.traceId).count()) !== 1 || (await link(partial.traceId).count()) !== 1) problems.push("runs → outputs: a promotion run does not have exactly one Final outputs link");
  if (rows.name !== "workflow promote" || rows.steps[0] !== "copywriter" || [...rows.steps].sort().join(",") !== "copywriter,designer,editor") problems.push(`runs → outputs: the run's steps are not grouped under it in the order they ran (${JSON.stringify(rows)})`);
  if (delegated && (await rl.locator(`tr:not(.wf-row) a[href="#/trace/${delegated.traceId}?run=${delegated.runId}"]`).count()) !== 1) problems.push("runs → outputs: an agent run lost its own link");
  await rl.screenshot({ path: join(shots, "runs-outputs-desktop.png") });
  // The Overview's recent runs show a workflow run as one entry that opens its Final outputs.
  await rl.goto(`${dash.url}/#/`, { waitUntil: "networkidle" });
  await rl.waitForTimeout(300);
  const grouped = await rl.evaluate(() => {
    const items = [...document.querySelectorAll<HTMLAnchorElement>("a.run-item")].map((a) => ({ href: a.getAttribute("href") ?? "", text: a.textContent ?? "" }));
    const workflows = items.filter((i) => i.href.endsWith("?section=outputs"));
    const traces = workflows.map((w) => w.href.slice("#/trace/".length, -"?section=outputs".length));
    return { workflows: workflows.length, labelled: workflows.every((w) => /Final outputs \(\d+\) →/.test(w.text)), stepsToo: items.filter((i) => traces.some((t) => i.href.startsWith(`#/trace/${t}?run=`))).length };
  });
  if (!grouped.workflows || !grouped.labelled || grouped.stepsToo) problems.push(`overview: workflow runs are not one entry each with their Final outputs (${JSON.stringify(grouped)})`);
  await rl.goto(`${dash.url}/#/runs`, { waitUntil: "networkidle" });
  await rl.waitForTimeout(300);
  await link(promoted.traceId).click();
  await rl.waitForTimeout(600);
  const byMouse = await landed();
  if (!byMouse.hash.endsWith("?section=outputs") || byMouse.focus !== "fo-title" || byMouse.top === null || byMouse.top < 40 || byMouse.top > 120 || byMouse.partial !== 0) problems.push(`runs → outputs: the link does not land on the focused card (${JSON.stringify(byMouse)})`);
  await rl.goto(`${dash.url}/#/runs`, { waitUntil: "networkidle" });
  await rl.waitForTimeout(300);
  await link(partial.traceId).focus();
  await rl.keyboard.press("Enter");
  await rl.waitForTimeout(600);
  const byKeyboard = await landed();
  if (byKeyboard.focus !== "fo-title" || byKeyboard.partial !== 1) problems.push(`runs → outputs: by keyboard, the partial run's card is not focused (${JSON.stringify(byKeyboard)})`);
  await rl.close();
}

// Model settings for one run (issue #3): with runs on, each agent step of a workflow shows its agent's
// model and effort and where the model goes; a step set for this run is tagged so in its trace.
{
  const runDash = await startDashboard({ root: ws, port: 0, pollMs: 200, runs: { provider: "echo" } });
  const ms = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  ms.on("pageerror", (err: Error) => problems.push(`[model settings] pageerror: ${err.message}`));
  ms.on("console", (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error") problems.push(`[model settings] console error: ${msg.text()}`);
  });
  await ms.goto(`${runDash.url}/#/agents`, { waitUntil: "networkidle" });
  const model = ms.locator("#ms-report-research-model");
  await model.locator("xpath=ancestor::details[1]/summary").click();
  await model.fill("codex:gpt-5.5");
  await ms.waitForTimeout(700);
  const route = (await model.locator("xpath=ancestor::tr[1]").locator(".ms-route").textContent()) ?? "";
  if (!route.includes("Codex CLI · gpt-5.5")) problems.push(`model settings: typing codex:gpt-5.5 shows ${JSON.stringify(route.slice(0, 80))}`);
  const maxLabel = await ms.locator("#ms-report-research-effort option[value=max]").textContent();
  if (maxLabel !== "max") problems.push(`model settings: Codex max is offered as ${JSON.stringify(maxLabel)}`);
  // Back to an offline model, then run with only the effort set for this step.
  await model.fill("");
  await ms.waitForTimeout(500);
  await ms.selectOption("#ms-report-research-effort", "max");
  await ms.fill("#wf-task-report", "What does the budget guard check?");
  await ms.locator("form[aria-label='Run workflow report'] button[type=submit]").click();
  await ms.waitForURL(/#\/trace\//);
  await ms.waitForTimeout(1500);
  const tags = await ms.evaluate(() => [...document.querySelectorAll(".run-sec-head")].map((el) => el.textContent ?? ""));
  if (!tags.some((t) => t.includes("researcher") && t.includes("effort max") && t.includes("effort set for this run"))) problems.push(`model settings: the trace does not tag the researcher's effort as set for this run (${JSON.stringify(tags)})`);
  await ms.screenshot({ path: join(shots, "trace-settings-desktop.png") });

  // Run a step again (ROADMAP 149): on the finished promotion run, "Run review again…" with a note starts
  // a new run that re-runs only the review and says what it re-ran.
  if (promoted) {
    await ms.goto(`${runDash.url}/#/trace/${promoted.traceId}`, { waitUntil: "networkidle" });
    await ms.waitForTimeout(400);
    const control = ms.locator("details.rerun").filter({ hasText: "Run review again…" });
    if ((await control.count()) !== 1) problems.push(`run again: the review step has ${await control.count()} "Run review again…" controls`);
    else {
      // Reached from the Final post entry: its "Run review again…" opens this control, focus in the note.
      await ms.getByRole("button", { name: "Run review again…" }).click();
      await ms.waitForTimeout(400);
      if (!(await control.evaluate((d) => (d as HTMLDetailsElement).open && document.activeElement === d.querySelector("textarea")))) problems.push("run again: the output's link does not open the step's control with the note focused");
      await control.locator("textarea").fill("shorter, warmer");
      // Another effort for this step, this run only (ROADMAP 177).
      await control.locator("select").selectOption("low");
      await control.locator("button[type=submit]").click();
      await ms.waitForURL((u: URL) => /#\/trace\//.test(u.hash) && !u.hash.includes(promoted.traceId));
      await ms.waitForTimeout(1500);
      const head = (await ms.locator(".trace-chips").first().textContent()) ?? "";
      const review = await ms.evaluate(() => [...document.querySelectorAll(".fo-item")].map((i) => i.textContent ?? "").find((t) => t.includes("Final post")) ?? "");
      if (!head.includes("re-run of") || !head.includes("· review") || !head.includes("1 note")) problems.push(`run again: the new trace does not say it re-ran review (${JSON.stringify(head)})`);
      const compareLink = await ms.locator(".trace-chips a", { hasText: "compare" }).first().getAttribute("href");
      if (!compareLink?.startsWith(`#/compare?a=${encodeURIComponent(promoted.traceId)}&b=`)) problems.push(`run again: the re-run tag's compare link is ${JSON.stringify(compareLink)}`);
      if (!review.includes("Note for this run: shorter, warmer")) problems.push("run again: the review did not get its note");
      const reTags = await ms.evaluate(() => [...document.querySelectorAll(".run-sec-head")].map((el) => el.textContent ?? ""));
      if (!reTags.some((t) => t.includes("effort low") && t.includes("effort set for this run"))) problems.push(`run again: the review's effort for this run is not shown (${JSON.stringify(reTags)})`);
      await ms.screenshot({ path: join(shots, "trace-rerun-desktop.png") });
      // Compare (ROADMAP 173): the re-run with the run it re-ran — first in the list — the post's changes
      // marked, the reused cover the same images, the run that re-ran named on B's side.
      const rerunId = decodeURIComponent(new URL(ms.url()).hash.replace(/^#\/trace\//, "").split("?")[0] ?? "");
      await ms.locator("details.fo-compare > summary").click();
      const first = ms.locator(".cmp-pick li").first();
      await first.locator("a").waitFor({ timeout: 5000 }).catch(() => undefined);
      if (!((await first.textContent()) ?? "").includes("the run this re-ran")) problems.push(`compare: the run it re-ran is not first (${JSON.stringify(await first.textContent())})`);
      await first.locator("a").click();
      await ms.waitForURL(/#\/compare\?/);
      await ms.locator(".cmp-output").first().waitFor({ timeout: 5000 }).catch(() => undefined);
      const cmp = await ms.evaluate(() => ({
        hash: decodeURIComponent(location.hash),
        runs: [...document.querySelectorAll(".cmp-run .mono")].map((a) => a.getAttribute("href") ?? ""),
        outputs: [...document.querySelectorAll(".cmp-output")].map((o) => ({
          title: o.querySelector(".cmp-output-title")?.textContent ?? "",
          summary: o.querySelector(".cmp-summary")?.textContent ?? "",
          ins: [...o.querySelectorAll("ins")].map((i) => i.textContent ?? "").join(""),
          del: o.querySelectorAll("del").length,
          images: o.querySelectorAll(".cmp-images img").length,
        })),
      }));
      const post = cmp.outputs.find((o) => o.title === "Final post");
      const cover = cmp.outputs.find((o) => o.title === "Cover");
      if (!cmp.hash.includes(`a=${promoted.traceId}`) || !cmp.hash.includes(`b=${rerunId}`) || cmp.runs.length !== 2) problems.push(`compare: A and B are not the original and the re-run (${JSON.stringify(cmp.hash)})`);
      if (!post || post.summary === "same text" || !post.ins.includes("shorter, warmer")) problems.push(`compare: the post's changes are not marked (${JSON.stringify(post)})`);
      if (!cover || cover.summary !== "the same images (B reused A's: not run again)" || cover.images !== 2) problems.push(`compare: the reused cover (${JSON.stringify(cover)})`);
      await ms.screenshot({ path: join(shots, "compare-desktop.png"), fullPage: true });
      // Swap A and B (and Back): the page follows its URL.
      const heads = () => ms.evaluate(() => [...document.querySelectorAll(".cmp-run .mono")].map((a) => a.textContent ?? ""));
      const before = await heads();
      await ms.getByRole("link", { name: "Swap A and B" }).click();
      await ms.waitForTimeout(500);
      const swapped = await heads();
      await ms.goBack();
      await ms.waitForTimeout(500);
      const back = await heads();
      if (JSON.stringify(swapped) !== JSON.stringify([...before].reverse()) || JSON.stringify(back) !== JSON.stringify(before)) problems.push(`compare: swap/back do not follow the URL (${JSON.stringify({ before, swapped, back })})`);
      await ms.setViewportSize({ width: 390, height: 844 });
      await ms.waitForTimeout(300);
      const narrow = await ms.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (narrow > 0) problems.push(`compare: ${narrow}px of horizontal scroll at 390px`);
      await ms.screenshot({ path: join(shots, "compare-mobile.png"), fullPage: true });
      await ms.setViewportSize({ width: 1280, height: 900 });
    }
  }
  // Edit a step's text (ROADMAP 166): on the launch run, the final post edited by hand starts a new run whose
  // final post is that text and whose cards are drawn from it; no agent step runs again.
  const launchRun = runs.find((r) => r.agent === "editor" && r.task.startsWith("Edit this draft into its final version:"));
  if (launchRun) {
    await ms.goto(`${runDash.url}/#/trace/${launchRun.traceId}`, { waitUntil: "networkidle" });
    await ms.waitForTimeout(400);
    const editor = ms.locator("details.fo-edit").first();
    await editor.locator("summary").click();
    await editor.locator("textarea").fill("✅ 第一点，手改过\n✅ 第二点\n✅ 第三点\n✅ 第四点");
    await editor.getByRole("button", { name: "Save as a new run" }).click();
    await ms.waitForURL((u: URL) => /#\/trace\//.test(u.hash) && !u.hash.includes(launchRun.traceId));
    await ms.waitForTimeout(1500);
    const done = await ms.evaluate(() => ({
      head: document.querySelector(".trace-chips")?.textContent ?? "",
      post: [...document.querySelectorAll(".fo-item")].map((i) => i.textContent ?? "").find((t) => t.includes("Final post")) ?? "",
      cards: [...document.querySelectorAll(".fo-item")].find((i) => i.querySelector(".fo-title")?.textContent === "Cards")?.querySelectorAll("img").length ?? 0,
    }));
    if (!done.head.includes("edited: review") || !done.post.includes("第一点，手改过") || done.cards !== 1) problems.push(`edit: ${JSON.stringify({ head: done.head.slice(0, 120), post: done.post.slice(0, 80), cards: done.cards })}`);
    await ms.screenshot({ path: join(shots, "trace-edited-desktop.png") });
  } else problems.push("edit: the demo workspace has no launch run");
  // Start from your own text (ROADMAP 168): the promote workflow's draft is given in the run form; it does not
  // run, and the final post is the editor's take on that text.
  await ms.goto(`${runDash.url}/#/agents`, { waitUntil: "networkidle" });
  const own = ms.locator("form[aria-label='Run workflow promote'] details.given");
  await own.locator("summary").click();
  await own.locator("select").selectOption("draft");
  await own.locator("textarea").fill("我自己写的草稿：三个要点。");
  await ms.fill("#wf-task-promote", "e2e given-text check");
  await ms.locator("form[aria-label='Run workflow promote'] button[type=submit]").click();
  await ms.waitForURL(/#\/trace\//);
  await ms.waitForTimeout(1500);
  const givenRun = await ms.evaluate(() => ({
    draft: [...document.querySelectorAll(".ev, .wf-node, li")].some((el) => (el.textContent ?? "").includes("given by hand")),
    post: [...document.querySelectorAll(".fo-item")].map((i) => i.textContent ?? "").find((t) => t.includes("Final post")) ?? "",
  }));
  if (!givenRun.draft || !givenRun.post.includes("我自己写的草稿：三个要点。")) problems.push(`given text: ${JSON.stringify({ draft: givenRun.draft, post: givenRun.post.slice(0, 120) })}`);
  await ms.close();
  await runDash.close();
}

// A run started here that finishes while another page is open (ROADMAP 169): a notice with a link to its
// final outputs. A slow scripted provider gives the time to move to another page first.
{
  const slow = new ScriptedProvider(async () => {
    await new Promise((r) => setTimeout(r, 900));
    return "a slow answer";
  });
  const nd = await startDashboard({ root: ws, port: 0, pollMs: 200, runs: { provider: slow } });
  const np = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  np.on("pageerror", (err: Error) => problems.push(`[notice] pageerror: ${err.message}`));
  await np.goto(`${nd.url}/#/agents`, { waitUntil: "networkidle" });
  await np.fill("#wf-task-report", "notice check");
  await np.locator("form[aria-label='Run workflow report'] button[type=submit]").click();
  await np.waitForURL(/#\/trace\//);
  await np.evaluate(() => {
    location.hash = "#/budgets";
  });
  const notice = await np.waitForSelector(".notice", { timeout: 15_000 }).catch(() => null);
  const got = notice ? await notice.evaluate((n) => ({ text: n.textContent ?? "", href: n.querySelector("a")?.getAttribute("href") ?? "" })) : null;
  if (!got || !got.text.includes("report finished") || !got.text.includes("Open →") || !/^#\/trace\/[^?]+\?section=outputs$/.test(got.href)) problems.push(`notice: ${JSON.stringify(got)}`);
  await np.screenshot({ path: join(shots, "notice-desktop.png") });
  await np.close();
  await nd.close();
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
console.log(problems.length ? `PROBLEMS:\n${problems.join("\n")}` : "OK: no console errors, no HTTP errors, no overflow, final outputs (copy, PNG/SVG download, download all, partial, Runs shortcut) work, model settings and step re-runs work, covers & cards page draws and downloads, a finished run is noticed on another page, live refresh works, config problems shown");
