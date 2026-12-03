import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../tokens/estimate.js";
import { tempDir, writeSkill } from "./__fixtures__/helpers.js";
import {
  SKILLS_INDEX_PREAMBLE,
  indexPrompt,
  normalizeSkillResourcePath,
  rankSkills,
  readSkillResource,
  renderSkillBody,
  suggestSkillNames,
} from "./disclosure.js";
import { createSkill, loadSkillDir } from "./parse.js";
import { SkillResourceError, type Skill } from "./types.js";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const filler = (i: number): Skill =>
  createSkill({
    name: `generic-${String(i).padStart(2, "0")}`,
    description: `Generic helper number ${i} for routine chores, formatting and housekeeping. Use when nothing better fits.`,
    body: "x",
  });
const invoice = createSkill({ name: "invoice-parser", description: "Parse invoices: vendor, totals and line items. Use for invoice documents.", body: "x" });
const zh = createSkill({ name: "context-saver", description: "压缩工具输出并节省令牌。当上下文过长时使用。", body: "x" });
const pdf = createSkill({ name: "pdf-forms", description: "Fill PDF documents.", tags: ["acroform"], body: "x" });

describe("indexPrompt (L1)", () => {
  it("lists every skill under a preamble that explains the tools", () => {
    expect(indexPrompt([])).toBe("");
    const text = indexPrompt([pdf, invoice, pdf]);
    expect(text).toBe(
      `${SKILLS_INDEX_PREAMBLE}\n- invoice-parser: ${invoice.description}\n- pdf-forms: Fill PDF documents.`,
    );
    expect(SKILLS_INDEX_PREAMBLE).toMatch(/load_skill/);
    expect(SKILLS_INDEX_PREAMBLE).toMatch(/BEFORE/);
    expect(SKILLS_INDEX_PREAMBLE).toMatch(/read_skill_resource/);
    expect(indexPrompt([pdf], { maxTokens: 10_000, query: "zzz" })).toBe(indexPrompt([pdf]));
  });

  it("keeps the skills most relevant to the query when over budget", () => {
    const skills = [...Array.from({ length: 30 }, (_, i) => filler(i)), invoice, zh];
    const maxTokens = estimateTokens(SKILLS_INDEX_PREAMBLE) + 90;
    const text = indexPrompt(skills, { maxTokens, query: "extract the totals from this invoice" });
    expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
    const lines = text.split("\n").filter((l) => l.startsWith("- ") && l.includes(": ") && !l.includes("`"));
    expect(lines[0]).toBe(`- invoice-parser: ${invoice.description}`);
    // Unranked skills fill the remaining budget in name order.
    expect(lines.map((l) => l.slice(2, l.indexOf(":")))).toEqual(["invoice-parser", "context-saver"]);
    expect(text.endsWith(`\n(+${skills.length - 2} more skills — use search_skills)`)).toBe(true);
  });

  it("ranks CJK queries via character bigrams", () => {
    const skills = [...Array.from({ length: 30 }, (_, i) => filler(i)), invoice, zh];
    const text = indexPrompt(skills, { maxTokens: estimateTokens(SKILLS_INDEX_PREAMBLE) + 60, query: "如何节省令牌？" });
    expect(text).toContain(`- context-saver: ${zh.description}`);
    expect(text).not.toContain("invoice-parser");
    expect(text).toMatch(/\(\+\d+ more skills — use search_skills\)$/);
  });

  it("degrades to the preamble plus a count when nothing fits", () => {
    const text = indexPrompt([pdf, invoice], { maxTokens: 5, query: "pdf" });
    expect(text).toBe(`${SKILLS_INDEX_PREAMBLE}\n(+2 more skills — use search_skills)`);
  });
});

describe("rankSkills / suggestSkillNames", () => {
  it("matches hyphen-split names, descriptions and tags", () => {
    const skills = [pdf, invoice, zh, filler(1)];
    expect(rankSkills("forms", skills, 5).map((s) => s.name)).toEqual(["pdf-forms"]);
    expect(rankSkills("acroform", skills, 5).map((s) => s.name)).toEqual(["pdf-forms"]);
    expect(rankSkills("invoice totals", skills, 5)[0]?.name).toBe("invoice-parser");
    expect(rankSkills("令牌", skills, 5).map((s) => s.name)).toEqual(["context-saver"]);
    expect(rankSkills("", skills, 5)).toEqual([]);
    expect(rankSkills("helper chores", [filler(2), filler(1)], 1).map((s) => s.name)).toEqual(["generic-01"]);
  });

  it("suggests close names for typos", () => {
    const skills = [pdf, invoice, zh, filler(1)];
    expect(suggestSkillNames("pdf-form", skills)[0]).toBe("pdf-forms");
    expect(suggestSkillNames("invoce-parser", skills)[0]).toBe("invoice-parser");
    expect(suggestSkillNames("zzz", skills)).toHaveLength(3);
  });
});

describe("renderSkillBody (L2)", () => {
  it("wraps the body and lists resources", () => {
    const skill: Skill = { ...createSkill({ name: "pdf-forms", description: 'Fill "PDF" forms', body: "# Fill\n\nSteps." }), dir: "/s/pdf-forms", resources: ["references/a.md", "scripts/b.py"] };
    expect(renderSkillBody(skill)).toBe(
      [
        '<skill name="pdf-forms">',
        "# Fill\n\nSteps.",
        "",
        "Resources (relative to /s/pdf-forms; read with read_skill_resource):",
        "- references/a.md",
        "- scripts/b.py",
        "</skill>",
      ].join("\n"),
    );
    expect(renderSkillBody(skill, { resources: false, description: true })).toBe(
      '<skill name="pdf-forms" description="Fill &quot;PDF&quot; forms">\n# Fill\n\nSteps.\n</skill>',
    );
    expect(renderSkillBody(createSkill({ name: "a", description: "b", body: "c" }))).toBe('<skill name="a">\nc\n</skill>');
  });
});

describe("readSkillResource (L3)", () => {
  it("reads listed text resources", async () => {
    const skill = await loadSkillDir(await writeSkill(dir, "pdf", { files: { "references/forms.md": "# Forms\nfields", "data.bin": new Uint8Array([1, 0, 2]) } }));
    expect(await readSkillResource(skill, "references/forms.md")).toBe("# Forms\nfields");
    expect(await readSkillResource(skill, "./references//forms.md")).toBe("# Forms\nfields");
    expect(await readSkillResource(skill, "references\\forms.md")).toBe("# Forms\nfields");
    await expect(readSkillResource(skill, "data.bin")).rejects.toThrow(/binary/);
  });

  it("rejects absolute paths, traversal and unlisted files", async () => {
    await writeFile(join(dir, "secret.txt"), "secret");
    const skill = await loadSkillDir(await writeSkill(dir, "pdf", { files: { "references/forms.md": "x" } }));
    for (const bad of ["../secret.txt", "references/../../secret.txt", "/etc/passwd", join(dir, "secret.txt"), "C:\\secret.txt", "", "a\0b", "."]) {
      await expect(readSkillResource(skill, bad), bad).rejects.toBeInstanceOf(SkillResourceError);
    }
    await expect(readSkillResource(skill, "SKILL.md")).rejects.toThrow(/has no resource "SKILL.md". Available: references\/forms.md/);
    expect(() => normalizeSkillResourcePath("refs/../x")).toThrow(/must not contain/);
    expect(normalizeSkillResourcePath(" ./a/./b.md ")).toBe("a/b.md");
  });

  it("re-checks real paths so symlinks cannot escape the skill directory", async () => {
    await writeFile(join(dir, "secret.txt"), "secret");
    const skillDir = await writeSkill(dir, "pdf");
    await symlink(join(dir, "secret.txt"), join(skillDir, "link.md"));
    const loaded = await loadSkillDir(skillDir);
    expect(loaded.resources).toEqual([]);
    // Even if a stale or hand-built resource list includes the link, reading is refused.
    const tampered: Skill = { ...loaded, resources: ["link.md"] };
    await expect(readSkillResource(tampered, "link.md")).rejects.toThrow(/resolves outside the skill directory/);
    const noDir: Skill = { ...createSkill({ name: "x", description: "y" }), resources: ["a.md"] };
    await expect(readSkillResource(noDir, "a.md")).rejects.toThrow(/no directory/);
  });

  it("never lists or reads secrets files: by name, or through a symlink inside the skill", async () => {
    const skillDir = await writeSkill(dir, "ops", { files: { "guide.md": "how to deploy", ".env": "API_TOKEN=s1", "deploy/server.key": "-----BEGIN PRIVATE KEY----- s2", "prod.tfstate": "{\"secret\": \"s3\"}" } });
    await writeFile(join(skillDir, "deploy", "notes.env.txt"), "fine");
    await symlink(join(skillDir, "deploy", "server.key"), join(skillDir, "key-copy.md"));
    const loaded = await loadSkillDir(skillDir);
    expect(loaded.resources).toEqual(["deploy/notes.env.txt", "guide.md"]);
    // A stale or hand-built list does not help: the reader checks the name and where it leads.
    for (const rel of ["deploy/server.key", "prod.tfstate", "key-copy.md"]) {
      const tampered: Skill = { ...loaded, resources: [rel] };
      await expect(readSkillResource(tampered, rel)).rejects.toThrow(/looks like a secrets file/);
    }
    expect(await readSkillResource(loaded, "guide.md")).toBe("how to deploy");
  });

  it("truncates large files on a character boundary with a notice", async () => {
    const content = `${"a".repeat(9)}é${"b".repeat(100)}`; // é is 2 bytes at offsets 9-10
    const skill = await loadSkillDir(await writeSkill(dir, "big", { files: { "big.md": content } }));
    const text = await readSkillResource(skill, "big.md", { maxBytes: 10 });
    expect(text.startsWith(`${"a".repeat(9)}\n\n[truncated: showing the first 9 of 111 bytes of big.md]`)).toBe(true);
    expect(await readSkillResource(skill, "big.md", { maxBytes: 11 })).toMatch(/^a{9}é\n\n\[truncated: showing the first 11 of 111 bytes/);
    expect(await readSkillResource(skill, "big.md")).toBe(content);
  });
});
