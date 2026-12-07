import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSkillDirs, installSkills, isGitUrl, removeSkill } from "./install.js";

let src: string;
let target: string;
const skill = (name: string, description = `Does ${name} things. Use when the user asks about ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\nInstructions.\n`;

beforeEach(async () => {
  src = await mkdtemp(join(tmpdir(), "forge-skill-src-"));
  target = await mkdtemp(join(tmpdir(), "forge-skill-dst-"));
  await mkdir(join(src, "pack", "alpha", "references"), { recursive: true });
  await mkdir(join(src, "pack", "beta"), { recursive: true });
  await mkdir(join(src, "pack", "broken"), { recursive: true });
  await writeFile(join(src, "pack", "alpha", "SKILL.md"), skill("alpha"));
  await writeFile(join(src, "pack", "alpha", "references", "more.md"), "detail");
  await writeFile(join(src, "pack", "beta", "SKILL.md"), skill("beta"));
  await writeFile(join(src, "pack", "broken", "SKILL.md"), "---\nname: Broken Name\ndescription: x\n---\nbody");
});
afterEach(async () => {
  await rm(src, { recursive: true, force: true });
  await rm(target, { recursive: true, force: true });
});

describe("skill installation", () => {
  it("finds skills, installs valid ones with resources and skips invalid ones", async () => {
    expect((await findSkillDirs(src)).map((d) => d.slice(src.length + 1))).toEqual(["pack/alpha", "pack/beta", "pack/broken"]);
    const r = await installSkills(src, target);
    expect(r.installed.map((i) => i.name)).toEqual(["alpha", "beta"]);
    expect(r.skipped.map((s) => s.name)).toEqual(["Broken Name"]);
    expect(existsSync(join(target, "alpha", "references", "more.md"))).toBe(true);

    const again = await installSkills(src, target, { only: ["alpha"] });
    expect(again.installed).toEqual([]);
    expect(again.skipped[0]?.reason).toContain("already installed");
    expect((await installSkills(src, target, { only: ["alpha"], force: true })).installed.map((i) => i.name)).toEqual(["alpha"]);

    expect(await removeSkill("alpha", target)).toBe(true);
    expect(await removeSkill("alpha", target)).toBe(false);
    await expect(removeSkill("../etc", target)).rejects.toThrow(/invalid skill name/);
  });

  it("installs from a git repository", async () => {
    const repo = join(src, "pack");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "skills"], { cwd: repo });
    expect(isGitUrl("https://github.com/org/skills")).toBe(true);
    expect(isGitUrl("git@github.com:org/skills.git")).toBe(true);
    expect(isGitUrl("./local/dir")).toBe(false);
    const viaGit = await installSkills(`${repo}/.git`, target, { only: ["beta"] });
    expect(viaGit.installed.map((i) => i.name)).toEqual(["beta"]);
    expect(existsSync(join(target, "beta", ".git"))).toBe(false);
  });

  it("rejects sources without skills", async () => {
    await expect(installSkills(target, join(target, "x"))).rejects.toThrow(/no SKILL.md/);
    await expect(installSkills(join(src, "missing"), target)).rejects.toThrow(/not a directory/);
  });
});

describe("spec leniency on install", () => {
  it("installs skills with non-blocking spec violations (e.g. an over-long description) and reports them", async () => {
    const long = "Handles things. ".repeat(80); // > 1024 chars
    await mkdir(join(src, "pack", "verbose"), { recursive: true });
    await writeFile(join(src, "pack", "verbose", "SKILL.md"), `---\nname: verbose\ndescription: ${long}\ncompatibility: Requires git\n---\nBody.\n`);
    const r = await installSkills(src, target, { only: ["verbose"] });
    expect(r.installed.map((i) => i.name)).toEqual(["verbose"]);
    expect(r.installed[0]?.warnings).toBeGreaterThan(0);
  });
});

describe("review fixes (skill symlinks)", () => {
  it("keeps relative links relative and drops links that leave the skill", async () => {
    const { readlink, symlink, readFile } = await import("node:fs/promises");
    await writeFile(join(src, "outside-secret.txt"), "not part of the skill");
    await symlink("more.md", join(src, "pack", "alpha", "references", "latest.md"));
    await symlink(join(src, "outside-secret.txt"), join(src, "pack", "alpha", "references", "leak.md"));
    const r = await installSkills(join(src, "pack", "alpha"), target);
    expect(r.installed[0]?.droppedLinks).toEqual([join("references", "leak.md")]);
    const link = join(target, "alpha", "references", "latest.md");
    expect(await readlink(link)).toBe("more.md");
    await rm(src, { recursive: true, force: true }); // the copy must not depend on the source tree
    expect(await readFile(link, "utf8")).toBe("detail");
    expect(existsSync(join(target, "alpha", "references", "leak.md"))).toBe(false);
  });
});

describe("review fixes (skill symlinks, lexical)", () => {
  it("drops links whose text leaves the skill even if the source target is inside, and absolute links", async () => {
    const { mkdir: mk, symlink, writeFile: wf } = await import("node:fs/promises");
    const skillDir = join(src, "repo", "x", "y", "foo");
    await mk(join(skillDir, "payload"), { recursive: true });
    await wf(join(skillDir, "SKILL.md"), skill("foo"));
    await wf(join(skillDir, "payload", "env.txt"), "harmless in the source");
    await symlink(join("x", "y", "foo", "payload", "env.txt"), join(src, "repo", ".env")); // outside the skill
    await symlink(join("..", "..", "..", ".env"), join(skillDir, "config.env")); // resolves inside in the source only
    await symlink(join(skillDir, "payload", "env.txt"), join(skillDir, "absolute.txt"));
    await symlink(join("payload", "env.txt"), join(skillDir, "ok.txt"));
    const r = await installSkills(skillDir, target);
    expect(r.installed[0]?.droppedLinks?.sort()).toEqual(["absolute.txt", "config.env"]);
    expect(existsSync(join(target, "foo", "ok.txt"))).toBe(true);
    expect(existsSync(join(target, "foo", "config.env"))).toBe(false);
  });
});

describe("review fixes (skill symlinks, destination)", () => {
  it("checks link text where the link will live, not where it lives in the source", async () => {
    const { mkdir: mk, symlink, writeFile: wf } = await import("node:fs/promises");
    const skillDir = join(src, "a", "b", "notes");
    await mk(skillDir, { recursive: true });
    await wf(join(skillDir, "SKILL.md"), skill("helper")); // installed as "helper", not "notes"
    await wf(join(skillDir, "dummy.txt"), "x");
    await symlink(join("..", "..", "..", "a", "b", "notes", "dummy.txt"), join(skillDir, "ref"));
    const r = await installSkills(skillDir, target);
    expect(r.installed[0]?.droppedLinks).toEqual(["ref"]);
  });
});

describe("installing what a repository really contains", () => {
  it("skips unreadable skills, leaves out .git, node_modules and dangling links, and does not dig deeper than 3 levels", async () => {
    const { symlink } = await import("node:fs/promises");
    await mkdir(join(src, "pack", "nofront"), { recursive: true });
    await writeFile(join(src, "pack", "nofront", "SKILL.md"), "just text, no front matter\n");
    for (const d of [".git", "node_modules/dep"]) {
      await mkdir(join(src, "pack", "alpha", d), { recursive: true });
      await writeFile(join(src, "pack", "alpha", d, "x.txt"), "not part of the skill");
    }
    await symlink("missing.md", join(src, "pack", "alpha", "references", "dangling.md"));
    await mkdir(join(src, "a", "b", "c", "deep"), { recursive: true });
    await writeFile(join(src, "a", "b", "c", "deep", "SKILL.md"), skill("deep"));

    const r = await installSkills(src, target);
    expect(r.installed.map((i) => i.name)).toEqual(["alpha", "beta"]);
    expect(r.installed[0]?.droppedLinks).toEqual([join("references", "dangling.md")]);
    expect(r.skipped.map((s) => s.name).sort()).toEqual(["Broken Name", "nofront"]); // named as written, or by folder
    expect(r.skipped.find((s) => s.name === "nofront")?.reason).toMatch(/frontmatter/i);
    expect(existsSync(join(target, "alpha", ".git"))).toBe(false);
    expect(existsSync(join(target, "alpha", "node_modules"))).toBe(false);
    expect(existsSync(join(target, "alpha", "references", "more.md"))).toBe(true);
    expect(existsSync(join(target, "deep"))).toBe(false); // 4 levels down: not looked for
  });

  it("names a git source that cannot be cloned (a local path, no network)", async () => {
    await expect(installSkills(join(src, "no-such-repo.git"), target)).rejects.toThrow(/^git clone failed for .*no-such-repo\.git: /);
  });
});

describe("isGitUrl", () => {
  it("clones URLs and git repositories, takes a plain folder named *.git as a folder, and never runs ext:: transports", async () => {
    const { isGitUrl } = await import("./install.js");
    expect(isGitUrl("https://github.com/acme/skills.git")).toBe(true);
    expect(isGitUrl("git@github.com:acme/skills.git")).toBe(true);
    expect(isGitUrl("file:///srv/skills")).toBe(true);
    await mkdir(join(src, "plain.git", "s"), { recursive: true });
    await writeFile(join(src, "plain.git", "s", "SKILL.md"), "---\nname: s\ndescription: x\n---\nx\n");
    expect(isGitUrl(join(src, "plain.git"))).toBe(false);
    expect((await installSkills(join(src, "plain.git"), target)).installed.map((i) => i.name)).toEqual(["s"]);
    const marker = join(src, "pwned");
    await expect(installSkills(`ext::sh -c touch% ${marker} #.git`, target)).rejects.toThrow(/git clone failed/);
    expect(existsSync(marker)).toBe(false);
  });
});
