import { describe, expect, it } from "vitest";
import { BudgetExceededError } from "../core/errors.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import type { AgentPlugin, BudgetGate, ContextPolicy } from "../core/plugin.js";
import { defineTool } from "../core/tool.js";
import type { ContentBlock, ToolResultBlock } from "../core/types.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { AgentRuntime, defineAgent, markCachePrefix } from "./index.js";

const toolUse = (id: string, name: string, input: Record<string, unknown> = {}): ContentBlock => ({ type: "tool_use", id, name, input });

function setup(steps: ConstructorParameters<typeof ScriptedProvider>[0], extra: Partial<ConstructorParameters<typeof AgentRuntime>[0]> = {}) {
  const provider = new ScriptedProvider(steps);
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  const runtime = new AgentRuntime({ provider, bus, ...extra });
  return { provider, bus, events, runtime };
}

const add = defineTool(
  { name: "add", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } },
  (input) => String(Number(input["a"]) + Number(input["b"])),
);

describe("defineAgent", () => {
  it("validates names and instructions", () => {
    expect(() => defineAgent({ name: "bad name", instructions: "x" })).toThrow();
    expect(() => defineAgent({ name: "ok", instructions: "  " })).toThrow();
    expect(() => defineAgent({ name: "ok", instructions: "x", maxTurns: 0 })).toThrow();
    expect(defineAgent({ name: "ok-1", instructions: "x" }).name).toBe("ok-1");
  });
});

describe("AgentRuntime", () => {
  it("answers directly and emits the run lifecycle", async () => {
    const { runtime, events } = setup(["Hello there"]);
    const r = await runtime.run(defineAgent({ name: "greeter", instructions: "Be nice." }), "hi");
    expect(r.status).toBe("ok");
    expect(r.output).toBe("Hello there");
    expect(r.turns).toBe(1);
    expect(r.costUsd).toBeGreaterThan(0);
    expect(r.traceId).toBe(r.runId);
    expect(events.map((e) => e.type)).toEqual(["run.start", "model.request", "model.response", "run.end"]);
    expect(events.every((e) => e.runId === r.runId && e.agent === "greeter")).toBe(true);
  });

  it("runs tools (in parallel, results in order) and loops back", async () => {
    const { runtime, provider, events } = setup([
      { content: [{ type: "text", text: "Let me add." }, toolUse("t1", "add", { a: 1, b: 2 }), toolUse("t2", "add", { a: 3, b: 4 })] },
      "The sums are 3 and 7.",
    ]);
    const r = await runtime.run(defineAgent({ name: "calc", instructions: "Use tools.", tools: [add] }), "add stuff");
    expect(r.output).toBe("The sums are 3 and 7.");
    expect(r.turns).toBe(2);
    const second = provider.calls[1];
    const last = second?.messages[second.messages.length - 1];
    expect(last?.role).toBe("user");
    expect((last?.content as ToolResultBlock[]).map((b) => [b.toolUseId, b.content])).toEqual([["t1", "3"], ["t2", "7"]]);
    expect(second?.tools?.map((t) => t.name)).toEqual(["add"]);
    expect(events.filter((e) => e.type === "tool.result")).toHaveLength(2);
  });

  it("turns unknown tools and thrown errors into error results", async () => {
    const boom = defineTool({ name: "boom", description: "fails" }, () => {
      throw new Error("kaput");
    });
    const { runtime, provider } = setup([{ content: [toolUse("a", "nope"), toolUse("b", "boom")] }, "ok"]);
    const r = await runtime.run(defineAgent({ name: "x", instructions: "i", tools: [boom], parallelTools: false }), "go");
    expect(r.status).toBe("ok");
    const results = provider.calls[1]?.messages.at(-1)?.content as ToolResultBlock[];
    expect(results[0]).toMatchObject({ isError: true });
    expect(results[0]?.content).toContain('Unknown tool "nope"');
    expect(results[1]).toMatchObject({ isError: true, content: "Error: kaput" });
  });

  it("stops at maxTurns", async () => {
    const { runtime } = setup([{ content: [{ type: "text", text: "again" }, toolUse("t", "add", { a: 1, b: 1 })] }]);
    const r = await runtime.run(defineAgent({ name: "loop", instructions: "i", tools: [add], maxTurns: 3 }), "go");
    expect(r.status).toBe("max_turns");
    expect(r.turns).toBe(3);
    expect(r.output).toBe("again");
  });

  it("stops with budget_exceeded when the gate throws", async () => {
    let calls = 0;
    const budget: BudgetGate = {
      check: () => {
        calls++;
        if (calls > 1) throw new BudgetExceededError("run", 0.01, 0.02, "usd");
      },
    };
    const { runtime } = setup([{ content: [toolUse("t", "add", { a: 1, b: 1 })] }, "done"], { budget });
    const r = await runtime.run(defineAgent({ name: "b", instructions: "i", tools: [add] }), "go");
    expect(r.status).toBe("budget_exceeded");
    expect(r.error).toMatch(/Budget exceeded/);
    expect(r.turns).toBe(2);
  });

  it("wires plugins: system blocks, tools and onRunEnd", async () => {
    const ended: string[] = [];
    const plugin: AgentPlugin = {
      name: "p",
      systemBlocks: (run) => [{ text: `memory for ${run.agent}`, label: "memory" }, { text: "skills index", label: "skills-index" }],
      tools: () => [defineTool({ name: "ping", description: "pong" }, () => "pong")],
      onRunEnd: (_run, outcome) => {
        ended.push(outcome.status);
      },
    };
    const { runtime, provider } = setup([{ content: [toolUse("t", "ping")] }, "fin"]);
    const r = await runtime.run(defineAgent({ name: "pl", instructions: "base", plugins: [plugin] }), "go");
    expect(r.output).toBe("fin");
    const sys = provider.calls[0]?.system ?? [];
    expect(sys.map((s) => s.label)).toEqual(["instructions", "skills-index", "memory"]);
    expect(sys[1]?.cacheControl).toEqual({ type: "ephemeral" });
    expect(sys[2]?.cacheControl).toBeUndefined();
    expect(provider.calls[0]?.cacheTail).toBe(true);
    expect(ended).toEqual(["ok"]);
  });

  it("applies the context policy before every call and keeps its result", async () => {
    const seen: number[] = [];
    const policy: ContextPolicy = {
      prepare: async (messages, info) => {
        seen.push(info.turn);
        return messages.length > 2 ? messages.slice(-2).map((m, i) => (i === 0 ? { ...m, role: "user" as const } : m)) : messages;
      },
    };
    const { runtime, provider } = setup([{ content: [toolUse("t", "add", { a: 1, b: 2 })] }, "done"], { context: policy });
    await runtime.run(defineAgent({ name: "c", instructions: "i", tools: [add] }), "go");
    expect(seen).toEqual([1, 2]);
    expect(provider.calls[1]?.messages).toHaveLength(2);
  });

  it("lets hooks deny tools", async () => {
    const { runtime, provider } = setup([{ content: [toolUse("t", "add", { a: 1, b: 2 })] }, "done"], {
      hooks: { beforeTool: (call) => (call.name === "add" ? "denied by policy" : undefined) },
    });
    await runtime.run(defineAgent({ name: "h", instructions: "i", tools: [add] }), "go");
    expect((provider.calls[1]?.messages.at(-1)?.content as ToolResultBlock[])[0]).toMatchObject({ content: "denied by policy", isError: true });
  });

  it("ends the run on a handoff control", async () => {
    const transfer = defineTool({ name: "transfer_to_billing", description: "handoff" }, () => ({
      content: "Transferring to billing.",
      control: { type: "handoff", to: "billing", reason: "billing question" },
    }));
    const { runtime } = setup([{ content: [toolUse("t", "transfer_to_billing")] }, "unused"]);
    const r = await runtime.run(defineAgent({ name: "triage", instructions: "i", tools: [transfer] }), "refund?");
    expect(r.handoff).toEqual({ to: "billing", reason: "billing question" });
    expect(r.turns).toBe(1);
    expect(r.messages.at(-1)?.role).toBe("user");
  });

  it("handles provider errors, refusals and aborts", async () => {
    const failing = new AgentRuntime({
      provider: { name: "bad", complete: async () => { throw new Error("network down"); } },
    });
    const r1 = await failing.run(defineAgent({ name: "e", instructions: "i" }), "go");
    expect(r1).toMatchObject({ status: "error", error: "network down" });

    const { runtime } = setup([{ content: [], stopReason: "refusal" }]);
    expect((await runtime.run(defineAgent({ name: "r", instructions: "i" }), "go")).status).toBe("error");

    const ac = new AbortController();
    ac.abort();
    const aborted = await runtime.run(defineAgent({ name: "a", instructions: "i" }), "go", { signal: ac.signal });
    expect(aborted.status).toBe("aborted");
  });

  it("continues history and propagates trace/parent ids", async () => {
    const { runtime, provider, events } = setup(["second answer"]);
    const r = await runtime.run(defineAgent({ name: "chat", instructions: "i" }), "q2", {
      traceId: "tr_x",
      parentRunId: "run_parent",
      history: [{ role: "user", content: [{ type: "text", text: "q1" }] }, { role: "assistant", content: [{ type: "text", text: "a1" }] }],
    });
    expect(r.traceId).toBe("tr_x");
    expect(provider.calls[0]?.messages).toHaveLength(3);
    expect(events[0]).toMatchObject({ traceId: "tr_x", parentRunId: "run_parent" });
  });
});

describe("models without a price", () => {
  it("flags the call and warns once per model, whatever the provider (here a scripted one, like the Anthropic SDK path)", async () => {
    const { runtime, events } = setup(["one", "two", "three"]);
    const agent = defineAgent({ name: "a", instructions: "x", model: "claude-opus-6-0" });
    await runtime.run(agent, "first");
    await runtime.run(agent, "second");
    await runtime.run(defineAgent({ name: "a", instructions: "x" }), "priced"); // the default model has a price
    const warnings = events.filter((e) => e.type === "log" && e.level === "warn").map((e) => (e.type === "log" ? e.message : ""));
    expect(warnings).toEqual([expect.stringMatching(/^no price for model "claude-opus-6-0" \(not in forge's table or \.forge\/pricing\.json\)/)]);
    const responses = events.filter((e) => e.type === "model.response");
    expect(responses.map((e) => (e.type === "model.response" ? Boolean(e.unpriced) : null))).toEqual([true, true, false]);
  });
});

describe("markCachePrefix", () => {
  it("orders volatile blocks last and marks the stable tail once", () => {
    const out = markCachePrefix(
      [{ text: "a", label: "instructions" }, { text: "m", label: "memory" }, { text: "s", label: "skills-index" }],
      new Set(["memory"]),
    );
    expect(out.map((b) => b.label)).toEqual(["instructions", "skills-index", "memory"]);
    expect(out.filter((b) => b.cacheControl)).toHaveLength(1);
    expect(out[1]?.cacheControl).toBeDefined();
  });
});

describe("timeouts", () => {
  it("aborts a run that exceeds timeoutMs", async () => {
    const provider = new ScriptedProvider([{ content: [{ type: "tool_use", id: "t", name: "add", input: { a: 1, b: 1 } }] }], { latencyMs: 40 });
    const runtime = new AgentRuntime({ provider });
    const r = await runtime.run(defineAgent({ name: "slow", instructions: "i", tools: [add], maxTurns: 50 }), "go", { timeoutMs: 60 });
    expect(r.status).toBe("aborted");
    expect(r.error).toBe("run timed out after 60ms");
    expect(r.turns).toBeLessThan(5);
  });

  it("does not affect runs that finish in time", async () => {
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["quick"]) });
    const r = await runtime.run(defineAgent({ name: "fast", instructions: "i" }), "go", { timeoutMs: 5000 });
    expect(r.status).toBe("ok");
  });
});

describe("cache TTL", () => {
  it("marks the system breakpoint and the tail with a 1h TTL when requested", async () => {
    const provider = new ScriptedProvider(["ok"]);
    await new AgentRuntime({ provider }).run(defineAgent({ name: "c", instructions: "i", cacheTtl: "1h" }), "go");
    const req = provider.calls[0];
    expect(req?.system[0]?.cacheControl).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(req?.cacheTtl).toBe("1h");
  });
});

describe("review fixes", () => {
  it("turns a throwing beforeTool hook into an error result and keeps the conversation valid", async () => {
    let slowDone = false;
    const slow = defineTool({ name: "slow", description: "s" }, async () => {
      await new Promise((r) => setTimeout(r, 30));
      slowDone = true;
      return "ok";
    });
    const gated = defineTool({ name: "gated", description: "g" }, () => "never");
    const provider = new ScriptedProvider([{ content: [toolUse("a", "slow"), toolUse("b", "gated")] }, "final"]);
    const runtime = new AgentRuntime({
      provider,
      hooks: {
        beforeTool: (call) => {
          if (call.name === "gated") throw new Error("approval UI crashed");
        },
        afterTool: () => {
          throw new Error("after hook broke");
        },
      },
    });
    const r = await runtime.run(defineAgent({ name: "h", instructions: "i", tools: [slow, gated] }), "go");
    expect(r.status).toBe("ok");
    expect(slowDone).toBe(true);
    const results = provider.calls[1]?.messages.at(-1)?.content as ToolResultBlock[];
    expect(results.map((b) => b.toolUseId)).toEqual(["a", "b"]);
    expect(results[1]).toMatchObject({ isError: true });
    expect(results[1]?.content).toContain("approval UI crashed");
  });

  it("does not call approval hooks for tool calls cut off at max_tokens", async () => {
    let asked = 0;
    const provider = new ScriptedProvider([{ content: [toolUse("t", "add", { a: 1 })], stopReason: "max_tokens" }, "done"]);
    const runtime = new AgentRuntime({ provider, hooks: { beforeTool: () => void asked++ } });
    await runtime.run(defineAgent({ name: "m", instructions: "i", tools: [add] }), "go");
    expect(asked).toBe(0);
  });

  it("treats a reply cut off by a full context window like max_tokens: partial tool inputs never run", async () => {
    let ran = 0;
    let asked = 0;
    const counted = defineTool({ name: "add", description: "add", inputSchema: { type: "object", properties: {} } }, () => {
      ran++;
      return "3";
    });
    const provider = new ScriptedProvider([{ content: [toolUse("t", "add", { a: 1 })], stopReason: "model_context_window_exceeded" }, { content: [{ type: "text", text: "partial ans" }], stopReason: "model_context_window_exceeded" }]);
    const bus = new EventBus();
    const warnings: string[] = [];
    bus.on("log", (e) => void (e.level === "warn" && warnings.push(e.message)));
    const runtime = new AgentRuntime({ provider, bus, hooks: { beforeTool: () => void asked++ } });
    const r = await runtime.run(defineAgent({ name: "m", instructions: "i", tools: [counted] }), "go");
    expect([ran, asked]).toEqual([0, 0]);
    const result = provider.calls[1]?.messages.at(-1)?.content[0];
    expect(result).toMatchObject({ type: "tool_result", toolUseId: "t", isError: true });
    expect(result && "content" in result ? result.content : "").toContain("the conversation filled the context window");
    expect(r.output).toBe("partial ans");
    expect(warnings).toEqual([expect.stringContaining("filled the model's context window; output may be truncated")]);
  });

  it("drops thinking blocks from carried-over history", async () => {
    const provider = new ScriptedProvider(["second"]);
    const runtime = new AgentRuntime({ provider });
    await runtime.run(defineAgent({ name: "c", instructions: "i" }), "q2", {
      history: [
        { role: "user", content: [{ type: "text", text: "q1" }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "a1" }] },
      ],
    });
    const sent = provider.calls[0]?.messages ?? [];
    expect(sent.flatMap((m) => m.content).some((b) => b.type === "thinking")).toBe(false);
    expect(sent[1]?.content).toEqual([{ type: "text", text: "a1" }]);
  });
});

describe("empty tool output", () => {
  it("is sent as a non-empty placeholder", async () => {
    const silent = defineTool({ name: "silent", description: "returns nothing" }, () => "");
    const provider = new ScriptedProvider([{ content: [toolUse("s", "silent")] }, "ok"]);
    await new AgentRuntime({ provider }).run(defineAgent({ name: "e", instructions: "i", tools: [silent] }), "go");
    expect((provider.calls[1]?.messages.at(-1)?.content as ToolResultBlock[])[0]?.content).toBe("(no output)");
  });
});

describe("pause_turn continuation", () => {
  it("re-sends the conversation ending with the paused assistant turn", async () => {
    const provider = new ScriptedProvider([{ content: [{ type: "text", text: "searching…" }], stopReason: "pause_turn" }, "done"]);
    const r = await new AgentRuntime({ provider }).run(defineAgent({ name: "p", instructions: "i" }), "go");
    expect(r.status).toBe("ok");
    expect(provider.calls[1]?.messages.at(-1)?.role).toBe("assistant");
  });
});

describe("review fixes (timeouts)", () => {
  it("treats a timeout beyond setTimeout's range as the maximum instead of firing at once", async () => {
    const provider = new ScriptedProvider(async (req) => {
      await new Promise((r) => setTimeout(r, 30));
      if (req.signal?.aborted) throw new Error("aborted by the run timeout");
      return "done";
    });
    const runtime = new AgentRuntime({ provider });
    const r = await runtime.run(defineAgent({ name: "a", instructions: "x" }), "hi", { timeoutMs: 3_000_000_000 });
    expect(r.status).toBe("ok");
  });
});
