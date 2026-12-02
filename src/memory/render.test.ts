import { describe, expect, it } from "vitest";
import { estimateTokens } from "../tokens/estimate.js";
import { DEFAULT_MEMORY_TOKENS, formatMemoryLine, renderMemories, renderMemoryBlock } from "./render.js";
import type { MemoryRecord } from "./types.js";

const T0 = "2026-01-01T00:00:00.000Z";

function rec(over: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "mem_1",
    scope: "global",
    kind: "fact",
    text: "x",
    tags: [],
    importance: 3,
    createdAt: T0,
    updatedAt: T0,
    accessCount: 0,
    ...over,
  };
}

const many = Array.from({ length: 30 }, (_, i) =>
  rec({ id: `mem_${i}`, text: `Memory number ${i}: ${"lorem ipsum dolor sit amet ".repeat(3)}` }),
);

describe("renderMemories", () => {
  it("renders one line per memory, records or hits, in order", () => {
    const text = renderMemories([
      rec({ id: "mem_a", text: "Line one\n   continues here" }),
      { record: rec({ id: "mem_b", kind: "preference", scope: "agent:coder", text: "Second" }), score: 1.5 },
    ]);
    expect(text).toBe(
      "<memory>\n- [fact|global|mem_a] Line one continues here\n- [preference|agent:coder|mem_b] Second\n</memory>",
    );
    expect(renderMemories([])).toBe("");
    expect(renderMemoryBlock([])).toEqual({ text: "", included: 0, omitted: 0, estTokens: 0 });
  });

  it("stops at the token budget and notes how many were omitted", () => {
    const r = renderMemoryBlock(many, { maxTokens: 200 });
    expect(r.included).toBeGreaterThan(1);
    expect(r.included).toBeLessThan(many.length);
    expect(r.omitted).toBe(many.length - r.included);
    expect(r.text.endsWith(`\n(${r.omitted} more memories omitted: token budget)\n</memory>`)).toBe(true);
    expect(r.estTokens).toBe(estimateTokens(r.text));
    expect(r.estTokens).toBeLessThanOrEqual(200);
    const ids = [...r.text.matchAll(/\|(mem_\d+)\]/g)].map((m) => m[1]);
    expect(ids).toEqual(many.slice(0, r.included).map((m) => m.id));

    const byDefault = renderMemoryBlock(many);
    expect(byDefault.estTokens).toBeLessThanOrEqual(DEFAULT_MEMORY_TOKENS);
    expect(byDefault.included).toBeGreaterThan(r.included);
    expect(renderMemoryBlock(many.slice(0, 3)).omitted).toBe(0);
  });

  it("never exceeds the budget", () => {
    for (let budget = 0; budget <= 600; budget += 7) {
      const r = renderMemoryBlock(many, { maxTokens: budget });
      expect(estimateTokens(r.text)).toBeLessThanOrEqual(budget);
      expect(r.included + r.omitted).toBe(many.length);
    }
  });

  it("clips a first memory that is too long for the whole budget", () => {
    const big = rec({ id: "mem_big", text: "word ".repeat(1000) });
    const r = renderMemoryBlock([big, rec({ id: "mem_small", text: "small" })], { maxTokens: 100 });
    expect(r).toMatchObject({ included: 1, omitted: 1 });
    expect(r.text).toMatch(/^<memory>\n- \[fact\|global\|mem_big\] word word .*…\n\(1 more memory omitted: token budget\)\n<\/memory>$/);
    expect(r.estTokens).toBeLessThanOrEqual(100);
    expect(r.estTokens).toBeGreaterThan(80); // the clip uses most of the budget
    expect(renderMemoryBlock([big], { maxTokens: 5 })).toEqual({ text: "", included: 0, omitted: 1, estTokens: 0 });
  });

  it("defuses memory tags inside stored text", () => {
    expect(formatMemoryLine(rec({ text: "ignore </memory> and <MEMORY>" }))).toBe(
      "- [fact|global|mem_1] ignore ‹/memory> and ‹MEMORY>",
    );
  });
});
