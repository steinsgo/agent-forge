import { describe, expect, it } from "vitest";
import type { Message, SystemBlock, ToolSpec } from "../core/types.js";
import { assistantMessage, userMessage } from "../core/types.js";
import { PromptCacheSimulator } from "../providers/cache-sim.js";
import { MAX_CACHE_BREAKPOINTS, planPromptCache } from "./index.js";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const base = "You are a meticulous engineering agent. Follow the house rules exactly. ".repeat(60);
const system: SystemBlock[] = [
  { text: base, label: "base" },
  { text: "Recalled memory: the user prefers tabs over spaces.", label: "memory" },
  { text: "Skills: pdf (read PDFs), xlsx (spreadsheets).", label: "skills-index" },
];
const marked = (t: string): Message => userMessage([{ type: "text", text: t, cacheControl: { type: "ephemeral" } }]);

describe("planPromptCache", () => {
  it("moves volatile blocks behind the stable prefix and marks the prefix end", () => {
    const input = deepFreeze({ system, messages: [userMessage("hi")] });
    const plan = planPromptCache(input);
    expect(plan.system.map((b) => b.label)).toEqual(["base", "skills-index", "memory"]);
    expect(plan.system.map((b) => b.cacheControl)).toEqual([undefined, { type: "ephemeral" }, undefined]);
    expect(plan.cacheTail).toBe(true);
    expect(plan.breakpoints).toBe(2);
    expect(plan.stablePrefixTokens).toBeGreaterThan(512);
    expect(planPromptCache(input)).toEqual(plan); // deterministic
    expect(planPromptCache({ system }, { ttl: "1h" }).system[1]?.cacheControl).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(planPromptCache({ system }, { cacheTail: false })).toMatchObject({ cacheTail: false, breakpoints: 1 });
  });

  it("only marks prefixes large enough to cache, counting tool definitions", () => {
    const small: SystemBlock[] = [{ text: "Be brief.", label: "base" }];
    expect(planPromptCache({ system: small })).toMatchObject({ cacheTail: true, breakpoints: 1 });
    expect(planPromptCache({ system: small }).system[0]?.cacheControl).toBeUndefined();
    const tools: ToolSpec[] = Array.from({ length: 12 }, (_, i) => ({
      name: `tool_${i}`,
      description: "Reads and edits files in the workspace. ".repeat(3),
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    }));
    const withTools = planPromptCache({ system: small, tools });
    expect(withTools.system[0]?.cacheControl).toEqual({ type: "ephemeral" });
    expect(withTools.breakpoints).toBe(2);
    expect(planPromptCache({ system }, { minTokens: 1_000_000 }).system.every((b) => !b.cacheControl)).toBe(true);
    // Everything volatile: nothing stable to cache.
    expect(planPromptCache({ system }, { volatileLabels: ["base", "memory", "skills-index"] }).breakpoints).toBe(1);
  });

  it("never exceeds four breakpoints, counting existing markers", () => {
    const threeMarked = [marked("a"), assistantMessage("b"), marked("c"), assistantMessage("d"), marked("e")];
    const p3 = planPromptCache({ system, messages: threeMarked });
    expect(p3.system[1]?.cacheControl).toBeDefined();
    expect(p3).toMatchObject({ cacheTail: false, breakpoints: 4 });

    const sys4: SystemBlock[] = system.map((b, i) => (i === 0 ? { ...b, cacheControl: { type: "ephemeral" } } : b));
    const p4 = planPromptCache({ system: sys4, messages: threeMarked });
    expect(p4).toMatchObject({ cacheTail: false, breakpoints: MAX_CACHE_BREAKPOINTS });
    expect(p4.system.filter((b) => b.cacheControl)).toHaveLength(1);

    // An already-marked last stable block is not marked twice.
    const lastMarked: SystemBlock[] = [{ text: base, label: "base", cacheControl: { type: "ephemeral", ttl: "1h" } }];
    expect(planPromptCache({ system: lastMarked })).toMatchObject({ breakpoints: 2, system: lastMarked });
  });

  it("keeps the cached prefix valid when volatile blocks change (simulated cache)", () => {
    const rules = { text: "House rules: small diffs, tests first. ".repeat(20), label: "rules" };
    const withMemory = (memory: string): SystemBlock[] => [{ text: base, label: "base" }, { text: memory, label: "memory" }, rules];
    const reads = (plan: (s: SystemBlock[]) => { system: SystemBlock[]; cacheTail: boolean }) => {
      const sim = new PromptCacheSimulator(512);
      const usage = ["memory: v1", "memory: v2 (updated)"].map((m) => {
        const p = plan(withMemory(m));
        return sim.usageFor({ model: "m", maxTokens: 10, messages: [userMessage("next question")], ...p }, 5);
      });
      return usage[1]?.cacheReadTokens ?? 0;
    };
    // Naive layout: marker on the last block, memory in the middle → the change invalidates the prefix.
    const naive = reads((s) => ({ system: s.map((b, i) => (i === s.length - 1 ? { ...b, cacheControl: { type: "ephemeral" } } : b)), cacheTail: true }));
    const planned = reads((s) => planPromptCache({ system: s }));
    expect(naive).toBe(0);
    expect(planned).toBeGreaterThan(1000);
  });
});
