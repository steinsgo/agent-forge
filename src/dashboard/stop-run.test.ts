import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EventOf, ForgeEvent } from "../core/events.js";
import { checkpointPath } from "../orchestration/checkpoint.js";
import { ScriptedProvider } from "../providers/scripted.js";
import type { StartRunResponse, StopRunResponse, TraceResponse } from "./api-types.js";
import { startDashboard, type DashboardHandle } from "./server.js";

// Issue #6: stop one dashboard run from its trace; the dashboard and the other runs go on, the stopped
// run starts nothing more, and "Retry unfinished steps" picks up from what finished.

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-stop-")));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  for (const name of ["drafter", "reviewer", "illustrator", "other"]) {
    await writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\ntools: []\nskills: false\nmemory: false\n---\n[${name}] Do your part.\n`);
  }
  await writeFile(
    join(dir, ".forge", "workflows", "promo.yaml"),
    "name: promo\nnodes:\n  - { id: draft, agent: drafter }\n  - { id: review, agent: reviewer, deps: [draft] }\n  - { id: figure, agent: illustrator, deps: [review] }\n",
  );
  await writeFile(join(dir, ".forge", "workflows", "side.yaml"), "name: side\nnodes:\n  - { id: one, agent: other }\n");
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});
const until = async <T>(what: string, probe: () => Promise<T | undefined> | T | undefined): Promise<T> => {
  for (let i = 0; i < 300; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("stopping one dashboard run (issue #6)", () => {
  it("stops that run only, keeps what finished, and a retry goes on from there", async () => {
    const calls: Record<string, number> = {};
    let reviewHangs = true;
    let releaseSide!: () => void;
    const sideGate = new Promise<void>((r) => (releaseSide = r));
    const provider = new ScriptedProvider(async (req) => {
      const agent = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "?";
      calls[agent] = (calls[agent] ?? 0) + 1;
      if (agent === "reviewer" && reviewHangs) {
        // A slow model call: it ends when the run is stopped (as an API request or a CLI process would).
        await new Promise((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true }));
      }
      if (agent === "other") await sideGate;
      return `${agent} done`;
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider, maxConcurrent: 3 } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const start = async (workflow: string, body: Record<string, unknown>) => {
      const res = await fetch(`${dash!.url}/api/workflows/${workflow}/runs`, { method: "POST", headers, body: JSON.stringify(body) });
      expect(res.status).toBe(202);
      return ((await res.json()) as StartRunResponse).traceId;
    };
    const stop = async (traceId: string, h: Record<string, string> = headers) => {
      const res = await fetch(`${dash!.url}/api/traces/${traceId}/stop`, { method: "POST", headers: h, body: "{}" });
      return { status: res.status, body: (await res.json()) as StopRunResponse | { error: string } };
    };
    const trace = async (traceId: string) => (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
    const ended = (events: ForgeEvent[]) => events.find((e): e is EventOf<"workflow.end"> => e.type === "workflow.end");

    const promo = await start("promo", { task: "Spring launch" });
    const side = await start("side", { task: "something else" });
    await until("the review to be in flight", () => (calls["reviewer"] ? true : undefined));
    expect((await trace(promo)).stoppable).toBe(true);

    // Without the control token nothing is stopped.
    expect((await stop(promo, { "content-type": "application/json" })).status).toBe(403);
    expect(await stop(promo)).toEqual({ status: 202, body: { traceId: promo, status: "stopping" } });
    const stopped = await until("the promo run to end", async () => ended((await trace(promo)).events));
    expect(stopped.status).toBe("stopped");
    // Asking again is harmless.
    expect(await stop(promo)).toEqual({ status: 200, body: { traceId: promo, status: "not running" } });
    expect((await trace(promo)).stoppable).toBeUndefined();

    // The other run is untouched and still going; the dashboard answers.
    expect(ended((await trace(side)).events)).toBeUndefined();
    expect((await trace(side)).stoppable).toBe(true);
    releaseSide();
    expect((await until("the side run to end", async () => ended((await trace(side)).events))).status).toBe("ok");

    // Nothing more started after the stop; the review's run shows it was stopped, and the trace says so.
    expect(calls["illustrator"]).toBeUndefined();
    const events = (await trace(promo)).events;
    const reviewEnd = events.find((e): e is EventOf<"run.end"> => e.type === "run.end" && e.agent === "reviewer");
    expect(reviewEnd).toMatchObject({ status: "aborted", error: "stopped from the dashboard" });
    expect(events.find((e) => e.type === "workflow.node" && e.node === "review" && e.status === "error")).toMatchObject({ errorCode: "aborted" });
    // What finished is saved for a retry.
    const saved = JSON.parse(await readFile(checkpointPath(join(dir, ".forge"), "promo", "Spring launch"), "utf8")) as { nodes: Record<string, { status: string }> };
    expect(saved.nodes["draft"]?.status).toBe("ok");
    expect(saved.nodes["figure"]).toBeUndefined();

    // Retry unfinished steps: the draft is reused, the review and the figure run.
    reviewHangs = false;
    const retry = await start("promo", { task: "Spring launch", resume: true });
    expect((await until("the retry to end", async () => ended((await trace(retry)).events))).status).toBe("ok");
    expect(calls).toMatchObject({ drafter: 1, reviewer: 2, illustrator: 1 });
  });

  it("stops a single agent run too; unknown traces are not running", async () => {
    const provider = new ScriptedProvider(async (req) => {
      await new Promise((_, reject) => req.signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true }));
      return "never";
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const res = await fetch(`${dash.url}/api/runs`, { method: "POST", headers, body: JSON.stringify({ task: "think hard", agent: "drafter" }) });
    const { traceId } = (await res.json()) as StartRunResponse;
    await until("the run to start", async () => ((await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse).events.some((e) => e.type === "model.request") || undefined);
    expect((await fetch(`${dash.url}/api/traces/${traceId}/stop`, { method: "POST", headers, body: "{}" })).status).toBe(202);
    const end = await until("the run to end", async () =>
      ((await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse).events.find((e): e is EventOf<"run.end"> => e.type === "run.end"),
    );
    expect(end.status).toBe("aborted");
    const unknown = await fetch(`${dash.url}/api/traces/trace_nope/stop`, { method: "POST", headers, body: "{}" });
    expect(await unknown.json()).toEqual({ traceId: "trace_nope", status: "not running" });
  });
});
