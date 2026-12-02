import { describe, expect, it } from "vitest";
import { costBreakdown, costOf, formatUsd, getPricing, registerPricing } from "./index.js";

describe("pricing", () => {
  it("prices the default model including cache read/write", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 };
    const b = costBreakdown("claude-opus-5-5", usage);
    expect(b.input).toBeCloseTo(4);
    expect(b.output).toBeCloseTo(20);
    expect(b.cacheRead).toBeCloseTo(0.2);
    expect(b.cacheWrite).toBeCloseTo(5);
    expect(b.total).toBeCloseTo(29.2);
    expect(costBreakdown("claude-opus-5-5", usage, { cacheTtl: "1h" }).cacheWrite).toBeCloseTo(8);
  });

  it("resolves platform-prefixed ids by longest match", () => {
    expect(getPricing("us.anthropic.claude-opus-5-5")?.id).toBe("claude-opus-5-5");
    expect(getPricing("claude-opus-5")?.id).toBe("claude-opus-5");
    expect(getPricing("claude-opus-5-5-fast")?.id).toBe("claude-opus-5-5");
    expect(getPricing("gpt-x")).toBeUndefined();
  });

  it("applies Haiku 5.5 long-context tier above 100K prompt tokens", () => {
    const small = costOf("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const big = costOf("claude-haiku-5-5", { inputTokens: 100_001, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(small).toBeCloseTo(0.01);
    expect(big).toBeCloseTo(0.0500005);
  });

  it("returns 0 and priced=false for unknown models, supports custom pricing", () => {
    const u = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(costBreakdown("my-model", u).priced).toBe(false);
    registerPricing({
      id: "my-model", label: "Mine", inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: 0.1,
      cacheWrite5mPerMTok: 1.25, cacheWrite1hPerMTok: 2, contextWindow: 1000, maxOutputTokens: 100,
    });
    expect(costOf("my-model", u)).toBeCloseTo(0.00003);
  });

  it("formats usd", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.00123)).toBe("$0.0012");
    expect(formatUsd(0.5)).toBe("$0.500");
    expect(formatUsd(12.345)).toBe("$12.35");
  });
});

describe("1h cache writes", () => {
  it("prices the provider's 1h write split at 2x input", () => {
    const u = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000, cacheWrite1hTokens: 400_000 };
    // 600k at 1.25 * $4 + 400k at 2 * $4 = 3 + 3.2
    expect(costBreakdown("claude-opus-5-5", u).cacheWrite).toBeCloseTo(6.2);
    expect(costBreakdown("claude-opus-5-5", { ...u, cacheWrite1hTokens: 5_000_000 }).cacheWrite).toBeCloseTo(8);
  });
});
