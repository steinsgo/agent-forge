import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import type { BudgetsResponse, MemoryResponse, OverviewResponse, RunsResponse, SkillsResponse, TraceResponse } from "./api-types.js";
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
    expect((await fetch(`${dash.url}/api/runs`, { method: "POST" })).status).toBe(405);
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
