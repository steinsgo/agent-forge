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
