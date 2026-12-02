import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolInputError } from "../core/tool.js";
import { estimateTokens } from "../tokens/estimate.js";
import { callTool, harness, tempDir, writeSkill } from "./__fixtures__/helpers.js";
import { renderSkillBody } from "./disclosure.js";
import { createSkill } from "./parse.js";
import { SkillRegistry } from "./registry.js";
import { SKILL_TOOL_NAMES, SkillLoadTracker, skillTools } from "./tools.js";

let dir: string;
let registry: SkillRegistry;
beforeEach(async () => {
  dir = await tempDir();
  await writeSkill(dir, "pdf-forms", {
    description: "Fill PDF forms. Use when the user mentions PDF forms.",
    body: "# PDF forms\n\nRead [the field guide](references/fields.md) first.",
    files: { "references/fields.md": "# Fields\n\nName, date, signature." },
  });
  registry = new SkillRegistry().addRoot(dir, { label: "project", precedence: 30 });
  await registry.discover();
  registry.add(createSkill({ name: "xlsx", description: "Build Excel spreadsheets and charts.", body: "Use openpyxl." }));
  registry.add(createSkill({ name: "secret-ops", description: "Disabled operations skill.", body: "hidden" }));
  registry.setEnabled("secret-ops", false);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("skillTools", () => {
  it("exposes the three progressive-disclosure tools", () => {
    const tools = skillTools(registry);
    expect(tools.map((t) => t.spec.name)).toEqual([...SKILL_TOOL_NAMES]);
    for (const t of tools) {
      expect(t.spec.inputSchema.type).toBe("object");
      expect(t.spec.description.length).toBeGreaterThan(20);
    }
  });

  it("load_skill returns L2 once per run and emits skill.load", async () => {
    const tools = skillTools(registry);
    const { ctx, events } = harness("run-1");
    const first = await callTool(tools, "load_skill", { name: "pdf-forms" }, ctx);
    const body = renderSkillBody(registry.get("pdf-forms")!);
    expect(first).toEqual({ content: body });
    expect(first.content).toContain("- references/fields.md");
    expect(events).toEqual([
      expect.objectContaining({ type: "skill.load", skill: "pdf-forms", level: 2, estTokens: estimateTokens(body), runId: "run-1", traceId: "t", agent: "a" }),
    ]);

    const again = await callTool(tools, "load_skill", { name: "pdf-forms" }, ctx);
    expect(again.isError).toBeUndefined();
    expect(again.content).toMatch(/already loaded above/);
    expect(again.content.length).toBeLessThan(body.length);
    expect(events).toHaveLength(1);

    const reloaded = await callTool(tools, "load_skill", { name: "pdf-forms", reload: true }, ctx);
    expect(reloaded.content).toBe(body);
    expect(events).toHaveLength(2);

    // Another run gets the full body again.
    const other = harness("run-2");
    expect((await callTool(tools, "load_skill", { name: "pdf-forms" }, other.ctx)).content).toBe(body);
    expect(other.events).toHaveLength(1);
  });

  it("load_skill resolves names case-insensitively and reports unknown or disabled skills", async () => {
    const tools = skillTools(registry);
    const { ctx, events } = harness();
    expect((await callTool(tools, "load_skill", { name: " XLSX " }, ctx)).content).toContain('<skill name="xlsx">');

    const unknown = await callTool(tools, "load_skill", { name: "pdf-form" }, ctx);
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toMatch(/Unknown skill "pdf-form"\. Closest names: pdf-forms, xlsx\./);
    expect(unknown.content).toMatch(/search_skills/);

    const disabled = await callTool(tools, "load_skill", { name: "secret-ops" }, ctx);
    expect(disabled.isError).toBe(true);
    expect(disabled.content).not.toContain("hidden");
    expect(events).toHaveLength(1);

    await expect(callTool(tools, "load_skill", {}, ctx)).rejects.toBeInstanceOf(ToolInputError);
    await expect(callTool(tools, "load_skill", { name: "xlsx", reload: "yes" }, ctx)).rejects.toThrow(/boolean/);
    const empty = skillTools(new SkillRegistry());
    expect(await callTool(empty, "load_skill", { name: "x" }, ctx)).toEqual({ content: "No skills are available.", isError: true });
  });

  it("read_skill_resource returns L3 text, emits skill.load and rejects bad paths", async () => {
    const tools = skillTools(registry);
    const { ctx, events } = harness();
    const res = await callTool(tools, "read_skill_resource", { name: "pdf-forms", path: "./references/fields.md" }, ctx);
    expect(res).toEqual({ content: "# Fields\n\nName, date, signature." });
    expect(events).toEqual([
      expect.objectContaining({ type: "skill.load", skill: "pdf-forms", level: 3, resource: "references/fields.md", estTokens: estimateTokens(res.content) }),
    ]);

    const traversal = await callTool(tools, "read_skill_resource", { name: "pdf-forms", path: "../../etc/passwd" }, ctx);
    expect(traversal).toEqual({ content: expect.stringMatching(/must not contain/), isError: true });
    const missing = await callTool(tools, "read_skill_resource", { name: "pdf-forms", path: "references/nope.md" }, ctx);
    expect(missing).toEqual({ content: expect.stringMatching(/Available: references\/fields\.md/), isError: true });
    const unknownSkill = await callTool(tools, "read_skill_resource", { name: "nope", path: "a.md" }, ctx);
    expect(unknownSkill.isError).toBe(true);
    expect(events).toHaveLength(1);

    const capped = skillTools(registry, { maxResourceBytes: 8 });
    expect((await callTool(capped, "read_skill_resource", { name: "pdf-forms", path: "references/fields.md" }, ctx)).content).toMatch(
      /^# Fields\n\n\[truncated: showing the first 8 of 32 bytes of references\/fields\.md\]$/,
    );
  });

  it("search_skills ranks visible skills", async () => {
    const tools = skillTools(registry);
    const { ctx } = harness();
    const res = await callTool(tools, "search_skills", { query: "excel chart" }, ctx);
    expect(res.content).toBe("- xlsx: Build Excel spreadsheets and charts.\n(load one with load_skill)");
    expect((await callTool(tools, "search_skills", { query: "operations" }, ctx)).content).toBe('No skills match "operations".');
    const both = await callTool(tools, "search_skills", { query: "pdf forms excel", limit: 1 }, ctx);
    expect(both.content.split("\n")).toHaveLength(2);
    await expect(callTool(tools, "search_skills", { query: "x", limit: "3" }, ctx)).rejects.toBeInstanceOf(ToolInputError);
  });

  it("honours a filter", async () => {
    const tools = skillTools(registry, { filter: (s) => s.name !== "xlsx" });
    const { ctx } = harness();
    expect((await callTool(tools, "load_skill", { name: "xlsx" }, ctx)).isError).toBe(true);
    expect((await callTool(tools, "search_skills", { query: "excel" }, ctx)).content).toMatch(/No skills match/);
  });
});

describe("SkillLoadTracker", () => {
  it("tracks per run and evicts the oldest runs", () => {
    const tracker = new SkillLoadTracker(2);
    tracker.markLoaded("a", "pdf");
    tracker.markLoaded("b", "pdf");
    tracker.markLoaded("b", "xlsx");
    expect(tracker.loaded("b")).toEqual(["pdf", "xlsx"]);
    tracker.markLoaded("c", "pdf");
    expect(tracker.isLoaded("a", "pdf")).toBe(false);
    expect(tracker.isLoaded("b", "pdf")).toBe(true);
    tracker.forgetRun("b");
    expect(tracker.isLoaded("b", "pdf")).toBe(false);
    expect(tracker.isLoaded("c", "pdf")).toBe(true);
  });
});
