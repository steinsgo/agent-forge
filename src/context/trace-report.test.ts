import { describe, expect, it } from "vitest";
import { AgentRuntime } from "../agents/runtime.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { defineTool } from "../core/tool.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { contextTraceReport, segmentGroup } from "./trace-report.js";

describe("contextTraceReport", () => {
  it("groups segments, computes cache hit rate and suggests clearing for tool-heavy traces", async () => {
    const bus = new EventBus();
    const events: ForgeEvent[] = [];
    bus.on("*", (e) => events.push(e));
    const big = defineTool({ name: "dump", description: "big output" }, () => "data ".repeat(6000));
    let n = 0;
    const provider = new ScriptedProvider(() => (++n <= 6 ? { content: [{ type: "tool_use", id: `t${n}`, name: "dump", input: {} }] } : "done"));
    const r = await new AgentRuntime({ provider, bus }).run({ name: "a", instructions: "i", tools: [big] }, "go");
    const report = contextTraceReport(r.traceId, events);
    expect(report.calls).toBe(7);
    expect(report.shares["tool results"]).toBeGreaterThan(0.5);
    expect(report.cacheHitRate).toBeGreaterThan(0);
    expect(report.suggestions.join(" ")).toContain("--context balanced");
    expect(report.rows[0]?.promptTokens).toBeGreaterThan(0);
  });

  it("maps segment keys to groups", () => {
    expect(segmentGroup("system:skills-index")).toBe("skills index");
    expect(segmentGroup("system:skills-eager")).toBe("skills (inlined)");
    expect(segmentGroup("system:memory")).toBe("memory");
    expect(segmentGroup("system:instructions")).toBe("system prompt");
    expect(segmentGroup("tools")).toBe("tool definitions");
    expect(segmentGroup("history:text")).toBe("conversation");
  });

  it("reports no waste for small traces", () => {
    const report = contextTraceReport("t", []);
    expect(report.suggestions).toEqual(["No obvious waste found for this trace."]);
  });
});

describe("contextTraceReport suggestions", () => {
  const usage = (input: number, cacheRead: number) => ({ inputTokens: input, outputTokens: 10, cacheReadTokens: cacheRead, cacheWriteTokens: 0 });
  const call = (turn: number, segments: Record<string, number>, cacheRead = 0): ForgeEvent[] => {
    const est = Object.values(segments).reduce((a, b) => a + b, 0);
    return [
      { type: "model.request", ts: "2026-12-04T00:00:00.000Z", traceId: "t", runId: "r", agent: "a", model: "m", turn, segments, estInputTokens: est },
      { type: "model.response", ts: "2026-12-04T00:00:01.000Z", traceId: "t", runId: "r", agent: "a", model: "m", turn, usage: usage(est - cacheRead, cacheRead), costUsd: 0, stopReason: "end_turn", latencyMs: 1 },
    ] as ForgeEvent[];
  };

  it("groups every segment kind, preloaded skills apart from the index", () => {
    expect(segmentGroup("system:skills-preload")).toBe("skills (preloaded)");
    expect(segmentGroup("system:skills-eager")).toBe("skills (inlined)");
    expect(segmentGroup("history:thinking")).toBe("thinking");
    expect(segmentGroup("history:tool_use")).toBe("tool calls");
    expect(segmentGroup("system:memory")).toBe("memory");
    expect(segmentGroup("history:user")).toBe("conversation");
  });

  it("counts compactions and skill loads, and suggests each saving only when it applies", () => {
    const events: ForgeEvent[] = [
      ...call(1, { "system:base": 1000, "history:tool_result": 30_000, tools: 500 }),
      ...call(2, { "system:base": 1000, "history:tool_result": 60_000, tools: 500 }),
      { type: "context.compact", ts: "2026-12-04T00:00:02.000Z", traceId: "t", runId: "r", agent: "a", strategy: "summarize", beforeTokens: 60_000, afterTokens: 20_000 } as ForgeEvent,
      { type: "context.compact", ts: "2026-12-04T00:00:02.000Z", traceId: "t", runId: "r", agent: "a", strategy: "summarize", beforeTokens: 10, afterTokens: 50 } as ForgeEvent,
      { type: "skill.load", ts: "2026-12-04T00:00:02.000Z", traceId: "t", runId: "r", agent: "a", skill: "pdf", level: 2, estTokens: 100 } as ForgeEvent,
      ...call(3, { "system:base": 1000, "history:tool_result": 130_000, tools: 500 }),
      ...call(4, { "system:base": 1000, "history:tool_result": 1000, tools: 500 }),
    ];
    const r = contextTraceReport("t", events);
    expect(r.calls).toBe(4);
    expect(r.compactions).toEqual([{ strategy: "summarize", count: 2, tokensRemoved: 40_000 }]);
    expect(r.skillLoads).toBe(1);
    expect(r.peakEstTokens).toBe(131_500);
    const text = r.suggestions.join("\n");
    expect(text).toMatch(/Tool results are \d+% of prompt tokens: run with --context balanced/);
    expect(text).toMatch(/Cache hit rate is only 0%/);
    expect(text).toMatch(/Peak prompt reached ~132k tokens: delegate exploration/);
    expect(text).not.toMatch(/Skill bodies are inlined|Tool definitions are/);

    // Inlined skills and heavy tool lists, with a good cache: those two suggestions, not the others.
    const heavy = contextTraceReport("t2", [1, 2, 3, 4].flatMap((turn) => call(turn, { "system:skills-eager": 3000, tools: 9000, "history:user": 500 }, 12_000)));
    expect(heavy.suggestions).toEqual([
      expect.stringMatching(/^Skill bodies are inlined in every call/),
      expect.stringMatching(/^Tool definitions are 72% of the prompt/),
    ]);
    // Preloading on purpose is not called waste.
    const preloaded = contextTraceReport("t3", [1, 2].flatMap((turn) => call(turn, { "system:skills-preload": 3000, "history:user": 500 }, 3000)));
    expect(preloaded.shares["skills (preloaded)"]).toBeGreaterThan(0.8);
    expect(preloaded.suggestions).toEqual(["No obvious waste found for this trace."]);
  });
});

