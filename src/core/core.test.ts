import { describe, expect, it, vi } from "vitest";
import {
  BudgetExceededError,
  EventBus,
  addUsage,
  emptyUsage,
  newId,
  textOf,
  toolResult,
  toolUsesOf,
  totalInputTokens,
  userMessage,
  assistantMessage,
} from "./index.js";

describe("ids", () => {
  it("are prefixed, unique and time-sortable", async () => {
    const a = newId("run");
    await new Promise((r) => setTimeout(r, 2));
    const b = newId("run");
    expect(a).toMatch(/^run_[0-9a-z]{9}[0-9a-f]{10}$/);
    expect(a).not.toBe(b);
    expect([b, a].sort()).toEqual([a, b]);
  });
});

describe("types helpers", () => {
  it("adds usage and totals input", () => {
    const u = addUsage(
      { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 20 },
      { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    );
    expect(u).toEqual({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 103, cacheWriteTokens: 24 });
    expect(totalInputTokens(u)).toBe(138);
    expect(emptyUsage().outputTokens).toBe(0);
  });

  it("extracts text and tool uses", () => {
    const m = assistantMessage([
      { type: "text", text: "a" },
      { type: "tool_use", id: "t1", name: "x", input: {} },
      { type: "text", text: "b" },
    ]);
    expect(textOf(m)).toBe("ab");
    expect(toolUsesOf(m).map((t) => t.id)).toEqual(["t1"]);
    expect(userMessage("hi").content).toEqual([{ type: "text", text: "hi" }]);
    expect(toolResult("t1", "boom", true)).toEqual({ type: "tool_result", toolUseId: "t1", content: "boom", isError: true });
    expect(toolResult("t1", "ok")).not.toHaveProperty("isError");
  });
});

describe("EventBus", () => {
  it("dispatches typed and wildcard handlers with timestamps", () => {
    const bus = new EventBus();
    const typed: string[] = [];
    const all: string[] = [];
    bus.on("log", (e) => typed.push(e.message));
    bus.on("*", (e) => all.push(e.type));
    const ev = bus.emit({ type: "log", level: "info", message: "hello" });
    bus.emit({ type: "memory.write", memoryId: "m1", scope: "global" });
    expect(typed).toEqual(["hello"]);
    expect(all).toEqual(["log", "memory.write"]);
    expect(ev.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("unsubscribes and isolates throwing handlers", () => {
    const bus = new EventBus();
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const seen: string[] = [];
    bus.on("log", () => {
      throw new Error("bad handler");
    });
    const off = bus.on("log", (e) => seen.push(e.message));
    bus.emit({ type: "log", level: "info", message: "1" });
    off();
    bus.emit({ type: "log", level: "info", message: "2" });
    expect(seen).toEqual(["1"]);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("stamps context via withContext/child", () => {
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on("*", (e) => events.push(e));
    const em = bus.withContext({ traceId: "tr", runId: "r1", agent: "a" });
    em.child({ runId: "r2", parentRunId: "r1" }).emit({ type: "log", level: "debug", message: "x" });
    expect(events[0]).toMatchObject({ traceId: "tr", runId: "r2", parentRunId: "r1", agent: "a" });
  });
});

describe("errors", () => {
  it("formats budget errors", () => {
    const e = new BudgetExceededError("run:r1", 0.5, 0.51234, "usd");
    expect(e.code).toBe("budget_exceeded");
    expect(e.message).toContain("0.5123 usd > limit 0.5 usd");
  });
});
