import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import { workspacePaths } from "../storage/workspace.js";
import type { RunRow } from "./api-types.js";
import { createDashboardApi, startDashboard, type DashboardHandle } from "./server.js";

// Issue #7: the Runs list links to a workflow run's Final outputs. GET /api/runs marks every run of a
// workflow trace that declares outputs (from its workflow.start), and nothing else.

const PROMOTE = `name: promote
nodes:
  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }
  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }
outputs:
  - { node: review, label: Final post }
  - { node: draft, label: Draft }
`;
const PLAIN = `name: plain
nodes:
  - { id: only, agent: assistant, prompt: "Answer: {{task}}" }
`;

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-runs-outputs-")));
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), PROMOTE);
  await writeFile(join(dir, ".forge", "workflows", "plain.yaml"), PLAIN);
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});
const io = (): Io => ({ out: () => {}, err: () => {}, cwd: dir, env: {}, color: false });
const forge = async (...args: string[]) => expect(await main([...args, "--provider", "echo"], io())).toBe(0);

/** A run row as runs.jsonl keeps it, for traces written by hand. */
function runRow(traceId: string, runId: string): string {
  const at = new Date().toISOString();
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  return `${JSON.stringify({ runId, traceId, agent: "assistant", task: "t", model: "echo", status: "ok", usage, costUsd: 0, turns: 1, durationMs: 1, startedAt: at, endedAt: at })}\n`;
}

describe("GET /api/runs: final outputs of workflow runs", () => {
  it("marks every run of a workflow that declares outputs, and only those", async () => {
    await forge("workflow", "run", "promote", "Spring launch");
    await forge("workflow", "run", "plain", "Something else");
    await forge("run", "Just an agent run", "--json");
    const rows = await createDashboardApi(workspacePaths(dir)).runs(200);
    expect(rows).toHaveLength(4);
    const promote = rows.filter((r) => r.task.startsWith("Write a post") || r.task.startsWith("Edit:"));
    expect(promote).toHaveLength(2);
    expect(new Set(promote.map((r) => r.traceId)).size).toBe(1);
    for (const r of promote) expect(r.finalOutputs).toEqual({ workflow: "promote", task: "Spring launch", count: 2, status: "ok" });
    // A workflow without declared outputs (as every trace recorded before they existed) and an agent run: unchanged.
    const others = rows.filter((r) => !promote.includes(r));
    expect(others.map((r) => r.task).sort()).toEqual(["Answer: Something else", "Just an agent run"]);
    for (const r of others) expect(r).not.toHaveProperty("finalOutputs");
  });

  it("the Overview's recent runs carry it too, so a workflow run shows as one entry", async () => {
    await forge("workflow", "run", "promote", "Spring launch");
    await forge("run", "Just an agent run", "--json");
    const overview = await createDashboardApi(workspacePaths(dir)).overview();
    expect(overview.recentRuns.map((r) => [r.agent, r.finalOutputs?.workflow ?? null])).toEqual([
      ["assistant", null],
      ["assistant", "promote"],
      ["assistant", "promote"],
    ]);
  });

  it("gives an Overview workflow entry its whole trace's totals: steps past the newest 40 runs and delegated runs (R18)", async () => {
    const paths = workspacePaths(dir);
    await mkdir(paths.tracesDir, { recursive: true });
    const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let t = Date.parse("2026-12-01T10:00:00Z");
    const iso = () => new Date((t += 1000)).toISOString();
    const lines: string[] = [];
    for (let w = 1; w <= 7; w++) {
      const traceId = `trace_w${w}`;
      const start = { type: "workflow.start", ts: iso(), traceId, workflow: "launch", task: `Launch ${w}`, nodes: [], outputs: [{ node: "s6" }] };
      await writeFile(join(paths.tracesDir, `${traceId}.jsonl`), `${JSON.stringify(start)}\n${JSON.stringify({ type: "workflow.end", ts: iso(), traceId, workflow: "launch", status: "ok", durationMs: 1 })}\n`);
      for (let s = 1; s <= 6; s++) {
        if (w === 7 && s === 1) lines.push(JSON.stringify({ runId: "child_7", traceId, parentRunId: "run_7_1", agent: "researcher", task: "dig", model: "m", status: "ok", usage, costUsd: 0.05, turns: 1, durationMs: 5, startedAt: iso(), endedAt: iso() }));
        lines.push(JSON.stringify({ runId: `run_${w}_${s}`, traceId, agent: `step${s}`, task: `step ${s}`, model: "m", status: "ok", usage, costUsd: 0.01, turns: 1, durationMs: 5, startedAt: iso(), endedAt: iso() }));
      }
    }
    await writeFile(paths.runsFile, `${lines.join("\n")}\n`);
    const overview = await createDashboardApi(paths).overview();
    expect(overview.recentRuns).toHaveLength(40);
    const totals = new Map(overview.recentRuns.map((r) => [r.traceId, r.finalOutputs?.totals]));
    expect(totals.get("trace_w7")).toMatchObject({ steps: 6, turns: 7 });
    expect(totals.get("trace_w7")?.costUsd).toBeCloseTo(0.11);
    // Its oldest two steps are past the 40 runs sent: the totals still count them.
    expect(overview.recentRuns.filter((r) => r.traceId === "trace_w1")).toHaveLength(4);
    expect(totals.get("trace_w1")).toMatchObject({ steps: 6, usage: { inputTokens: 600, outputTokens: 60 } });
  });

  it("says how the workflow run ended: a render step can fail while every agent run is ok", async () => {
    await forge("workflow", "run", "promote", "Spring launch");
    const io: Io = { out: () => {}, err: () => {}, cwd: dir, env: {}, color: false };
    expect(await main(["init", "--template", "promo", "--force"], io)).toBe(0);
    expect(await main(["workflow", "run", "promote", "Autumn", "--provider", "echo"], io)).toBe(1); // its cover step fails offline
    const rows = await createDashboardApi(workspacePaths(dir)).runs(200);
    const byTask = (t: string) => rows.filter((r) => r.finalOutputs?.task === t);
    expect(byTask("Autumn").length).toBeGreaterThan(0);
    expect(byTask("Autumn").every((r) => r.status === "ok" && r.finalOutputs?.status === "error")).toBe(true);
    expect(byTask("Spring launch").every((r) => r.finalOutputs?.status === "ok")).toBe(true);
  });

  it("comes over HTTP the same way, read-only included", async () => {
    await forge("workflow", "run", "promote", "Spring launch");
    dash = await startDashboard({ root: dir, port: 0 });
    const res = await fetch(`${dash.url}/api/runs?limit=200`);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as RunRow[];
    expect(rows.map((r) => r.finalOutputs?.workflow)).toEqual(["promote", "promote"]);
  });

  it("waits for a first line still being written, and skips pruned or unreadable traces", async () => {
    const paths = workspacePaths(dir);
    await mkdir(paths.tracesDir, { recursive: true });
    const start = { type: "workflow.start", workflow: "w", task: "x".repeat(600), nodes: ["a"], outputs: [{ node: "a", type: "text", fallback: [] }] };
    await writeFile(join(paths.tracesDir, "trace_writing.jsonl"), JSON.stringify(start));
    await writeFile(join(paths.tracesDir, "trace_garbage.jsonl"), "not json\n");
    await writeFile(join(paths.tracesDir, "trace_agent.jsonl"), `${JSON.stringify({ type: "run.start", task: "t" })}\n`);
    await writeFile(paths.runsFile, ["trace_writing", "trace_garbage", "trace_agent", "trace_pruned", "../escape"].map((t, i) => runRow(t, `run_${i}`)).join(""));
    const api = createDashboardApi(paths);
    const marked = async () => (await api.runs(200)).filter((r) => r.finalOutputs).map((r) => r.traceId);
    expect(await marked()).toEqual([]);
    // Once the line is complete it is read (not remembered as "no outputs").
    await appendFile(join(paths.tracesDir, "trace_writing.jsonl"), "\n");
    const rows = await api.runs(200);
    const fo = rows.find((r) => r.traceId === "trace_writing")?.finalOutputs;
    expect(fo).toMatchObject({ workflow: "w", count: 1 });
    expect(fo?.task).toBe(`${"x".repeat(500)}…`);
    expect(await marked()).toEqual(["trace_writing"]);
  });
});
