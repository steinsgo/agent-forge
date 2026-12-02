import { describe, expect, it } from "vitest";
import { benchmarkMarkdown, runBenchmarks, type ScenarioResult } from "./index.js";

const find = (s: ScenarioResult, variant: string, group?: string) => {
  const v = s.variants.find((x) => x.variant === variant && x.group === group);
  if (!v) throw new Error(`missing variant ${variant} ${group ?? ""}`);
  return v;
};

describe("token-savings benchmark (quick scale)", () => {
  it("shows the expected direction for every technique and renders markdown", async () => {
    const r = await runBenchmarks({ scale: "quick" });
    const byId = Object.fromEntries(r.scenarios.map((s) => [s.id, s]));

    const skills = byId["skills"] as ScenarioResult;
    const eager20 = find(skills, "eager", "20 skills");
    const prog20 = find(skills, "progressive", "20 skills");
    expect(prog20.promptTokens).toBeLessThan(eager20.promptTokens / 2);
    expect(prog20.calls).toBe(eager20.calls + 1);

    const ctx = byId["context"] as ScenarioResult;
    const off = find(ctx, "off");
    for (const p of ["light", "balanced", "aggressive"]) {
      expect(find(ctx, p).promptTokens).toBeLessThan(off.promptTokens);
      expect(find(ctx, p).costUsd).toBeLessThan(off.costUsd);
    }
    expect(find(ctx, "aggressive").peakPromptTokens).toBeLessThan(find(ctx, "balanced").peakPromptTokens);

    const del = byId["delegation"] as ScenarioResult;
    const single = find(del, "single agent");
    const delegated = find(del, "lead + delegated reader");
    expect(Number(delegated.extra["lead peak prompt"])).toBeLessThan(single.peakPromptTokens / 4);
    expect(delegated.promptTokens).toBeLessThan(single.promptTokens);

    const mem = byId["memory"] as ScenarioResult;
    for (const lang of ["English", "中文"]) {
      expect(find(mem, "memory recall (top-5)", lang).promptTokens).toBeLessThan(find(mem, "replay full history", lang).promptTokens / 5);
      expect(find(mem, "memory recall (top-5)", lang).extra["answer in prompt"]).toBe("100%");
    }

    const cache = byId["caching"] as ScenarioResult;
    expect(find(cache, "cache breakpoints (default)").costUsd).toBeLessThan(find(cache, "no caching").costUsd / 2);

    const md = benchmarkMarkdown(r);
    expect(md).toContain("# Token-savings benchmarks");
    expect(md).toContain("| Setup | Variant |");
  });
});
