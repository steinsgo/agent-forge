import { describe, expect, it } from "vitest";
import { assistantMessage, userMessage } from "../core/types.js";
import {
  HeuristicTokenCounter,
  TOKEN_OVERHEAD,
  estimatePrompt,
  estimateTokens,
  estimateToolsTokens,
} from "./index.js";

describe("estimateTokens", () => {
  it("is ~4 chars/token on English and ~1 token/char on CJK", () => {
    const en = "The quick brown fox jumps over the lazy dog. ".repeat(20);
    const n = estimateTokens(en);
    expect(n).toBeGreaterThan(en.length / 5);
    expect(n).toBeLessThan(en.length / 3);
    const zh = "上下文工程可以显著节省令牌".repeat(10);
    expect(estimateTokens(zh)).toBeGreaterThanOrEqual(zh.length);
    expect(estimateTokens("")).toBe(0);
  });

  it("is monotonic in length", () => {
    expect(estimateTokens("abc".repeat(100))).toBeGreaterThan(estimateTokens("abc".repeat(10)));
  });
});

describe("estimatePrompt", () => {
  it("breaks a prompt into labelled segments that sum to total", () => {
    const est = estimatePrompt({
      system: [{ text: "You are helpful.", label: "base" }, { text: "skill index ...", label: "skills" }],
      messages: [
        userMessage("hello"),
        assistantMessage([{ type: "tool_use", id: "t1", name: "read", input: { path: "a.txt" } }]),
        { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "file body ".repeat(50) }] },
      ],
      tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    });
    const sum = Object.values(est.segments).reduce((a, b) => a + b, 0);
    expect(sum).toBe(est.total);
    expect(Object.keys(est.segments).sort()).toEqual(
      ["history:framing", "history:text", "history:tool_result", "history:tool_use", "system:base", "system:skills", "tools"].sort(),
    );
    expect(est.segments["history:tool_result"]).toBeGreaterThan(est.segments["history:text"] ?? 0);
  });

  it("charges the hidden tool-use system prompt once", () => {
    expect(estimateToolsTokens([])).toBe(0);
    const one = estimateToolsTokens([{ name: "a", description: "b", inputSchema: { type: "object" } }]);
    expect(one).toBeGreaterThan(TOKEN_OVERHEAD.toolUseSystem);
  });

  it("heuristic counter matches estimator", async () => {
    const c = new HeuristicTokenCounter();
    expect(c.exact).toBe(false);
    expect(await c.countText("hello world")).toBe(estimateTokens("hello world"));
    expect(await c.countRequest({ model: "m", messages: [userMessage("hi")] })).toBeGreaterThan(0);
  });
});
