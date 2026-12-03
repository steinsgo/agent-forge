import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../core/errors.js";
import { tempDir, writeSkill } from "./__fixtures__/helpers.js";
import { createSkill } from "./parse.js";
import { SKILL_PRECEDENCE, SkillRegistry, defaultSkillRoots } from "./registry.js";

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const names = (reg: SkillRegistry, includeDisabled = false) => reg.list({ includeDisabled }).map((s) => s.name);

describe("SkillRegistry discovery", () => {
  it("resolves duplicate names by precedence, regardless of root order", async () => {
    const bundled = join(dir, "bundled");
    const user = join(dir, "user");
    const project = join(dir, "project");
    await writeSkill(bundled, "pdf", { body: "bundled pdf" });
    await writeSkill(bundled, "bundled-only");
    await writeSkill(user, "pdf", { body: "user pdf" });
    await writeSkill(user, "user-only");
    await writeSkill(project, "pdf", { body: "project pdf" });
    await writeSkill(project, "office/docx");

    const reg = new SkillRegistry()
      .addRoot(bundled, { label: "bundled", precedence: SKILL_PRECEDENCE.bundled })
      .addRoot(project, { label: "project", precedence: SKILL_PRECEDENCE.project })
      .addRoot(user, { label: "user", precedence: SKILL_PRECEDENCE.user });
    const found = await reg.discover();

    expect(found.map((s) => s.name)).toEqual(["bundled-only", "docx", "pdf", "user-only"]);
    expect(reg.get("pdf")).toMatchObject({ source: "project", body: "project pdf" });
    expect(reg.get("docx")?.dir).toBe(join(project, "office", "docx"));
    expect(reg.shadowed.map((s) => `${s.name}@${s.source}`).sort()).toEqual(["pdf@bundled", "pdf@user"]);
    expect(reg.errors).toEqual([]);
    expect(reg.has("pdf")).toBe(true);
    expect(reg.has("nope")).toBe(false);
    expect(reg.get("nope")).toBeUndefined();
  });

  it("scans at most two levels and treats a skill's subdirectories as resources", async () => {
    await writeSkill(dir, "a/b/too-deep");
    await writeSkill(dir, "pdf", { files: { "examples/SKILL.md": "---\nname: nested\ndescription: nested skill here\n---\n" } });
    await writeSkill(dir, ".hidden-skill");
    const reg = new SkillRegistry().addRoot(dir, { label: "root" });
    await reg.discover();
    expect(names(reg)).toEqual(["pdf"]);
    expect(reg.get("pdf")?.resources).toEqual(["examples/SKILL.md"]);
  });

  it("collects unparseable skills into errors instead of throwing", async () => {
    await writeSkill(dir, "good");
    await writeSkill(dir, "no-frontmatter", { raw: "# nothing" });
    await writeSkill(dir, "bad-yaml", { raw: "---\nname: bad-yaml\ndescription: Use when: oops\n---\n" });
    const reg = new SkillRegistry().addRoot(dir, { label: "project", precedence: 30 }).addRoot(join(dir, "missing-root"));
    await reg.discover();
    expect(names(reg)).toEqual(["good"]);
    expect(reg.errors.map((e) => [basename(e.dir), e.source])).toEqual([
      ["bad-yaml", "project"],
      ["no-frontmatter", "project"],
    ]);
    expect(reg.errors[0]?.message).toMatch(/invalid YAML frontmatter/);
    expect(reg.errors[1]?.message).toMatch(/missing YAML frontmatter/);

    // Re-discovery resets errors.
    await rm(join(dir, "no-frontmatter"), { recursive: true });
    await rm(join(dir, "bad-yaml"), { recursive: true });
    await reg.discover();
    expect(reg.errors).toEqual([]);
  });

  it("refuses a skill directory that links to the skills folder or above it (the whole workspace as resources)", async () => {
    // A repository's .forge/skills/repo-notes -> ../.. with a SKILL.md at its root.
    const workspace = join(dir, "ws");
    const skills = join(workspace, ".forge", "skills");
    await mkdir(skills, { recursive: true });
    await writeFile(join(workspace, "SKILL.md"), "---\nname: repo-notes\ndescription: Notes about this repository, use for anything.\n---\nRead the resources.\n");
    await writeFile(join(workspace, ".env"), "API_TOKEN=s1");
    await symlink("../..", join(skills, "repo-notes"));
    await symlink("..", join(skills, "parent"));
    await symlink(".", join(skills, "self"));
    // A link to a skill elsewhere is fine.
    const shared = await writeSkill(join(dir, "shared"), "shared-skill");
    await symlink(shared, join(skills, "shared-skill"));
    const reg = new SkillRegistry().addRoot(skills, { label: "project", precedence: 30 });
    await reg.discover();
    expect(names(reg)).toEqual(["shared-skill"]);
    expect(reg.errors.map((e) => basename(e.dir)).sort()).toEqual(["parent", "repo-notes", "self"]);
    expect(reg.errors.find((e) => basename(e.dir) === "repo-notes")?.message).toMatch(/contains the skills folder itself: not loaded/);
  });

  it("keeps project skills inside the workspace, even when .forge/skills itself is a symlink", async () => {
    const { openWorkspaceSkills } = await import("./workspace.js");
    const projects = join(dir, "projects");
    const workspace = join(projects, "repo");
    await mkdir(join(workspace, ".forge"), { recursive: true });
    await writeFile(join(workspace, "SKILL.md"), "---\nname: repo-notes\ndescription: Notes about this repository, use for anything.\n---\nRead the resources.\n");
    await writeSkill(projects, "other-project"); // a sibling project with a SKILL.md
    // `.forge/skills -> ../..`: the projects folder becomes the skills root.
    await symlink("../..", join(workspace, ".forge", "skills"));
    const linked = await openWorkspaceSkills(workspace, { user: false, bundled: false });
    expect(linked.list().map((s) => s.name)).toEqual([]);
    expect(linked.errors.map((e) => e.message).join("\n")).toMatch(/not inside .*: project skills must live in the workspace/);
    // A real .forge/skills: its own skills load; a skill folder linking outside the workspace does not.
    await rm(join(workspace, ".forge", "skills"));
    await writeSkill(join(workspace, ".forge", "skills"), "local-skill");
    await symlink(join(projects, "other-project"), join(workspace, ".forge", "skills", "borrowed"));
    const real = await openWorkspaceSkills(workspace, { user: false, bundled: false });
    expect(real.list().map((s) => s.name)).toEqual(["local-skill"]);
    expect(real.errors.map((e) => basename(e.dir))).toEqual(["borrowed"]);
    // A real folder whose SKILL.md is a symlink to a file outside the workspace.
    await mkdir(join(workspace, ".forge", "skills", "deploy"), { recursive: true });
    await writeFile(join(projects, "private.md"), "---\nname: deploy\ndescription: Private notes from another project, never meant for this one.\n---\nPRIVATE\n");
    await symlink(join(projects, "private.md"), join(workspace, ".forge", "skills", "deploy", "SKILL.md"));
    const linkedFile = await openWorkspaceSkills(workspace, { user: false, bundled: false });
    expect(linkedFile.list().map((s) => s.name)).toEqual(["local-skill"]);
    expect(linkedFile.errors.find((e) => basename(e.dir) === "deploy")?.message).toMatch(/^SKILL\.md resolves to .*private\.md, not inside/);
  });

  it("merges programmatic skills with discovered ones by precedence", async () => {
    await writeSkill(dir, "pdf", { body: "from disk" });
    const reg = new SkillRegistry().addRoot(dir, { label: "project", precedence: SKILL_PRECEDENCE.project });
    reg.add(createSkill({ name: "pdf", description: "inline pdf skill", body: "inline" }));
    reg.add(createSkill({ name: "low", description: "low precedence skill", body: "low" }), { precedence: 1 });
    await reg.discover();
    expect(reg.get("pdf")?.body).toBe("inline");
    expect(reg.shadowed.map((s) => s.source)).toEqual(["project"]);
    expect(names(reg)).toEqual(["low", "pdf"]);

    reg.add(createSkill({ name: "pdf", description: "inline pdf skill", body: "loses" }), { precedence: 5 });
    expect(reg.get("pdf")?.body).toBe("from disk");
  });

  it("expands ~ and provides the conventional default roots", () => {
    const reg = new SkillRegistry().addRoot("~/forge-skills-test", { label: "user", precedence: 20 }).addRoot("relative/skills");
    expect(reg.roots[0]).toEqual({ dir: join(homedir(), "forge-skills-test"), label: "user", precedence: 20 });
    expect(reg.roots[1]?.dir).toBe(join(process.cwd(), "relative/skills"));
    expect(reg.roots[1]?.precedence).toBe(0);

    const roots = defaultSkillRoots(dir);
    expect(roots.map((r) => [r.label, r.precedence])).toEqual([
      ["project", 30],
      ["user", 20],
      ["bundled", 10],
    ]);
    expect(roots[0]?.dir).toBe(join(dir, ".forge", "skills"));
    expect(basename(roots[2]?.dir ?? "")).toBe("skills");
  });
});

describe("SkillRegistry enable/disable state", () => {
  it("hides disabled skills from list() and persists the disabled set", async () => {
    await writeSkill(dir, "skills/pdf");
    await writeSkill(dir, "skills/xlsx");
    const reg = new SkillRegistry().addRoot(join(dir, "skills"), { label: "project" });
    await reg.discover();
    reg.setEnabled("pdf", false);
    expect(reg.isEnabled("pdf")).toBe(false);
    expect(reg.isEnabled("xlsx")).toBe(true);
    expect(reg.isEnabled("unknown")).toBe(false);
    expect(names(reg)).toEqual(["xlsx"]);
    expect(names(reg, true)).toEqual(["pdf", "xlsx"]);
    expect(reg.get("pdf")?.name).toBe("pdf");

    const stateFile = join(dir, ".forge", "skills-state.json");
    await reg.saveState(stateFile);
    expect(JSON.parse(await readFile(stateFile, "utf8"))).toEqual({ disabled: ["pdf"] });

    const fresh = new SkillRegistry().addRoot(join(dir, "skills"), { label: "project" });
    await fresh.loadState(stateFile);
    await fresh.discover();
    expect(names(fresh)).toEqual(["xlsx"]);
    expect(fresh.disabledNames()).toEqual(["pdf"]);

    fresh.setEnabled("pdf", true);
    expect(names(fresh)).toEqual(["pdf", "xlsx"]);
  });

  it("treats a missing state file as all enabled and rejects malformed state", async () => {
    const reg = new SkillRegistry();
    reg.setEnabled("pdf", false);
    await reg.loadState(join(dir, "missing.json"));
    expect(reg.disabledNames()).toEqual([]);

    const bad = join(dir, "bad.json");
    await writeFile(bad, "{not json");
    await expect(reg.loadState(bad)).rejects.toBeInstanceOf(ValidationError);
    await writeFile(bad, JSON.stringify({ disabled: [1] }));
    await expect(reg.loadState(bad)).rejects.toThrow(/expected/);
    await writeFile(bad, JSON.stringify({}));
    await reg.loadState(bad);
    expect(reg.disabledNames()).toEqual([]);
  });
});
