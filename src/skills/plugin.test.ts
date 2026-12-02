import { describe, expect, it } from "vitest";
import type { RunOutcome } from "../core/plugin.js";
import { emptyUsage } from "../core/types.js";
import { estimateTokens } from "../tokens/estimate.js";
import { callTool, harness } from "./__fixtures__/helpers.js";
import { SKILLS_INDEX_PREAMBLE, indexPrompt, renderSkillBody } from "./disclosure.js";
import { createSkill } from "./parse.js";
import { skillsPlugin } from "./plugin.js";
import { SkillRegistry } from "./registry.js";
import { skillTokenReport } from "./report.js";

const makeRegistry = () => {
  const reg = new SkillRegistry();
  reg.add(createSkill({ name: "pdf-forms", description: "Fill PDF forms. Use for PDF form tasks.", body: "PDF body ".repeat(40) }));
  reg.add(createSkill({ name: "xlsx", description: "Build Excel spreadsheets. Use for spreadsheet tasks.", body: "XLSX body ".repeat(60) }));
  reg.add(createSkill({ name: "git-commit", description: "Write commit messages. Use when committing.", body: "GIT body ".repeat(20) }));
  reg.add(createSkill({ name: "old-skill", description: "Disabled legacy skill for old tasks.", body: "OLD" }));
  reg.setEnabled("old-skill", false);
  return reg;
};
const outcome: RunOutcome = { status: "ok", output: "", messages: [], usage: emptyUsage(), costUsd: 0, turns: 1 };

describe("skillsPlugin (progressive)", () => {
  it("contributes the L1 index and the skill tools", async () => {
    const reg = makeRegistry();
    const plugin = skillsPlugin(reg);
    const { run, events } = harness("r", "make a chart in excel");
    const blocks = await plugin.systemBlocks!(run);
    expect(plugin.name).toBe("skills");
    expect(blocks).toEqual([{ label: "skills-index", text: indexPrompt(reg.list()) }]);
    expect(blocks[0]?.text).not.toContain("old-skill");
    expect(plugin.tools!(run).map((t) => t.spec.name)).toEqual(["load_skill", "read_skill_resource", "search_skills"]);
    expect(events).toEqual([]);
  });

  it("truncates the index by relevance to the run's task", async () => {
    const plugin = skillsPlugin(makeRegistry(), { maxIndexTokens: estimateTokens(SKILLS_INDEX_PREAMBLE) + 30 });
    const { run } = harness("r", "make a chart in an excel spreadsheet");
    const [index] = await plugin.systemBlocks!(run);
    expect(index?.text).toContain("- xlsx:");
    expect(index?.text).not.toContain("- pdf-forms:");
    expect(index?.text).toMatch(/\(\+2 more skills — use search_skills\)$/);
  });

  it("preloads bodies, counts them as loaded for the run and forgets them at run end", async () => {
    const reg = makeRegistry();
    const plugin = skillsPlugin(reg, { preload: ["xlsx", "xlsx", "nope"] });
    const { run, ctx, events } = harness("run-9");
    const blocks = await plugin.systemBlocks!(run);
    const body = renderSkillBody(reg.get("xlsx")!);
    expect(blocks.map((b) => b.label)).toEqual(["skills-index", "skills-preload"]);
    expect(blocks[1]?.text).toBe(body);
    expect(events.map((e) => e.type)).toEqual(["skill.load", "log"]);
    expect(events[0]).toMatchObject({ skill: "xlsx", level: 2, estTokens: estimateTokens(body), runId: "run-9" });
    expect(events[1]).toMatchObject({ level: "warn", message: expect.stringContaining('"nope"') });

    const tools = plugin.tools!(run);
    expect((await callTool(tools, "load_skill", { name: "xlsx" }, ctx)).content).toMatch(/already loaded/);
    await plugin.onRunEnd!(run, outcome);
    expect((await callTool(tools, "load_skill", { name: "xlsx" }, ctx)).content).toBe(body);
  });

  it("applies include/exclude (with wildcards) to the index and the tools", async () => {
    const plugin = skillsPlugin(makeRegistry(), { include: ["pdf-*", "xlsx", "git-commit"], exclude: ["git-*"] });
    const { run, ctx } = harness();
    const [index] = await plugin.systemBlocks!(run);
    expect(index?.text).toContain("- pdf-forms:");
    expect(index?.text).toContain("- xlsx:");
    expect(index?.text).not.toContain("git-commit");
    expect((await callTool(plugin.tools!(run), "load_skill", { name: "git-commit" }, ctx)).isError).toBe(true);
  });

  it("returns no blocks when no skill is available", async () => {
    const { run } = harness();
    expect(await skillsPlugin(new SkillRegistry()).systemBlocks!(run)).toEqual([]);
    expect(await skillsPlugin(makeRegistry(), { include: ["none"] }).systemBlocks!(run)).toEqual([]);
    expect(await skillsPlugin(new SkillRegistry(), { mode: "eager" }).systemBlocks!(run)).toEqual([]);
  });
});

describe("skillsPlugin (eager)", () => {
  it("puts every enabled skill body into one block and offers no tools", async () => {
    const reg = makeRegistry();
    const plugin = skillsPlugin(reg, { mode: "eager" });
    const { run } = harness("r", "anything");
    const blocks = await plugin.systemBlocks!(run);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.label).toBe("skills-eager");
    for (const s of reg.list()) expect(blocks[0]?.text).toContain(s.body);
    expect(blocks[0]?.text).toContain('<skill name="xlsx" description="Build Excel spreadsheets. Use for spreadsheet tasks.">');
    expect(blocks[0]?.text).not.toContain("OLD");
    expect(plugin.tools!(run)).toEqual([]);

    // The eager prompt is far larger than the progressive index.
    const [progressive] = await skillsPlugin(reg).systemBlocks!(run);
    expect(estimateTokens(blocks[0]?.text ?? "")).toBeGreaterThan(2 * estimateTokens(progressive?.text ?? ""));
  });
});

describe("skillTokenReport", () => {
  it("reports per-level tokens and baselines over enabled skills", () => {
    const reg = makeRegistry();
    const report = skillTokenReport(reg);
    expect(report.rows.map((r) => [r.name, r.enabled])).toEqual([
      ["git-commit", true],
      ["old-skill", false],
      ["pdf-forms", true],
      ["xlsx", true],
    ]);
    const enabled = reg.list();
    const l1 = enabled.reduce((n, s) => n + s.tokens.l1, 0);
    const l2 = enabled.reduce((n, s) => n + s.tokens.l2, 0);
    expect(report.rows[0]).toEqual({ name: "git-commit", source: "programmatic", enabled: true, ...reg.get("git-commit")!.tokens });
    expect(report.totals).toEqual({
      skills: 4,
      enabled: 3,
      l1,
      l2,
      l3: 0,
      progressiveBaseline: l1,
      eagerBaseline: l2,
      savingsPct: Math.round((1 - l1 / l2) * 1000) / 10,
    });
    expect(report.totals.savingsPct).toBeGreaterThan(50);
  });

  it("accepts plain skill arrays and handles empty input", () => {
    const skills = makeRegistry().list({ includeDisabled: true });
    expect(skillTokenReport(skills).totals.enabled).toBe(4);
    expect(skillTokenReport(skills, { isEnabled: (n) => n === "xlsx" }).totals.enabled).toBe(1);
    expect(skillTokenReport([]).totals).toMatchObject({ skills: 0, progressiveBaseline: 0, eagerBaseline: 0, savingsPct: 0 });
  });
});

describe("autoPreload", () => {
  it("preloads only a clearly best-matching skill", async () => {
    const { SkillRegistry, createSkill, skillsPlugin } = await import("./index.js");
    const { EventBus } = await import("../core/events.js");
    const reg = new SkillRegistry();
    reg.add(createSkill({ name: "commit-message", description: "Write git commit messages from a diff. Use when asked for a commit message.", body: "COMMIT BODY" }));
    reg.add(createSkill({ name: "code-review", description: "Review code changes for bugs. Use when asked to review a diff.", body: "REVIEW BODY" }));
    const runFor = (task: string) => ({
      traceId: "t", runId: `r-${task.length}`, agent: "a", task, model: "m",
      events: new EventBus().withContext({}),
    });
    const plugin = skillsPlugin(reg, { autoPreload: true });
    const clear = await plugin.systemBlocks!(runFor("Please write a commit message for my staged changes"));
    expect(clear.find((b) => b.label === "skills-preload")?.text).toContain("COMMIT BODY");
    const vague = await plugin.systemBlocks!(runFor("What is the weather like?"));
    expect(vague.find((b) => b.label === "skills-preload")).toBeUndefined();
    const off = await skillsPlugin(reg).systemBlocks!(runFor("Please write a commit message for my staged changes"));
    expect(off.find((b) => b.label === "skills-preload")).toBeUndefined();
  });
});
