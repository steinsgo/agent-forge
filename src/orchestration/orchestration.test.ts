import { describe, expect, it } from "vitest";
import { EventBus, type ForgeEvent } from "../core/events.js";
import type { ModelRequest } from "../core/types.js";
import { textOf } from "../core/types.js";
import { AgentRuntime, defineAgent } from "../agents/index.js";
import { ScriptedProvider, type ScriptedReply } from "../providers/scripted.js";
import {
  Workflow,
  clipTokens,
  mapLimit,
  runEvaluatorLoop,
  runParallel,
  runPipeline,
  runSupervisor,
  runWithHandoffs,
} from "./index.js";

/** Route replies by the agent marker at the start of the instructions ("[name] ..."). */
function router(handlers: Record<string, (req: ModelRequest, lastUser: string) => string | ScriptedReply>) {
  const calls: Record<string, ModelRequest[]> = {};
  const provider = new ScriptedProvider((req) => {
    const marker = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "";
    (calls[marker] ??= []).push(req);
    const last = req.messages[req.messages.length - 1];
    const lastUser = last ? (textOf(last) || last.content.map((b) => (b.type === "tool_result" ? b.content : "")).join("")) : "";
    const h = handlers[marker];
    if (!h) throw new Error(`no handler for ${marker}`);
    return h(req, lastUser);
  });
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  return { runtime: new AgentRuntime({ provider, bus }), calls, events };
}

const agent = (name: string, description?: string) =>
  defineAgent({ name, instructions: `[${name}] You are ${name}.`, ...(description ? { description } : {}) });

describe("pipeline & parallel", () => {
  it("chains outputs and reports trace totals", async () => {
    const { runtime } = router({ upper: (_r, u) => u.toUpperCase(), exclaim: (_r, u) => `${u}!` });
    const r = await runPipeline(runtime, [{ agent: agent("upper") }, { agent: agent("exclaim"), prompt: (prev) => `say ${prev}` }], "hi");
    expect(r.status).toBe("ok");
    expect(r.output).toBe("say HI!");
    expect(r.steps).toHaveLength(2);
    expect(r.modelCalls).toBe(2);
    expect(r.totalCostUsd).toBeGreaterThan(0);
    expect(new Set(r.steps.map((s) => s.traceId))).toEqual(new Set([r.traceId]));
  });

  it("fans out and aggregates", async () => {
    const { runtime } = router({
      a: () => "alpha facts",
      b: () => "beta facts",
      agg: (_r, u) => `merged(${u.includes("alpha facts") && u.includes("beta facts")})`,
    });
    const r = await runParallel(runtime, [{ agent: agent("a"), task: "t1" }, { agent: agent("b"), task: "t2" }], { aggregator: agent("agg") });
    expect(r.status).toBe("ok");
    expect(r.output).toBe("merged(true)");
    expect(r.modelCalls).toBe(3);
  });
});

describe("supervisor / delegate", () => {
  it("runs workers in isolated contexts and returns only their answer", async () => {
    let leadTurn = 0;
    const { runtime, calls, events } = router({
      lead: (_req, last) => {
        leadTurn++;
        if (leadTurn === 1) {
          return { content: [{ type: "tool_use", id: "d1", name: "delegate", input: { agent: "researcher", task: "Find the answer", context: "it is numeric" } }] };
        }
        return `Final: ${last}`;
      },
      researcher: () => "The answer is 42 (after reading 30 files).",
    });
    const r = await runSupervisor(runtime, agent("lead"), [agent("researcher", "digs facts")], "What is the answer?");
    expect(r.result.output).toBe("Final: The answer is 42 (after reading 30 files).");
    expect(calls["researcher"]?.[0]?.messages).toHaveLength(1);
    expect(textOf(calls["researcher"]?.[0]?.messages[0] ?? { role: "user", content: [] })).toContain("it is numeric");
    expect(calls["lead"]?.[0]?.tools?.[0]?.description).toContain("researcher: digs facts");
    const delegate = events.find((e) => e.type === "agent.delegate");
    expect(delegate).toMatchObject({ from: "lead", to: "researcher" });
    const childStart = events.find((e) => e.type === "run.start" && e.agent === "researcher");
    expect(childStart?.parentRunId).toBe(r.result.runId);
    expect(childStart?.runId).toBe(delegate?.type === "agent.delegate" ? delegate.childRunId : "");
    expect(r.modelCalls).toBe(3);
    expect(r.totalCostUsd).toBeGreaterThan(r.result.costUsd);
  });

  it("reports unknown workers and failed workers as tool errors", async () => {
    let n = 0;
    const { runtime, calls } = router({
      lead: () => {
        n++;
        if (n === 1) return { content: [{ type: "tool_use", id: "x", name: "delegate", input: { agent: "ghost", task: "boo" } }] };
        return "ok";
      },
    });
    await runSupervisor(runtime, agent("lead"), [agent("researcher")], "q");
    const result = calls["lead"]?.[1]?.messages.at(-1)?.content[0];
    expect(result).toMatchObject({ type: "tool_result", isError: true });
  });
});

describe("handoffs", () => {
  it("transfers the conversation to the target agent", async () => {
    const { runtime, calls, events } = router({
      triage: () => ({ content: [{ type: "tool_use", id: "h1", name: "transfer_to_billing", input: { reason: "refund request" } }] }),
      billing: () => "Refund issued.",
    });
    const r = await runWithHandoffs(runtime, [agent("triage"), agent("billing", "handles money")], "triage", "I want a refund");
    expect(r.status).toBe("ok");
    expect(r.path).toEqual(["triage", "billing"]);
    expect(r.output).toBe("Refund issued.");
    expect(calls["billing"]?.[0]?.messages.length).toBeGreaterThan(2);
    expect(calls["triage"]?.[0]?.tools?.map((t) => t.name)).toEqual(["transfer_to_billing"]);
    expect(events.some((e) => e.type === "agent.handoff" && e.to === "billing")).toBe(true);
  });

  it("stops ping-pong at maxHandoffs", async () => {
    const { runtime } = router({
      a: () => ({ content: [{ type: "tool_use", id: "x", name: "transfer_to_b", input: {} }] }),
      b: () => ({ content: [{ type: "tool_use", id: "y", name: "transfer_to_a", input: {} }] }),
    });
    const r = await runWithHandoffs(runtime, [agent("a"), agent("b")], "a", "loop", { maxHandoffs: 3 });
    expect(r.status).toBe("handoff_limit");
    expect(r.path).toEqual(["a", "b", "a", "b"]);
  });
});

describe("evaluator loop", () => {
  it("iterates until PASS", async () => {
    let drafts = 0;
    let reviews = 0;
    const { runtime } = router({
      writer: (_r, u) => {
        drafts++;
        return u.includes("feedback") ? "draft v2 with examples" : "draft v1";
      },
      critic: () => (++reviews === 1 ? "Add examples." : "PASS"),
    });
    const r = await runEvaluatorLoop(runtime, agent("writer"), agent("critic"), "Write docs");
    expect(r.status).toBe("pass");
    expect(r.output).toBe("draft v2 with examples");
    expect(r.rounds).toHaveLength(2);
    expect(drafts).toBe(2);
  });
});

describe("Workflow", () => {
  it("validates ids, deps and cycles", () => {
    expect(() => new Workflow("w", [{ id: "a", fn: () => "" }, { id: "a", fn: () => "" }])).toThrow(/duplicate/);
    expect(() => new Workflow("w", [{ id: "a", deps: ["zz"], fn: () => "" }])).toThrow(/unknown/);
    expect(() => new Workflow("w", [{ id: "a", deps: ["b"], fn: () => "" }, { id: "b", deps: ["a"], fn: () => "" }])).toThrow(/cycle/);
    expect(() => new Workflow("w", [{ id: "a" }])).toThrow(/exactly one/);
  });

  it("runs a DAG with parallel layers, function nodes and conditions", async () => {
    const { runtime, events } = router({
      research: (_r, u) => `facts about ${u.split(" ").at(-1)}`,
      writer: (_r, u) => `report using [${u.includes("facts about cats") && u.includes("facts about dogs")}]`,
    });
    const wf = new Workflow("report", [
      { id: "cats", agent: agent("research"), prompt: () => "research cats" },
      { id: "dogs", agent: agent("research"), prompt: () => "research dogs" },
      { id: "merge", deps: ["cats", "dogs"], fn: (inp) => `${inp["cats"]}\n${inp["dogs"]}` },
      { id: "write", deps: ["merge"], agent: agent("writer") },
      { id: "never", deps: ["merge"], when: () => false, fn: () => "x" },
    ]);
    expect(wf.layers).toEqual([["cats", "dogs"], ["merge"], ["write", "never"]]);
    const r = await wf.run(runtime, "Write a pet report");
    expect(r.status).toBe("ok");
    expect(r.nodes["write"]?.output).toBe("report using [true]");
    expect(r.nodes["never"]?.status).toBe("skipped");
    expect(r.output).toBe("report using [true]");
    expect(r.modelCalls).toBe(3);
    const nodeEvents = events.filter((e) => e.type === "workflow.node").map((e) => (e.type === "workflow.node" ? `${e.node}:${e.status}` : ""));
    expect(nodeEvents).toContain("merge:ok");
    expect(nodeEvents).toContain("never:skipped");
  });

  it("retries failures and skips dependents of failed nodes", async () => {
    let attempts = 0;
    const { runtime } = router({});
    const wf = new Workflow("w", [
      { id: "flaky", retries: 2, fn: () => { if (++attempts < 3) throw new Error("flake"); return "ok"; } },
      { id: "bad", fn: () => { throw new Error("broken"); } },
      { id: "after", deps: ["bad"], fn: () => "unreachable" },
    ]);
    const r = await wf.run(runtime, "t");
    expect(r.nodes["flaky"]).toMatchObject({ status: "ok", attempts: 3 });
    expect(r.nodes["bad"]).toMatchObject({ status: "error", error: "broken" });
    expect(r.nodes["after"]?.status).toBe("skipped");
    expect(r.status).toBe("error");
  });
});

describe("helpers", () => {
  it("mapLimit preserves order with bounded concurrency", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5], 2, async (x) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return x * 2;
    });
    expect(out).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(2);
  });

  it("clipTokens keeps head and tail", () => {
    const long = "start " + "x".repeat(20_000) + " end";
    const clipped = clipTokens(long, 100);
    expect(clipped.startsWith("start")).toBe(true);
    expect(clipped.endsWith("end")).toBe(true);
    expect(clipped).toContain("tokens omitted");
    expect(clipTokens("short", 100)).toBe("short");
  });
});

describe("Workflow checkpoints", () => {
  it("resumes from the last successful nodes without re-running them", async () => {
    const { mkdtemp, rm, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileCheckpoint, checkpointPath } = await import("./checkpoint.js");
    const dir = await mkdtemp(join(tmpdir(), "forge-cp-"));
    try {
      let aRuns = 0;
      let bRuns = 0;
      const build = () =>
        new Workflow("cp", [
          { id: "a", fn: () => `A${++aRuns}` },
          { id: "b", deps: ["a"], fn: (inp) => { bRuns++; if (bRuns === 1) throw new Error("transient"); return `B(${inp["a"]})`; } },
        ]);
      const { runtime } = router({});
      const file = checkpointPath(dir, "cp", "task one");
      const cp = fileCheckpoint(file, { workflow: "cp", task: "task one" });
      const first = await build().run(runtime, "task one", { checkpoint: cp });
      expect(first.status).toBe("error");
      expect(JSON.parse(await readFile(file, "utf8")).nodes.a.status).toBe("ok");

      const second = await build().run(runtime, "task one", { checkpoint: cp });
      expect(second.status).toBe("ok");
      expect(second.nodes["a"]).toMatchObject({ status: "ok", restored: true, output: "A1" });
      expect(second.output).toBe("B(A1)");
      expect(aRuns).toBe(1);

      const other = fileCheckpoint(file, { workflow: "cp", task: "another task" });
      expect(await other.load()).toBeUndefined();
      await cp.clear();
      expect(await cp.load()).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
