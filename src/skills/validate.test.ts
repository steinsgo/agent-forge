import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir, writeSkill } from "./__fixtures__/helpers.js";
import { createSkill, loadSkillDir } from "./parse.js";
import type { Skill } from "./types.js";
import { brokenSkillLinks, hasSkillErrors, validateSkill, validateSkillDir } from "./validate.js";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const GOOD_DESCRIPTION = "Extract tables from PDF files. Use when the user asks for PDF data.";
const skill = (over: Partial<Skill> = {}): Skill => ({
  ...createSkill({ name: "pdf-tables", description: GOOD_DESCRIPTION, body: "# PDF tables\n\nDo the thing." }),
  ...over,
});
const codes = (s: Skill) => validateSkill(s).map((i) => `${i.level}:${i.code}`);

describe("validateSkill", () => {
  it("accepts a well-formed skill", async () => {
    expect(validateSkill(skill())).toEqual([]);
    const loaded = await loadSkillDir(
      await writeSkill(dir, "pdf-tables", { description: GOOD_DESCRIPTION, body: "See [forms](references/forms.md).", files: { "references/forms.md": "x" } }),
    );
    expect(validateSkill(loaded)).toEqual([]);
  });

  it("checks the name format, length, reserved words and directory match", () => {
    expect(codes(skill({ name: "PDF_Tables" }))).toEqual(["error:name-format"]);
    expect(codes(skill({ name: "-pdf" }))).toEqual(["error:name-format"]);
    expect(codes(skill({ name: "pdf--tables" }))).toEqual(["error:name-format"]);
    expect(codes(skill({ name: "a".repeat(65) }))).toEqual(["error:name-too-long"]);
    expect(codes(skill({ name: "" }))).toEqual(["error:name-missing"]);
    expect(codes(skill({ name: "claude-helper" }))).toEqual(["warning:name-reserved"]);
    expect(codes(skill({ dir: "/skills/pdf" }))).toEqual(["warning:name-mismatch"]);
    expect(codes(skill({ dir: "/skills/pdf-tables" }))).toEqual([]);
  });

  it("checks the description", () => {
    expect(codes(skill({ description: "" }))).toEqual(["error:description-missing"]);
    expect(codes(skill({ description: "x".repeat(1025) }))).toEqual(["error:description-too-long"]);
    expect(codes(skill({ description: "Does PDFs." }))).toEqual(["warning:description-too-short"]);
    const [issue] = validateSkill(skill({ description: "Does PDFs." }));
    expect(issue?.message).toMatch(/when to use it/);
  });

  it("checks the body size", () => {
    expect(codes(skill({ body: "  \n" }))).toEqual(["warning:body-empty"]);
    const [issue] = validateSkill(skill({ body: "word ".repeat(30_000) }));
    expect(issue).toMatchObject({ level: "warning", code: "body-too-long" });
    expect(issue?.message).toMatch(/references\//);
  });

  it("flags relative links that do not match a resource", () => {
    const body = [
      "See [forms](references/forms.md), [forms again](./references/forms.md#fields) and ![logo](assets/logo.png).",
      "Scripts live in [scripts](scripts/). Docs: [web](https://example.com/x.md), [mail](mailto:a@b.c), [top](#top).",
      "Missing: [gone](references/missing.md) and [up](../other/SKILL.md) and [spaced](<references/my file.md>).",
      "Inline code is ignored: `[x](nope.md)`.",
      "```md",
      "[also ignored](fenced.md)",
      "```",
      "[ref]: references/ref.md",
      "[gone again](references/missing.md)",
    ].join("\n");
    const resources = ["assets/logo.png", "references/forms.md", "references/my file.md", "scripts/run.py"];
    expect(brokenSkillLinks(body, resources)).toEqual(["references/missing.md", "../other/SKILL.md", "references/ref.md"]);
    const issues = validateSkill(skill({ body, resources }));
    expect(issues.map((i) => i.code)).toEqual(["broken-link", "broken-link", "broken-link"]);
    expect(issues[1]?.message).toMatch(/outside the skill directory/);
    expect(issues.every((i) => i.level === "warning")).toBe(true);
  });

  it("validates directories and reports parse failures as issues", async () => {
    const bad = await writeSkill(dir, "bad", { raw: "no frontmatter here" });
    const result = await validateSkillDir(bad);
    expect(result.skill).toBeUndefined();
    expect(result.issues).toEqual([{ level: "error", code: "parse", message: expect.stringMatching(/missing YAML frontmatter/) }]);
    expect(hasSkillErrors(result.issues)).toBe(true);

    const ok = await validateSkillDir(await writeSkill(dir, "wrong-dir", { name: "other-name", description: GOOD_DESCRIPTION }));
    expect(ok.skill?.name).toBe("other-name");
    expect(ok.issues.map((i) => i.code)).toEqual(["name-mismatch"]);
    expect(hasSkillErrors(ok.issues)).toBe(false);
    await expect(validateSkillDir(join(dir, "missing"))).resolves.toMatchObject({ issues: [{ code: "parse" }] });
  });
});
