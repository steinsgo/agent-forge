import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../tokens/estimate.js";
import { tempDir, writeSkill } from "./__fixtures__/helpers.js";
import { createSkill, loadSkillDir, parseSkillMarkdown } from "./parse.js";
import { SKILL_MAX_RESOURCES, SkillParseError, skillIndexLine } from "./types.js";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const parseError = (text: string): SkillParseError => {
  try {
    parseSkillMarkdown(text, { file: "x/SKILL.md" });
  } catch (err) {
    if (err instanceof SkillParseError) return err;
    throw err;
  }
  throw new Error("expected a SkillParseError");
};

describe("parseSkillMarkdown", () => {
  it("parses frontmatter, normalizes fields and estimates L1/L2 tokens", () => {
    const text = [
      `${String.fromCharCode(0xfeff)}---`, // byte-order mark
      "name: pdf-forms",
      "description: >",
      "  Fill and flatten PDF forms.",
      "  Use when the user mentions PDF forms.",
      "license: MIT",
      "version: 1.2",
      "tags: [pdf, forms, pdf]",
      "allowed-tools: Read, Bash(python scripts/fill.py:*)",
      "metadata:",
      "  author: someone",
      "---",
      "",
      "# PDF forms",
      "",
      "Run `scripts/fill.py`.",
      "",
    ].join("\r\n");
    const s = parseSkillMarkdown(text, { dir: "/skills/pdf-forms", source: "project" });
    expect(s).toMatchObject({
      name: "pdf-forms",
      description: "Fill and flatten PDF forms. Use when the user mentions PDF forms.",
      dir: "/skills/pdf-forms",
      file: join("/skills/pdf-forms", "SKILL.md"),
      source: "project",
      body: "# PDF forms\n\nRun `scripts/fill.py`.",
      tags: ["pdf", "forms"],
      resources: [],
      license: "MIT",
      version: "1.2",
      allowedTools: ["Read", "Bash(python scripts/fill.py:*)"],
    });
    expect(s.frontmatter.metadata).toEqual({ author: "someone" });
    expect(s.tokens).toEqual({ l1: estimateTokens(skillIndexLine(s)), l2: estimateTokens(s.body), l3: 0 });
    expect(s.tokens.l1).toBeGreaterThan(5);
  });

  it("splits space-separated allowed-tools outside parentheses and comma-separated tags", () => {
    const s = parseSkillMarkdown("---\nname: git\ndescription: Git helper for commits.\nallowed-tools: Bash(git add:*) Read\ntags: vcs, git\n---\nbody");
    expect(s.allowedTools).toEqual(["Bash(git add:*)", "Read"]);
    expect(s.tags).toEqual(["vcs", "git"]);
    expect(s.source).toBe("inline");
    expect(s.body).toBe("body");
  });

  it("accepts an empty body and '...' as the closing delimiter", () => {
    const s = parseSkillMarkdown("---\nname: a\ndescription: d\n...\n");
    expect(s.body).toBe("");
    expect(s.tokens.l2).toBe(0);
  });

  it("rejects a missing name or description", () => {
    expect(() => parseSkillMarkdown("---\ndescription: Does things.\n---\nbody")).toThrow(SkillParseError);
    expect(parseError("---\ndescription: Does things.\n---\n").message).toMatch(/x\/SKILL\.md: missing required frontmatter field 'name'/);
    expect(parseError("---\nname: '  '\ndescription: d\n---\n").message).toMatch(/'name'/);
    expect(parseError("---\nname: a\n---\nbody").message).toMatch(/missing required frontmatter field 'description'/);
    expect(parseError("---\nname: a\ndescription:\n---\nbody").message).toMatch(/'description'/);
  });

  it("rejects missing, unterminated or invalid frontmatter with clear messages", () => {
    expect(parseError("# Just markdown\n").message).toMatch(/missing YAML frontmatter/);
    expect(parseError("---\nname: a\ndescription: b\n").message).toMatch(/unterminated YAML frontmatter/);
    const bad = parseError("---\nname: a\ndescription: Use when: things\n---\n");
    expect(bad.message).toMatch(/invalid YAML frontmatter/);
    expect(bad.message).toMatch(/SKILL\.md line 3/);
    expect(bad.message).toMatch(/quote values/);
    expect(bad.file).toBe("x/SKILL.md");
    expect(bad.code).toBe("skill_parse");
    expect(parseError("---\nname: a\nname: b\ndescription: c\n---\n").message).toMatch(/invalid YAML/);
    expect(parseError("---\n- a\n- b\n---\n").message).toMatch(/must be a YAML mapping/);
    expect(parseError("---\n---\nbody").message).toMatch(/must be a YAML mapping/);
  });

  it("rejects wrongly typed known fields", () => {
    expect(parseError("---\nname: [a]\ndescription: d\n---\n").message).toMatch(/'name' must be a string/);
    expect(parseError("---\nname: a\ndescription: d\ntags: {x: 1}\n---\n").message).toMatch(/'tags' must be a string or a list/);
    expect(parseError("---\nname: a\ndescription: d\nallowed-tools: [{x: 1}]\n---\n").message).toMatch(/'allowed-tools'/);
    expect(parseError("---\nname: a\ndescription: d\nmetadata: [1]\n---\n").message).toMatch(/'metadata' must be a mapping/);
  });
});

describe("loadSkillDir", () => {
  it("lists resources recursively, skipping dotfiles and node_modules, and sums text tokens", async () => {
    const outside = join(dir, "outside.md");
    await writeFile(outside, "secret");
    const skillDir = await writeSkill(dir, "pdf-forms", {
      files: {
        "references/forms.md": "# Forms\n\nField reference.",
        "references/deep/more.md": "more",
        "scripts/fill.py": "print('fill')",
        "assets/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]),
        "examples/SKILL.md": "nested markdown is just a resource",
        ".hidden.md": "hidden",
        ".git/config": "x",
        "node_modules/pkg/index.js": "x",
        "__pycache__/fill.cpython.pyc": "x",
      },
    });
    await symlink(join(skillDir, "references/forms.md"), join(skillDir, "forms-link.md"));
    await symlink(outside, join(skillDir, "escape.md"));

    const skill = await loadSkillDir(skillDir, "project");
    expect(skill.name).toBe("pdf-forms");
    expect(skill.source).toBe("project");
    expect(skill.dir).toBe(skillDir);
    expect(skill.resources).toEqual([
      "assets/logo.png",
      "examples/SKILL.md",
      "forms-link.md",
      "references/deep/more.md",
      "references/forms.md",
      "scripts/fill.py",
    ]);
    const textTokens = ["nested markdown is just a resource", "# Forms\n\nField reference.", "more", "# Forms\n\nField reference.", "print('fill')"]
      .map(estimateTokens)
      .reduce((a, b) => a + b, 0);
    expect(skill.tokens.l3).toBe(textTokens);
  });

  it("caps the resource list", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < SKILL_MAX_RESOURCES + 5; i++) files[`refs/f${String(i).padStart(3, "0")}.md`] = "x";
    const skill = await loadSkillDir(await writeSkill(dir, "many", { files }));
    expect(skill.resources).toHaveLength(SKILL_MAX_RESOURCES);
    expect(skill.resources[0]).toBe("refs/f000.md");
  });

  it("throws SkillParseError when SKILL.md is missing or invalid", async () => {
    await mkdir(join(dir, "empty"));
    await expect(loadSkillDir(join(dir, "empty"))).rejects.toThrow(/cannot read SKILL\.md/);
    const broken = await writeSkill(dir, "broken", { raw: "no frontmatter" });
    await expect(loadSkillDir(broken)).rejects.toBeInstanceOf(SkillParseError);
  });
});

describe("createSkill", () => {
  it("builds programmatic skills with token estimates", () => {
    const s = createSkill({ name: "inline", description: "  Inline\nskill. ", body: "\nDo it.\n", tags: ["t"] });
    expect(s).toMatchObject({ name: "inline", description: "Inline skill.", body: "Do it.", source: "programmatic", dir: "", resources: [] });
    expect(s.tokens.l2).toBe(estimateTokens("Do it."));
    expect(s.frontmatter).toEqual({ name: "inline", description: "Inline skill." });
  });
});
