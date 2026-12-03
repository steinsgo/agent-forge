import { describe, expect, it } from "vitest";
import { acceptsEffort, clearWorkspacePricing, costBreakdown, costOf, formatUsd, getPricing, hasPrice, parsePricingText, registerPricing, setWorkspacePricing, type ModelPricing } from "./index.js";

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

describe("OpenAI and Google prices (for Codex CLI / Gemini CLI agents)", () => {
  const usage = (input: number, output: number, cacheRead = 0) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0 });

  it("resolves backend-qualified ids to the most specific registered model", () => {
    expect(getPricing("codex:gpt-5.3-codex")?.id).toBe("gpt-5.3-codex");
    expect(getPricing("codex:gpt-5.4-mini")?.id).toBe("gpt-5.4-mini");
    expect(getPricing("codex:gpt-6.2-astra")?.id).toBe("gpt-6.2-astra");
    expect(getPricing("gemini:gemini-3.1-pro-preview")?.id).toBe("gemini-3.1-pro");
    expect(getPricing("gemini:gemini-3.1-flash-lite")?.id).toBe("gemini-3.1-flash-lite");
    expect(getPricing("gemini:gemini-3-pro")).toBeUndefined(); // not on Google's page: no guess
    expect(getPricing("codex:default")).toBeUndefined();
    expect(getPricing("gpt-5.3-codex")?.vendor).toBe("openai");
  });

  it("prices cached reads at the cached-input rate, writes as input, and long context above the threshold", () => {
    // gpt-5.3-codex: $1.75 in, $0.175 cached, $14 out
    expect(costOf("codex:gpt-5.3-codex", usage(1_000_000, 100_000, 2_000_000))).toBeCloseTo(1.75 + 1.4 + 0.35, 9);
    expect(costOf("codex:gpt-5.3-codex", { ...usage(0, 0), cacheWriteTokens: 1_000_000 })).toBeCloseTo(1.75, 9);
    // gpt-5.4 switches to $5 / $22.50 above 272K input tokens
    expect(costOf("gpt-5.4", usage(272_000, 0))).toBeCloseTo(0.272 * 2.5, 9);
    expect(costOf("gpt-5.4", usage(300_000, 10_000))).toBeCloseTo(0.3 * 5 + 0.01 * 22.5, 9);
    // gemini-3.1-pro: $2 / $12 up to 200K prompt tokens, $4 / $18 above
    expect(costOf("gemini:gemini-3.1-pro-preview", usage(100_000, 10_000))).toBeCloseTo(0.1 * 2 + 0.01 * 12, 9);
    expect(costOf("gemini:gemini-3.1-pro-preview", usage(250_000, 10_000))).toBeCloseTo(0.25 * 4 + 0.01 * 18, 9);
  });

  it("applies a published price change from its date", () => {
    expect(getPricing("gemini:gemini-3.8-flash", new Date("2026-12-31T23:00:00Z"))?.inputPerMTok).toBe(0.75);
    const later = getPricing("gemini:gemini-3.8-flash", new Date("2027-01-01T00:00:00Z"));
    expect(later).toMatchObject({ inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.15 });
    expect(later?.until).toBeUndefined();
  });
});

describe("model variants vs siblings", () => {
  it("prices platform prefixes, dates and versions as the same model", () => {
    for (const id of ["us.anthropic.claude-opus-5-5", "anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5@20260101", "claude-opus-5-5-20260101", "claude-opus-5-5-fast", "claude-code:claude-opus-5-5", "openrouter/claude-opus-5-5"]) {
      expect(getPricing(id)?.id, id).toBe("claude-opus-5-5");
    }
    expect(getPricing("gemini:gemini-3.1-pro-preview")?.id).toBe("gemini-3.1-pro");
    expect(getPricing("gemini-3.1-pro-preview-05-06")?.id).toBe("gemini-3.1-pro");
  });

  it("does not bill a sibling tier at another model's price", () => {
    for (const id of ["codex:gpt-5-pro", "gpt-5.2-pro", "gpt-5-nano", "codex:gpt-5.2-codex", "gpt-5.1-codex-mini", "gemini-3.1-pro-preview-tts", "xclaude-opus-5-5"]) {
      expect(getPricing(id), id).toBeUndefined();
    }
  });
});

describe("workspace prices (.forge/pricing.json)", () => {
  const price = (id: string, input: number, output: number, extra: Partial<ModelPricing> = {}): ModelPricing => ({
    id, label: id, inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: input / 10, cacheWrite5mPerMTok: input, cacheWrite1hPerMTok: input, contextWindow: 0, maxOutputTokens: 0, custom: true, ...extra,
  });
  const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 });

  it("an override of a known model changes its prices, not its traits", () => {
    const token = setWorkspacePricing([price("claude-haiku-4-5", 0.8, 4), price("gpt-5.4", 2, 12)]);
    try {
      const haiku = getPricing("claude-haiku-4-5");
      expect(haiku).toMatchObject({ inputPerMTok: 0.8, outputPerMTok: 4, custom: true, effort: false, label: "Claude Haiku 4.5" });
      expect(haiku?.contextWindow).toBeGreaterThan(0);
      expect(acceptsEffort("claude-haiku-4-5")).toBe(false);
      // gpt-5.4's tier above 272k (2x input, 1.5x output at list prices) keeps its shape at the new rates.
      expect(getPricing("gpt-5.4")?.longContext).toEqual({ thresholdTokens: 272_000, inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 });
      expect(costOf("gpt-5.4", usage(300_000, 10_000))).toBeCloseTo(0.3 * 4 + 0.01 * 18, 6);
      expect(getPricing("gpt-5.4")?.vendor).toBe("openai");
    } finally {
      clearWorkspacePricing(token);
    }
    expect(getPricing("claude-haiku-4-5")?.custom).toBeUndefined();
    expect(getPricing("gpt-5.4")?.inputPerMTok).toBe(2.5);
  });

  it("an override that leaves cache rates out keeps the model's cache discount, scaled like its input rate", () => {
    // A 10% discount on Claude Opus 5.5 ($4 → $3.60 input): cache reads stay a tenth of input, writes a premium.
    const parsed = parsePricingText(JSON.stringify({ models: [{ id: "claude-opus-5-5", inputPerMTok: 3.6, outputPerMTok: 18 }] }));
    const token = setWorkspacePricing(parsed.models);
    try {
      const p = getPricing("claude-opus-5-5");
      expect(p?.cacheReadPerMTok).toBeCloseTo(0.18, 9);
      expect(p?.cacheWrite5mPerMTok).toBeCloseTo(4.5, 9);
      expect(p?.cacheWrite1hPerMTok).toBeCloseTo(7.2, 9);
      expect(p).not.toHaveProperty("defaulted");
      // A rate the file does give is taken as written.
      clearWorkspacePricing(token);
      const given = setWorkspacePricing(parsePricingText(JSON.stringify({ models: [{ id: "claude-opus-5-5", inputPerMTok: 3.6, outputPerMTok: 18, cacheReadPerMTok: 1 }] })).models);
      expect(getPricing("claude-opus-5-5")?.cacheReadPerMTok).toBe(1);
      expect(getPricing("claude-opus-5-5")?.cacheWrite5mPerMTok).toBeCloseTo(4.5, 9);
      clearWorkspacePricing(given);
    } finally {
      clearWorkspacePricing(token);
    }
  });

  it("hasPrice: the built-in table and the given workspace prices, not whatever is installed", () => {
    expect(hasPrice("claude-opus-5-5")).toBe(true);
    expect(hasPrice("us.anthropic.claude-opus-5-5-v1:0")).toBe(true);
    expect(hasPrice("codex:gpt-5.4")).toBe(true);
    expect(hasPrice("gpt-5-pro")).toBe(false);
    const local = price("llama-local-h1", 0, 0);
    expect(hasPrice("openai:llama-local-h1")).toBe(false);
    expect(hasPrice("openai:llama-local-h1", [local])).toBe(true);
    // Installed by an open Forge but gone from the file: no longer a price.
    const token = setWorkspacePricing([local]);
    try {
      expect(getPricing("llama-local-h1")).toBeDefined();
      expect(hasPrice("llama-local-h1", [])).toBe(false);
    } finally {
      clearWorkspacePricing(token);
    }
  });

  it("a long-context tier scales its cache read rate from the override's effective cache rate", () => {
    // gpt-5.4 at list: $2.50 input, $0.25 cache read; above 272k: $5 input, $0.50 cache read.
    // An override to $2 input that leaves cache rates out keeps reads at a tenth of input in both tiers.
    const token = setWorkspacePricing(parsePricingText(JSON.stringify({ models: [{ id: "gpt-5.4", inputPerMTok: 2, outputPerMTok: 12 }] })).models);
    try {
      const p = getPricing("gpt-5.4");
      expect(p?.cacheReadPerMTok).toBeCloseTo(0.2, 9);
      expect(p?.longContext?.cacheReadPerMTok).toBeCloseTo(0.4, 9);
      expect(p?.longContext?.inputPerMTok).toBeCloseTo(4, 9);
    } finally {
      clearWorkspacePricing(token);
    }
  });

  it("the newest workspace's prices apply; clearing one falls back to the previous; registerPricing stays", () => {
    const opus = () => costOf("claude-opus-5-5", usage(1_000_000, 0));
    const listPrice = opus();
    const a = setWorkspacePricing([price("claude-opus-5-5", 1, 1), price("only-in-a", 1, 1)]);
    expect(opus()).toBeCloseTo(1);
    const b = setWorkspacePricing([]); // a workspace without pricing.json
    expect(opus()).toBeCloseTo(listPrice);
    expect(getPricing("only-in-a")).toBeUndefined();
    clearWorkspacePricing(b);
    expect(opus()).toBeCloseTo(1);
    clearWorkspacePricing(a);
    clearWorkspacePricing(a); // twice is harmless
    expect(opus()).toBeCloseTo(listPrice);
    registerPricing(price("from-code", 3, 3));
    clearWorkspacePricing(setWorkspacePricing([]));
    expect(getPricing("from-code")?.inputPerMTok).toBe(3);
  });
});
