import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import { emptyUsage } from "../core/types.js";
import { appendJsonl, ensureWorkspace, findWorkspaceRoot, readJsonl, workspacePaths } from "../storage/index.js";
import { TraceRecorder, listRuns, listTraces, readTrace, traceFile } from "./index.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-trace-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("jsonl", () => {
  it("appends and skips torn lines", async () => {
    const f = join(dir, "a", "x.jsonl");
    await appendJsonl(f, { a: 1 });
    await appendJsonl(f, [{ a: 2 }, { a: 3 }]);
    await appendFile(f, '{"a": 4', "utf8");
    expect(await readJsonl(f)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    expect(await readJsonl(join(dir, "missing.jsonl"))).toEqual([]);
  });
});

describe("workspace", () => {
  it("finds the nearest .forge root", async () => {
    const paths = await ensureWorkspace(workspacePaths(dir));
    const nested = join(dir, "a", "b");
    await import("node:fs/promises").then((fs) => fs.mkdir(nested, { recursive: true }));
    expect(findWorkspaceRoot(nested)).toBe(paths.root);
    const lonely = await mkdtemp(join(tmpdir(), "forge-none-"));
    expect(findWorkspaceRoot(lonely)).toBe(lonely);
    await rm(lonely, { recursive: true, force: true });
  });
});

describe("TraceRecorder", () => {
  it("writes events per trace and run summaries", async () => {
    const paths = await ensureWorkspace(workspacePaths(dir));
    const bus = new EventBus();
    const rec = new TraceRecorder(paths).attach(bus);
    const em = bus.withContext({ traceId: "tr_1", runId: "run_1", agent: "lead" });
    em.emit({ type: "run.start", task: "do it", model: "claude-opus-5-5" });
    em.child({ runId: "run_2", parentRunId: "run_1", agent: "worker" }).emit({ type: "run.start", task: "sub", model: "m" });
    em.child({ runId: "run_2", parentRunId: "run_1", agent: "worker" }).emit({
      type: "run.end", status: "ok", output: "sub done", usage: emptyUsage(), costUsd: 0.01, turns: 1, durationMs: 5,
    });
    em.emit({ type: "run.end", status: "ok", output: "done", usage: emptyUsage(), costUsd: 0.02, turns: 2, durationMs: 9 });
    bus.emit({ type: "log", level: "info", message: "global, not traced" });
    rec.detach();

    const events = await readTrace(paths, "tr_1");
    expect(events.map((e) => e.type)).toEqual(["run.start", "run.start", "run.end", "run.end"]);
    const runs = await listRuns(paths);
    expect(runs.map((r) => r.runId)).toEqual(["run_1", "run_2"]);
    expect(runs[1]).toMatchObject({ parentRunId: "run_1", agent: "worker", task: "sub", status: "ok" });
    expect((await listRuns(paths, { rootOnly: true })).map((r) => r.runId)).toEqual(["run_1"]);
    expect((await listTraces(paths)).map((t) => t.traceId)).toEqual(["tr_1"]);
  });

  it("rejects path traversal in trace ids", async () => {
    const paths = workspacePaths(dir);
    expect(() => traceFile(paths, "../etc/passwd")).toThrow(/invalid trace id/);
    await writeFile(join(dir, "noop"), "");
  });
});
