import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent } from "../agents/index.js";
import { CostLedger, saveBudgetPolicy } from "../budget/index.js";
import { EventBus } from "../core/events.js";
import { FileMemoryStore } from "../memory/index.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { ensureWorkspace, workspacePaths } from "../storage/workspace.js";
import { TraceRecorder } from "../tracing/recorder.js";
import { emptyUsage } from "../core/types.js";
import { saveEvalRun, type EvalCaseResult, type EvalRunRecord } from "../evals/index.js";
import type { BudgetsResponse, EvalRunResponse, EvalsResponse, IntegrationsResponse, MemoryResponse, OverviewResponse, RunsResponse, SkillsResponse, StartEvalRunResponse, TraceResponse } from "./api-types.js";
import { startDashboard, type DashboardHandle } from "./server.js";

let dir: string;
let dash: DashboardHandle | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-dash-"));
  const paths = await ensureWorkspace(workspacePaths(dir));
  const bus = new EventBus();
  new TraceRecorder(paths).attach(bus);
  new CostLedger(paths.ledgerFile).attach(bus);
  const runtime = new AgentRuntime({ provider: new ScriptedProvider(["Report ready."]), bus });
  await runtime.run(defineAgent({ name: "writer", instructions: "Write." }), "write the weekly report");
  await new FileMemoryStore(paths.memoryDir).add({ text: "Weekly reports go to the #ops channel", scope: "project", kind: "fact" });
  await saveBudgetPolicy(paths.budgetsFile, { limits: [{ id: "daily", scope: "global", window: "day", maxUsd: 5 }] });
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function get<T>(path: string): Promise<T> {
  if (!dash) throw new Error("no dashboard");
  const res = await fetch(dash.url + path);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

describe("dashboard server", () => {
  it("serves the JSON API for a workspace", async () => {
    dash = await startDashboard({ root: dir, port: 0 });
    const overview = await get<OverviewResponse>("/api/overview");
    expect(overview.totals.calls).toBe(1);
    expect(overview.totals.runs).toBe(1);
    expect(overview.byAgent[0]?.key).toBe("writer");
    expect(overview.recentRuns[0]?.task).toBe("write the weekly report");
    expect(overview.budgets[0]).toMatchObject({ limitId: "daily", metric: "usd", state: "ok" });
    expect(overview.budgets[0]?.pct).toBeLessThan(1);

    const runs = await get<RunsResponse>("/api/runs?limit=5");
    expect(runs).toHaveLength(1);
    const trace = await get<TraceResponse>(`/api/traces/${runs[0]?.traceId}`);
    expect(trace.events.map((e) => e.type)).toEqual(["run.start", "model.request", "model.response", "run.end"]);
    expect(trace.runs[0]?.agent).toBe("writer");

    const skills = await get<SkillsResponse>("/api/skills");
    expect(skills.skills.some((s) => s.name === "code-review")).toBe(true);
    // Usage over the last 30 days of traces (the scripted run loaded no skill).
    expect(skills.usage).toEqual({ days: 30, traces: 1, skills: {} });
    expect(skills.totals.eagerBaseline).toBeGreaterThan(skills.totals.progressiveBaseline);

    const mem = await get<MemoryResponse>("/api/memory?q=weekly%20report%20channel");
    expect(mem.records[0]?.text).toContain("#ops");
    expect(mem.records[0]?.score).toBeGreaterThan(0);
    expect(mem.scopes).toEqual(["project"]);

    const budgets = await get<BudgetsResponse>("/api/budgets");
    expect(budgets.limits[0]?.id).toBe("daily");
  });

  it("rejects bad input and unknown routes", async () => {
    dash = await startDashboard({ root: dir, port: 0 });
    expect((await fetch(`${dash.url}/api/traces/..%2Fetc`)).status).toBe(400);
    expect((await fetch(`${dash.url}/api/nope`)).status).toBe(404);
    expect((await fetch(`${dash.url}/static/../../package.json`)).status).toBe(404);
    expect((await fetch(`${dash.url}/api/runs`, { method: "POST" })).status).toBe(403);
    expect((await fetch(`${dash.url}/api/runs`, { method: "DELETE" })).status).toBe(405);
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const u = new URL(`${dash!.url}/api/memory`);
      request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host: "attacker.example" } }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      }).end();
    });
    expect(status).toBe(421);
  });

  it("pushes refresh events over SSE when run files change, and live bus events", async () => {
    const bus = new EventBus();
    dash = await startDashboard({ root: dir, port: 0, pollMs: 30, bus });
    const controller = new AbortController();
    const res = await fetch(`${dash.url}/api/events`, { signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const waitFor = async (needle: string) => {
      const deadline = Date.now() + 3000;
      while (!buf.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value);
      }
      return buf.includes(needle);
    };
    await waitFor(": connected");
    bus.emit({ type: "log", level: "info", message: "hello-live" });
    expect(await waitFor("hello-live")).toBe(true);
    await writeFile(workspacePaths(dir).runsFile, "{}\n", { flag: "a" });
    expect(await waitFor('"type":"refresh"')).toBe(true);
    controller.abort();
  });
});

describe("control plane", () => {
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  async function waitForRunEnd(traceId: string) {
    for (let i = 0; i < 100; i++) {
      const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
      if (t.events.some((e) => e.type === "run.end")) return t;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("run did not finish");
  }

  it("is disabled by default", async () => {
    dash = await startDashboard({ root: dir, port: 0 });
    expect((await post(`${dash.url}/api/runs`, { task: "x" }, { "x-forge-token": dash.token })).status).toBe(403);
    const agents = (await (await fetch(`${dash.url}/api/agents`)).json()) as { runsEnabled: boolean; agents: { name: string }[] };
    expect(agents.runsEnabled).toBe(false);
    expect(agents.agents.map((a) => a.name)).toContain("assistant");
  });

  it("starts runs and workflows with a valid token and rejects CSRF attempts", async () => {
    const { mkdir: mk, writeFile: wf } = await import("node:fs/promises");
    await mk(join(dir, ".forge", "workflows"), { recursive: true });
    await wf(join(dir, ".forge", "workflows", "two.yaml"), "name: two\nnodes:\n  - id: a\n    agent: assistant\n  - id: b\n    agent: assistant\n    deps: [a]\n");
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: "echo" } });
    const html = await (await fetch(`${dash.url}/`)).text().catch(() => "");
    if (html.includes("<head")) expect(html).toContain(`<meta name="forge-token" content="${dash.token}">`);
    expect((await post(`${dash.url}/api/runs`, { task: "hi" })).status).toBe(403);
    expect((await post(`${dash.url}/api/runs`, { task: "hi" }, { "x-forge-token": "nope" })).status).toBe(403);
    expect((await post(`${dash.url}/api/runs`, { task: "hi" }, { "x-forge-token": dash.token, origin: "http://evil.example" })).status).toBe(403);
    expect((await post(`${dash.url}/api/runs`, { task: "" }, { "x-forge-token": dash.token })).status).toBe(400);
    expect((await post(`${dash.url}/api/runs`, { task: "x", agent: "ghost" }, { "x-forge-token": dash.token })).status).toBe(400);

    const ok = await post(`${dash.url}/api/runs`, { task: "hello dashboard", context: "light" }, { "x-forge-token": dash.token });
    expect(ok.status).toBe(202);
    const { traceId } = (await ok.json()) as { traceId: string };
    const trace = await waitForRunEnd(traceId);
    expect(trace.events.find((e) => e.type === "model.response")).toBeDefined();

    const wfRes = await post(`${dash.url}/api/workflows/two/runs`, { task: "flow" }, { "x-forge-token": dash.token });
    expect(wfRes.status).toBe(202);
    const wfTrace = await waitForRunEnd(((await wfRes.json()) as { traceId: string }).traceId);
    expect(wfTrace.events.some((e) => e.type === "workflow.node")).toBe(true);
    expect((await post(`${dash.url}/api/workflows/nope/runs`, { task: "x" }, { "x-forge-token": dash.token })).status).toBe(404);
    const wfs = (await (await fetch(`${dash.url}/api/workflows`)).json()) as { workflows: { name: string }[]; runsEnabled: boolean };
    expect(wfs.workflows.map((w) => w.name)).toEqual(["two"]);
    expect(wfs.runsEnabled).toBe(true);
  });

  it("refuses malformed requests with 400s, and guards workflow starts like run starts", async () => {
    const { mkdir: mk, writeFile: wf } = await import("node:fs/promises");
    await mk(join(dir, ".forge", "workflows"), { recursive: true });
    await wf(join(dir, ".forge", "workflows", "one.yaml"), "name: one\nnodes:\n  - id: a\n    agent: assistant\n");
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: "echo" } });
    const runCount = async () => ((await (await fetch(`${dash!.url}/api/runs?limit=abc`)).json()) as unknown[]).length;
    const before = await runCount();
    const token = { "x-forge-token": dash.token };
    const raw = (path: string, body: string) => fetch(`${dash!.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...token }, body });
    const error = async (r: Response) => ({ status: r.status, error: ((await r.json()) as { error: string }).error });
    expect(await error(await raw("/api/runs", "{not json"))).toEqual({ status: 400, error: "body must be JSON" });
    expect(await error(await raw("/api/runs", "[1, 2]"))).toEqual({ status: 400, error: "body must be a JSON object" });
    expect(await error(await raw("/api/runs", "null"))).toEqual({ status: 400, error: "body must be a JSON object" });
    expect((await error(await post(`${dash.url}/api/runs`, { task: "x", context: "maximum" }, token))).error).toMatch(/invalid context/);
    expect((await post(`${dash.url}/api/runs`, { task: "x".repeat(20_001) }, token)).status).toBe(400);
    const big = await raw("/api/runs", JSON.stringify({ task: "x", pad: "y".repeat(70 * 1024) })).catch(() => undefined);
    if (big) expect(big.status).toBe(400); // or the connection is cut while the body is still arriving
    // Workflow starts: same token/origin checks, and a task is required.
    expect((await post(`${dash.url}/api/workflows/one/runs`, { task: "x" })).status).toBe(403);
    expect((await post(`${dash.url}/api/workflows/one/runs`, { task: "x" }, { ...token, origin: "http://evil.example" })).status).toBe(403);
    expect((await error(await post(`${dash.url}/api/workflows/one/runs`, { task: "  " }, token))).error).toMatch(/task must be a non-empty string/);
    expect((await post(`${dash.url}/api/nothing-here`, {}, token)).status).toBe(404);
    // Nothing was started by any of these (and a bad ?limit falls back to the default).
    await new Promise((r) => setTimeout(r, 100));
    expect(await runCount()).toBe(before);
  });

  it("lists defined agents (and the built-in assistant) with the files that did not load", async () => {
    const { mkdir: mk, writeFile: wf } = await import("node:fs/promises");
    await mk(join(dir, ".forge", "agents"), { recursive: true });
    await wf(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews diffs\nmodel: claude-haiku-4-5\ntools: [read_file]\n---\nReview.\n");
    await wf(join(dir, ".forge", "agents", "broken.md"), "---\nname: Bad Name!\n---\nx\n");
    dash = await startDashboard({ root: dir, port: 0 });
    const r = (await (await fetch(`${dash.url}/api/agents`)).json()) as { agents: { name: string; model?: string; tools: string[] }[]; errors: { file: string }[] };
    expect(r.agents.map((a) => a.name)).toEqual(["assistant", "reviewer"]);
    expect(r.agents[1]).toMatchObject({ model: "claude-haiku-4-5", tools: ["read_file"] });
    expect(r.errors.map((e) => e.file)).toEqual([expect.stringContaining("broken.md")]);
    expect((await fetch(`${dash.url}/static/constructor`)).status).toBe(404);
  });
});

describe("recent runs on the overview", () => {
  it("leave eval-judge runs out (the Runs page still lists them, the totals still count them)", async () => {
    const { JUDGE_AGENT } = await import("../evals/index.js");
    const paths = workspacePaths(dir);
    const bus = new EventBus();
    new TraceRecorder(paths).attach(bus);
    new CostLedger(paths.ledgerFile).attach(bus);
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["PASS"]), bus });
    await runtime.run(defineAgent({ name: JUDGE_AGENT, instructions: "Judge." }), "Rubric: gives the date. <answer>…</answer>");
    dash = await startDashboard({ root: dir, port: 0 });
    const overview = (await (await fetch(`${dash.url}/api/overview`)).json()) as { recentRuns: { agent: string }[]; totals: { calls: number } };
    expect(overview.recentRuns.map((r) => r.agent)).toEqual(["writer"]);
    expect(overview.totals.calls).toBe(2);
    const runs = (await (await fetch(`${dash.url}/api/runs`)).json()) as { agent: string }[];
    expect(runs.map((r) => r.agent).sort()).toEqual([JUDGE_AGENT, "writer"]);
  });
});

describe("prices added while the dashboard runs", () => {
  it("apply to its next run (and the problem it listed goes away)", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "assistant.md"), "---\nname: assistant\nmodel: llama-local-p1\n---\nAnswer.\n");
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider: new ScriptedProvider(["hello", "again"]) } } as never);
    const ledgerFile = join(dir, ".forge", "ledger.jsonl");
    const lines = async () => (await readFile(ledgerFile, "utf8").catch(() => "")).split("\n").filter(Boolean);
    const run = async (task: string) => {
      const before = (await lines()).length;
      const r = await fetch(`${dash!.url}/api/runs`, { method: "POST", headers: { "content-type": "application/json", "x-forge-token": dash!.token }, body: JSON.stringify({ task }) });
      expect(r.status).toBe(202);
      for (let i = 0; i < 100; i++) {
        const now = await lines();
        if (now.length > before) return JSON.parse(now.at(-1) as string) as { model: string; costUsd: number; unpriced?: boolean };
        await new Promise((res) => setTimeout(res, 30));
      }
      throw new Error("run did not finish");
    };
    expect(await run("first")).toMatchObject({ model: "llama-local-p1", costUsd: 0, unpriced: true });
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "llama-local-p1", inputPerMTok: 1000, outputPerMTok: 1000 }] }));
    const second = await run("second");
    expect(second.unpriced).toBeUndefined();
    expect(second.costUsd).toBeGreaterThan(0);
    const overview = (await (await fetch(`${dash.url}/api/overview`)).json()) as { problems: { message: string }[] };
    expect(overview.problems.filter((p) => p.message.includes("llama-local-p1"))).toEqual([]);
  });
});

describe("configuration problems", () => {
  it("lists config files that did not load, and a broken budgets.json no longer takes the pages down", async () => {
    const paths = workspacePaths(dir);
    await writeFile(paths.budgetsFile, '{"limits": [{"scope": "global", "maxUsd": "five"}]}');
    await writeFile(join(paths.forgeDir, "pricing.json"), '{"models": [{"id": "x", "inputPerMtok": 1, "outputPerMTok": 1}]}');
    await mkdir(join(paths.forgeDir, "agents"), { recursive: true });
    await writeFile(join(paths.forgeDir, "agents", "bad.md"), "no frontmatter here\n");
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "typo.yaml"), "name: typo\ncases:\n  - id: a\n    task: t\n    expect: [{ contians: x }]\n");
    await mkdir(join(paths.forgeDir, "skills", "broken"), { recursive: true });
    await writeFile(join(paths.forgeDir, "skills", "broken", "SKILL.md"), "no front matter\n");
    await writeFile(join(paths.forgeDir, "mcp.json"), JSON.stringify({ mcpServers: { x: { command: "" } } }));
    dash = await startDashboard({ root: dir, port: 0 });
    const overview = await get<OverviewResponse>("/api/overview");
    expect(overview.problems.map((p) => [p.area, p.file])).toEqual([
      ["agents", ".forge/agents/bad.md"],
      ["evals", ".forge/evals/typo.yaml"],
      ["pricing", ".forge/pricing.json"],
      ["budgets", ".forge/budgets.json"],
      ["skills", ".forge/skills/broken"],
      ["mcp", ".forge/mcp.json"],
    ]);
    expect(overview.problems.find((p) => p.area === "pricing")?.message).toBe("models[0] (x): unknown field(s) inputPerMtok");
    // The folder is shown next to the message: not repeated in it.
    expect(overview.problems.find((p) => p.area === "skills")?.message).toMatch(/^SKILL\.md: missing YAML frontmatter/);
    // No absolute paths in any message (an agent file's name used to come back inside its own message).
    for (const p of overview.problems) expect(p.message, p.area).not.toContain(dir);
    expect(overview.problems.find((p) => p.area === "agents")?.message).toBe("agent definition must start with YAML frontmatter between --- lines");
    const skills = await get<{ errors: { path: string; message: string }[] }>("/api/skills");
    expect(skills.errors).toEqual([{ path: ".forge/skills/broken", message: expect.stringMatching(/^SKILL\.md: missing YAML frontmatter/) }]);
    expect(overview.budgets).toEqual([]);
    expect(overview.totals.runs).toBe(1); // the rest of the page still works
    const budgets = await get<BudgetsResponse>("/api/budgets");
    expect(budgets).toMatchObject({ limits: [], status: [], error: expect.stringContaining("maxUsd must be a positive number") });
  });
});

describe("eval runs from the dashboard", () => {
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("starts a suite in the background, reports it as running, and saves it with a scratch memory", async () => {
    const paths = workspacePaths(dir);
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "faq.yaml"), "name: faq\ncases:\n  - {id: a, task: first, expect: [{contains: answer}]}\n  - {id: b, task: second}\n");
    const memoryBefore = await readFile(join(paths.memoryDir, "memories.jsonl"), "utf8");
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["the answer"], { latencyMs: 150 }) } });
    const url = (dash as DashboardHandle).url;
    const token = (dash as DashboardHandle).token;
    expect((await post(`${url}/api/evals/faq/runs`, {})).status).toBe(403);
    expect((await post(`${url}/api/evals/nope/runs`, {}, { "x-forge-token": token })).status).toBe(404);
    expect((await post(`${url}/api/evals/faq/runs`, { maxCostUsd: -1 }, { "x-forge-token": token })).status).toBe(400);
    const ok = await post(`${url}/api/evals/faq/runs`, {}, { "x-forge-token": token });
    expect(ok.status).toBe(202);
    const started = (await ok.json()) as StartEvalRunResponse;
    expect(started).toMatchObject({ status: "started", suite: "faq", cases: 2 });
    const during = await get<EvalsResponse>("/api/evals");
    expect(during.runsEnabled).toBe(true);
    expect(during.running).toEqual([expect.objectContaining({ suite: "faq", id: started.evalRunId, total: 2 })]);
    let saved: EvalRunResponse | undefined;
    for (let i = 0; i < 100 && !saved; i++) {
      const res = await fetch(`${url}/api/evals/faq/${started.evalRunId}`);
      if (res.status === 200) saved = (await res.json()) as EvalRunResponse;
      else await new Promise((r) => setTimeout(r, 50));
    }
    expect(saved?.run).toMatchObject({ id: started.evalRunId, suite: "faq", settings: { startedFrom: "dashboard" }, totals: { attempts: 2, passed: 2 } });
    expect((await get<EvalsResponse>("/api/evals")).running).toEqual([]);
    expect(await readFile(join(paths.memoryDir, "memories.jsonl"), "utf8")).toBe(memoryBefore);
  });

  it("a run that fails before it starts is not left 'running': the failure is shown until the suite runs again", async () => {
    const paths = workspacePaths(dir);
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "faq.yaml"), "name: faq\ncases:\n  - {id: a, task: first}\n");
    // A dangling symlink in .forge/memory: the scratch copy cannot be made.
    await symlink(join(dir, "moved-away.jsonl"), join(paths.memoryDir, "old.jsonl"));
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["the answer"]) } });
    const { url, token } = dash as DashboardHandle;
    expect((await post(`${url}/api/evals/faq/runs`, {}, { "x-forge-token": token })).status).toBe(202);
    let evals: EvalsResponse | undefined;
    for (let i = 0; i < 100; i++) {
      evals = await get<EvalsResponse>("/api/evals");
      if (evals.failed?.length) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(evals?.running).toEqual([]);
    expect(evals?.failed).toEqual([expect.objectContaining({ suite: "faq", error: expect.stringContaining("old.jsonl") })]);
    // The next run of the suite clears it (and, the link fixed, succeeds).
    await rm(join(paths.memoryDir, "old.jsonl"));
    expect((await post(`${url}/api/evals/faq/runs`, {}, { "x-forge-token": token })).status).toBe(202);
    expect((await get<EvalsResponse>("/api/evals")).failed).toEqual([]);
  });

  it("applies budgets.json as it is when a run starts: one guard for agent runs and eval runs, edits without a restart", async () => {
    const paths = workspacePaths(dir);
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "s.yaml"), "name: s\ncases:\n  - {id: a, task: say hello}\n");
    await saveBudgetPolicy(paths.budgetsFile, { limits: [{ id: "daily", scope: "global", window: "day", maxTokens: 1_000_000_000 }] });
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["fine"]) } });
    const { url, token } = dash as DashboardHandle;
    // An agent run first: the dashboard's own workspace handle opens with the generous budget.
    expect((await post(`${url}/api/runs`, { task: "warm up" }, { "x-forge-token": token })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    // The budget is tightened; the next eval run must obey it.
    await saveBudgetPolicy(paths.budgetsFile, { limits: [{ id: "daily", scope: "global", window: "day", maxTokens: 10 }] });
    const started = (await (await post(`${url}/api/evals/s/runs`, {}, { "x-forge-token": token })).json()) as StartEvalRunResponse;
    let saved: EvalRunResponse | undefined;
    for (let i = 0; i < 100 && !saved; i++) {
      const res = await fetch(`${url}/api/evals/s/${started.evalRunId}`);
      if (res.status === 200) saved = (await res.json()) as EvalRunResponse;
      else await new Promise((r) => setTimeout(r, 30));
    }
    expect(saved?.run.cases[0]?.status).toBe("budget_exceeded");
  });

  it("records the access mode a dashboard eval run had", async () => {
    const paths = workspacePaths(dir);
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "s.yaml"), "name: s\ncases:\n  - {id: a, task: say hello}\n");
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["fine"]), cliAccess: "workspace-write" } });
    const { url, token } = dash as DashboardHandle;
    const started = (await (await post(`${url}/api/evals/s/runs`, {}, { "x-forge-token": token })).json()) as StartEvalRunResponse;
    let saved: EvalRunResponse | undefined;
    for (let i = 0; i < 100 && !saved; i++) {
      const res = await fetch(`${url}/api/evals/s/${started.evalRunId}`);
      if (res.status === 200) saved = (await res.json()) as EvalRunResponse;
      else await new Promise((r) => setTimeout(r, 30));
    }
    expect(saved?.run.settings).toMatchObject({ access: "workspace-write", startedFrom: "dashboard", model: expect.any(String) });
  });

  it("refuses eval runs when the control plane is off", async () => {
    dash = await startDashboard({ root: dir, port: 0 });
    expect((await post(`${(dash as DashboardHandle).url}/api/evals/faq/runs`, {}, { "x-forge-token": (dash as DashboardHandle).token })).status).toBe(403);
    expect((await get<EvalsResponse>("/api/evals")).runsEnabled).toBe(false);
  });
});

describe("memory view freshness", () => {
  it("shows memories written after the server started", async () => {
    dash = await startDashboard({ root: dir, port: 0 });
    await get<MemoryResponse>("/api/memory");
    await new FileMemoryStore(workspacePaths(dir).memoryDir).add({ text: "added later by the CLI", scope: "global" });
    const mem = await get<MemoryResponse>("/api/memory");
    expect(mem.records.map((r) => r.text)).toContain("added later by the CLI");
  });
});

describe("review fixes (control plane races)", () => {
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("enforces maxConcurrent for simultaneous requests", async () => {
    dash = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["done"], { latencyMs: 300 }), maxConcurrent: 2 } });
    const statuses = await Promise.all(Array.from({ length: 10 }, (_, i) => post(`${dash!.url}/api/runs`, { task: `t${i}` }, { "x-forge-token": dash!.token }).then((r) => r.status)));
    expect(statuses.filter((s) => s === 202)).toHaveLength(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(8);
  });

  it("refuses new runs while closing and records in-flight runs before closing Forge", async () => {
    const { listRuns } = await import("../tracing/recorder.js");
    const d = await startDashboard({ root: dir, port: 0, runs: { provider: new ScriptedProvider(["done"], { latencyMs: 200 }) } });
    const first = await post(`${d.url}/api/runs`, { task: "slow" }, { "x-forge-token": d.token });
    const { traceId } = (await first.json()) as { traceId: string };
    const closed = d.close();
    expect((await post(`${d.url}/api/runs`, { task: "late" }, { "x-forge-token": d.token })).status).toBe(503);
    await closed;
    const runs = await listRuns(workspacePaths(dir));
    expect(runs.some((r) => r.traceId === traceId)).toBe(true);
  });

  it("retries a failed workspace open and still closes cleanly", async () => {
    await writeFile(join(dir, ".forge", "mcp.json"), "{ not json");
    const broken = await startDashboard({ root: dir, port: 0, runs: { provider: "echo" } });
    expect((await post(`${broken.url}/api/runs`, { task: "x" }, { "x-forge-token": broken.token })).status).toBeGreaterThanOrEqual(400);
    await expect(broken.close()).resolves.toBeUndefined();
    await expect(fetch(`${broken.url}/api/overview`)).rejects.toThrow();

    dash = await startDashboard({ root: dir, port: 0, runs: { provider: "echo" } });
    expect((await post(`${dash.url}/api/runs`, { task: "x" }, { "x-forge-token": dash.token })).status).toBeGreaterThanOrEqual(400);
    await writeFile(join(dir, ".forge", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    expect((await post(`${dash.url}/api/runs`, { task: "x" }, { "x-forge-token": dash.token })).status).toBe(202);
  });
});

describe("MCP trust status", () => {
  it("reports whether the workspace's MCP config is trusted", async () => {
    const { vi } = await import("vitest");
    const { fileMcpTrustStore, mcpConfigDigest } = await import("../mcp/index.js");
    const text = JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"] } } });
    await writeFile(join(dir, ".mcp.json"), text);
    vi.stubEnv("FORGE_HOME", join(dir, "forge-home"));
    try {
      dash = await startDashboard({ root: dir, port: 0 });
      const before = (await (await fetch(`${dash.url}/api/agents`)).json()) as { mcp?: { file: string; servers: string[]; trusted: boolean } };
      expect(before.mcp).toEqual({ file: ".mcp.json", servers: ["gh"], trusted: false });
      await fileMcpTrustStore().trust(join(dir, ".mcp.json"), mcpConfigDigest(text));
      const after = (await (await fetch(`${dash.url}/api/agents`)).json()) as { mcp?: { trusted: boolean } };
      expect(after.mcp?.trusted).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("cost by backend", () => {
  it("groups spend by where it ran: model API or vendor agent CLI", async () => {
    const { backendLabel } = await import("./server.js");
    expect(backendLabel("claude-opus-5-5")).toBe("Anthropic API");
    expect(backendLabel("claude-code:claude-haiku-5-5")).toBe("Claude Code");
    expect(backendLabel("codex:default")).toBe("Codex CLI");
    expect(backendLabel("gemini:gemini-3.1-pro-preview")).toBe("Gemini CLI");
    expect(backendLabel("gpt-5.4")).toBe("OpenAI API");
    expect(backendLabel("my-local-model")).toBe("other");

    const ledger = new CostLedger(workspacePaths(dir).ledgerFile);
    const entry = (model: string, costUsd: number) => ({ ts: new Date().toISOString(), agent: "x", model, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd, latencyMs: 5, turn: 1, stopReason: "end_turn" as const });
    ledger.record(entry("codex:gpt-5.3-codex", 0.5));
    ledger.record(entry("claude-code:claude-haiku-5-5", 0.25));
    await new Promise((r) => setTimeout(r, 50)); // record() appends asynchronously
    dash = await startDashboard({ root: dir, port: 0 });
    const o = await get<OverviewResponse>("/api/overview");
    const keys = Object.fromEntries(o.byBackend.map((r) => [r.key, r.costUsd]));
    expect(keys["Codex CLI"]).toBe(0.5);
    expect(keys["Claude Code"]).toBe(0.25);
    // The scripted run recorded in beforeEach ran nowhere: its cost is simulated, not Anthropic API spend.
    expect(keys["offline (simulated)"]).toBeGreaterThan(0);
    expect(keys["Anthropic API"]).toBeUndefined();
  });

  it("lists eval suites and saved runs, and serves one run compared with the run before it", async () => {
    const paths = workspacePaths(dir);
    await mkdir(join(paths.forgeDir, "evals"), { recursive: true });
    await writeFile(join(paths.forgeDir, "evals", "faq.yaml"), "name: faq\ndescription: FAQ answers\ncases:\n  - {id: refund, task: refund window?}\n  - {id: hours, task: opening hours?}\n");
    await writeFile(join(paths.forgeDir, "evals", "broken.yaml"), "name: broken\n");
    const result = (id: string, pass: boolean, costUsd: number): EvalCaseResult => ({ id, attempt: 1, agent: "assistant", status: "ok", pass, checks: [{ kind: "contains", pass, detail: pass ? 'contains "x": found' : 'contains "x": missing "x"' }], output: "answer", costUsd, usage: { ...emptyUsage(), inputTokens: 100 }, turns: 1, modelCalls: 1, durationMs: 20, tools: { read_file: 1 }, traceId: `trace_${id}` });
    const run = (id: string, startedAt: string, cases: EvalCaseResult[], label?: string): EvalRunRecord => ({
      version: 1,
      id,
      suite: "faq",
      ...(label ? { label } : {}),
      startedAt,
      finishedAt: startedAt,
      settings: { agent: "assistant", repeat: 1 },
      cases,
      totals: { attempts: cases.length, passed: cases.filter((c) => c.pass).length, failed: cases.filter((c) => !c.pass).length, skipped: 0, passRate: cases.filter((c) => c.pass).length / cases.length, costUsd: 0.03, judgeCostUsd: 0.01, usage: emptyUsage(), tokens: 200, durationMs: 40 },
    });
    await saveEvalRun(paths.forgeDir, run("eval_0001", "2026-12-01T00:00:00.000Z", [result("refund", false, 0.02), result("hours", true, 0.01)], "before"));
    await saveEvalRun(paths.forgeDir, { ...run("eval_0002", "2026-12-02T00:00:00.000Z", [result("refund", true, 0.01), result("hours", true, 0.01)]), settings: { agent: "assistant", repeat: 1, context: "aggressive" } });
    dash = await startDashboard({ root: dir, port: 0 });

    const evals = await get<EvalsResponse>("/api/evals");
    expect(evals.suites).toEqual([{ name: "faq", description: "FAQ answers", cases: 2, lastRun: expect.objectContaining({ id: "eval_0002" }), runCount: 2 }]);
    expect(evals.runs.map((r) => r.id)).toEqual(["eval_0002", "eval_0001"]);
    expect(evals.totalRuns).toBe(2);
    // Filtering happens on the server, so a suite's older runs are reachable however many runs exist.
    expect((await get<EvalsResponse>("/api/evals?suite=faq")).runs.map((r) => r.id)).toEqual(["eval_0002", "eval_0001"]);
    expect(await get<EvalsResponse>("/api/evals?suite=other")).toMatchObject({ runs: [], totalRuns: 0 });
    expect((await fetch((dash as DashboardHandle).url + "/api/evals?suite=..%2Fx")).status).toBe(400);
    expect(evals.errors).toEqual([{ file: join(".forge", "evals", "broken.yaml"), message: expect.stringMatching(/"cases" must be a non-empty list/) }]);

    const latest = await get<EvalRunResponse>("/api/evals/faq/eval_0002");
    expect(latest.run.cases.map((c) => [c.id, c.pass])).toEqual([["refund", true], ["hours", true]]);
    expect(latest.comparison).toMatchObject({ base: { id: "eval_0001", label: "before" }, head: { id: "eval_0002" }, improved: 1, regressed: 0 });
    expect(latest.comparison?.cases.map((c) => c.change)).toEqual(["improved", "pass"]);
    // As in the CLI: the page says the compared run was configured differently.
    expect(latest.settingsDiff).toEqual(["context balanced → aggressive"]);
    // The first run has nothing before it.
    expect((await get<EvalRunResponse>("/api/evals/faq/eval_0001")).comparison).toBeUndefined();

    for (const [path, status] of [["/api/evals/faq/eval_9999", 404], ["/api/evals/faq/..%2Fx", 404], ["/api/evals/..%2F..%2Fx/eval_0001", 404], ["/api/evals/faq", 404], ["/api/evals/faq/eval_0001/x", 404], ["/api/evals/faq/%E0%A4%A", 400]] as const) {
      const res = await fetch((dash as DashboardHandle).url + path);
      expect(res.status, path).toBe(status);
    }
  });

  it("reports integrations: MCP servers as templates, plugins and their drift, project instructions", async () => {
    await writeFile(join(dir, ".forge", "mcp.json"), JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } }, docs: { type: "http", url: "https://mcp.example.com/mcp" } } }));
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "dev.md"), "---\nname: dev\nprojectInstructions: true\n---\nDev.\n");
    await writeFile(join(dir, "CLAUDE.md"), "Use pnpm.\n");
    const src = join(dir, "..", `${dir.split(/[\\/]/).at(-1)}-plugin`);
    await mkdir(join(src, "skills", "minutes"), { recursive: true });
    await writeFile(join(src, "skills", "minutes", "SKILL.md"), "---\nname: minutes\ndescription: Minutes from a transcript\n---\nDecisions first.\n");
    const { installPlugin } = await import("../plugins/install.js");
    try {
      await installPlugin(src, workspacePaths(dir));
    } finally {
      await rm(src, { recursive: true, force: true });
    }
    await writeFile(join(dir, ".forge", "skills", "minutes", "SKILL.md"), "---\nname: minutes\ndescription: edited\n---\nMine.\n");
    dash = await startDashboard({ root: dir, port: 0 });
    const d = await get<IntegrationsResponse>("/api/integrations");
    expect(d.mcp?.servers).toEqual([
      { name: "gh", transport: "stdio", command: "npx", args: ["-y", "gh-mcp"] },
      { name: "docs", transport: "http", url: "https://mcp.example.com/mcp" },
    ]);
    expect(d.mcp?.trusted).toBe(false);
    expect(JSON.stringify(d)).not.toContain("GITHUB_TOKEN"); // env is not reported at all
    expect(d.plugins.map((p) => [p.name, p.skills, p.changed, p.missing])).toEqual([[src.split(/[\\/]/).at(-1), 1, 1, 0]]);
    expect(d.projectInstructions).toEqual([{ agent: "dev", file: "CLAUDE.md" }]);
  });
});

