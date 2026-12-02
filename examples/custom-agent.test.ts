import { describe, expect, it, vi } from "vitest";
import { buildAndRun, exchangeRate, scriptedTreasurer } from "./custom-agent.js";

describe("custom-agent example (offline)", () => {
  it("runs the tool, stores a memory and stays within budget", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, memory } = await buildAndRun(scriptedTreasurer());
    spy.mockRestore();
    expect(result.status).toBe("ok");
    expect(result.output).toContain("37,800 JPY");
    expect((await memory.list()).map((m) => m.text)).toContain("User thinks in yen");
    const toolResult = result.messages.flatMap((m) => m.content).find((b) => b.type === "tool_result");
    expect(toolResult?.type === "tool_result" && toolResult.content).toContain("151.2000");
  });

  it("validates tool input", async () => {
    const ctx = { traceId: "t", runId: "r", agent: "a", events: { emit: () => ({}) } } as never;
    expect(() => exchangeRate.run({ from: "USD" }, ctx)).toThrow(/"to"/);
    expect(await exchangeRate.run({ from: "GBP", to: "JPY" }, ctx)).toMatchObject({ isError: true });
  });
});
