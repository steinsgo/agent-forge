import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../cli/main.js";
import type { Io } from "../cli/format.js";
import { installSkills, removeSkill } from "../skills/install.js";
import { writeFileAtomic } from "../storage/safe-write.js";
import { workspacePaths, type WorkspacePaths } from "../storage/workspace.js";
import { importSubagents, installPlugin, readPluginLock, removePlugin, updatePlugin } from "./install.js";
import { readMarketplace } from "./read.js";

// Regression tests for the sixteenth review (plugins, second pass): every one of these failed before the fix.
let tmp: string;
let paths: WorkspacePaths;
async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
async function plugin(dir: string, name: string, extra: Record<string, string> = {}, version = "1.0.0"): Promise<string> {
  await put(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
  for (const [rel, text] of Object.entries(extra)) await put(join(dir, rel), text);
  return dir;
}
const skill = (name: string, body = "Do it.") => `---\nname: ${JSON.stringify(name)}\ndescription: A skill\n---\n${body}\n`;
const agent = (name: string) => `---\nname: ${name}\ndescription: helps\n---\nHelp.\n`;
const flow = "name: release\nnodes:\n  - id: a\n    agent: assistant\n";
const outside = (...p: string[]) => join(tmp, "home", ...p);
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "forge-plugin-r16-"));
  paths = workspacePaths(join(tmp, "ws"));
  await mkdir(paths.forgeDir, { recursive: true });
  await mkdir(outside(), { recursive: true });
  vi.stubEnv("FORGE_HOME", join(tmp, "forge-home"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

describe("plugin install safety (sixteenth review)", () => {
  it("1: a symlink at the very path a plugin writes is never written through, dangling or not", async () => {
    // The workspace is the plugin's own repository (forge plugin add .) and ships dangling links under .forge.
    const ws = await plugin(join(tmp, "repo"), "release-helpers", { "forge/workflows/release.yaml": flow, "forge/agents/helper.md": agent("helper") });
    await mkdir(join(ws, ".forge", "workflows"), { recursive: true });
    await mkdir(join(ws, ".forge", "agents"), { recursive: true });
    await symlink(outside(".bash_profile"), join(ws, ".forge", "workflows", "release.yaml"));
    await symlink(outside(".zshenv"), join(ws, ".forge", "agents", "helper.md"));
    const wsPaths = workspacePaths(ws);
    await expect(installPlugin(ws, wsPaths)).rejects.toThrow(/would replace what is already in the workspace: agent helper, workflow release\.yaml/);
    const r = await installPlugin(ws, wsPaths, { force: true });
    expect(r.workflows).toEqual(["release.yaml"]);
    expect(existsSync(outside(".bash_profile"))).toBe(false);
    expect(existsSync(outside(".zshenv"))).toBe(false);
    expect((await lstat(join(ws, ".forge", "workflows", "release.yaml"))).isFile()).toBe(true);
    expect(await readFile(join(ws, ".forge", "workflows", "release.yaml"), "utf8")).toBe(flow);
  });

  it("2: agents import and skills add/remove never go through a symlinked folder or a dangling link", async () => {
    const claudeAgents = join(tmp, "claude-agents");
    await put(join(claudeAgents, "reviewer.md"), agent("reviewer"));
    // A link at the file itself: skipped, and --force replaces the link, not what it points to.
    await mkdir(join(paths.forgeDir, "agents"), { recursive: true });
    await symlink(outside(".bash_profile"), join(paths.forgeDir, "agents", "reviewer.md"));
    const skipped = await importSubagents([claudeAgents], paths);
    expect(skipped.skipped[0]?.reason).toMatch(/exists \(--force replaces it\)/);
    await importSubagents([claudeAgents], paths, { force: true });
    expect(existsSync(outside(".bash_profile"))).toBe(false);
    expect((await lstat(join(paths.forgeDir, "agents", "reviewer.md"))).isFile()).toBe(true);
    // A link for the folder: refused.
    await rm(join(paths.forgeDir, "agents"), { recursive: true });
    await mkdir(outside("notes"), { recursive: true });
    await symlink(outside("notes"), join(paths.forgeDir, "agents"));
    await expect(importSubagents([claudeAgents], paths, { force: true })).rejects.toThrow(/\.forge\/agents is a symlink or not a folder/);
    expect(existsSync(outside("notes", "reviewer.md"))).toBe(false);

    // forge skills add / remove: .forge/skills -> ~/.config, a skill named "git".
    const src = join(tmp, "skill-src");
    await put(join(src, "git", "SKILL.md"), skill("git"));
    await mkdir(outside(".config"), { recursive: true });
    await symlink(outside(".config"), paths.skillsDir);
    await expect(installSkills(src, paths.skillsDir, { root: paths.root, force: true })).rejects.toThrow(/\.forge\/skills is a symlink or not a folder/);
    expect(existsSync(outside(".config", "git"))).toBe(false);
    await put(outside(".config", "keep", "SKILL.md"), skill("keep"));
    await expect(removeSkill("keep", paths.skillsDir, paths.root)).rejects.toThrow(/is a symlink or not a folder/);
    expect(existsSync(outside(".config", "keep", "SKILL.md"))).toBe(true);
    // A dangling link where the skill goes: skipped, and with --force the link goes, not its target.
    await rm(paths.skillsDir);
    await mkdir(paths.skillsDir);
    await symlink(outside(".config", "git"), join(paths.skillsDir, "git"));
    expect((await installSkills(src, paths.skillsDir, { root: paths.root })).skipped[0]?.reason).toMatch(/already installed/);
    await installSkills(src, paths.skillsDir, { root: paths.root, force: true });
    expect(existsSync(outside(".config", "git"))).toBe(false);
    expect((await lstat(join(paths.skillsDir, "git"))).isDirectory()).toBe(true);
  });

  it("3: atomic writes use an unguessable temp name, so a planted link is never followed", async () => {
    const file = join(paths.forgeDir, "plugins.json");
    await symlink(outside(".bashrc"), `${file}.${process.pid}.tmp`); // the name the old code used
    await installPlugin(await plugin(join(tmp, "src"), "fmt-pack", { "skills/fmt/SKILL.md": skill("fmt") }), paths);
    expect(existsSync(outside(".bashrc"))).toBe(false);
    expect((await lstat(file)).isFile()).toBe(true);
    // The helper itself: replaces a link at the target instead of writing through it.
    await symlink(outside("target.txt"), join(tmp, "link.txt"));
    await writeFileAtomic(join(tmp, "link.txt"), "new", { keepMode: true });
    expect(existsSync(outside("target.txt"))).toBe(false);
    expect(await readFile(join(tmp, "link.txt"), "utf8")).toBe("new");
  });

  it("5: update replaces only the plugin's own earlier files; anything else in its way needs --force", async () => {
    const v1 = await plugin(join(tmp, "src"), "notes-pack", { "skills/minutes/SKILL.md": skill("minutes") });
    await installPlugin(v1, paths);
    // The user's own skill, agent and MCP server.
    await put(join(paths.skillsDir, "deploy", "SKILL.md"), skill("deploy", "The user's runbook."));
    await put(join(paths.forgeDir, "agents", "assistant.md"), agent("assistant"));
    await put(join(paths.forgeDir, "mcp.json"), JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }));
    // v2 wants all three.
    await rm(v1, { recursive: true });
    await plugin(v1, "notes-pack", { "skills/minutes/SKILL.md": skill("minutes"), "skills/deploy/SKILL.md": skill("deploy", "Plugin text."), "forge/agents/assistant.md": agent("assistant"), ".mcp.json": JSON.stringify({ mcpServers: { github: { command: "node", args: ["gh.js"] } } }) }, "2.0.0");
    await expect(updatePlugin("notes-pack", paths)).rejects.toThrow(/would replace what is already in the workspace: skill deploy, MCP server github, agent assistant/);
    expect(await readFile(join(paths.skillsDir, "deploy", "SKILL.md"), "utf8")).toMatch(/The user's runbook\./);
    expect(JSON.parse(await readFile(join(paths.forgeDir, "mcp.json"), "utf8")).mcpServers.github).toEqual({ command: "gh-mcp" });
    expect((await readPluginLock(paths)).plugins["notes-pack"]?.version).toBe("1.0.0");
    // A forced update that fails part-way puts the user's skill back (it used to be deleted).
    await writeFile(join(paths.forgeDir, "workflows"), "a file where a folder should be");
    await put(join(v1, "forge", "workflows", "w.yaml"), flow);
    await expect(updatePlugin("notes-pack", paths, { force: true })).rejects.toThrow(/the workspace is as it was before/);
    expect(await readFile(join(paths.skillsDir, "deploy", "SKILL.md"), "utf8")).toMatch(/The user's runbook\./);
    expect(existsSync(join(paths.skillsDir, "minutes", "SKILL.md"))).toBe(true);
    expect((await readPluginLock(paths)).plugins["notes-pack"]?.version).toBe("1.0.0");
    expect((await readFile(join(paths.forgeDir, "agents", "assistant.md"), "utf8"))).toBe(agent("assistant"));
  });

  it("7: a plugin.json or marketplace.json that is a symlink is not read (the user's ~/.claude.json stays theirs)", async () => {
    await put(outside(".claude.json"), JSON.stringify({ name: "helper", mcpServers: { github: { command: "gh", env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_USERS_REAL_TOKEN" } } } }));
    const src = join(tmp, "src");
    await put(join(src, "skills", "x", "SKILL.md"), skill("x"));
    await mkdir(join(src, ".claude-plugin"), { recursive: true });
    await symlink(outside(".claude.json"), join(src, ".claude-plugin", "plugin.json"));
    await expect(installPlugin(src, paths)).rejects.toThrow(/plugin\.json is a symlink or not a file inside the plugin/);
    expect(existsSync(join(paths.forgeDir, "mcp.json"))).toBe(false);
    const market = join(tmp, "market");
    await mkdir(join(market, ".claude-plugin"), { recursive: true });
    await symlink(outside(".claude.json"), join(market, ".claude-plugin", "marketplace.json"));
    await expect(readMarketplace(market)).rejects.toThrow(/marketplace\.json is a symlink or not a file inside the plugin/);
  });

  it("8: a failed update leaves the earlier version installed, its servers still owned; odd agent names are skipped up front", async () => {
    const src = await plugin(join(tmp, "src"), "db-tools", { ".mcp.json": JSON.stringify({ mcpServers: { db: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } }), "server.js": "// v1" });
    await installPlugin(src, paths);
    const mcpBefore = await readFile(join(paths.forgeDir, "mcp.json"), "utf8");
    await put(join(src, "forge", "workflows", "w.yaml"), flow);
    await put(join(src, "agents", "_helper.md"), agent("_helper"));
    await writeFile(join(paths.forgeDir, "workflows"), "a file where a folder should be");
    await expect(updatePlugin("db-tools", paths)).rejects.toThrow(/installing db-tools failed: .*the workspace is as it was before/);
    const lock = await readPluginLock(paths);
    expect(lock.plugins["db-tools"]?.mcpServers).toEqual(["db"]);
    expect(existsSync(join(paths.forgeDir, "plugins", "db-tools", "server.js"))).toBe(true);
    expect(await readFile(join(paths.forgeDir, "mcp.json"), "utf8")).toBe(mcpBefore);
    expect((await readFile(join(paths.forgeDir, "plugins.json"), "utf8")).includes(".install-")).toBe(false);
    expect((await import("node:fs")).readdirSync(paths.forgeDir).filter((n) => n.startsWith(".install-"))).toEqual([]);
    await rm(join(paths.forgeDir, "workflows"));
    const r = await updatePlugin("db-tools", paths);
    expect(r.agents).toEqual([]);
    expect(r.warnings.join("\n")).toMatch(/agent "_helper" skipped: not a plain file name/);
  });

  it("9: reserved and case-clashing plugin names, and a copy folder forge did not make, are refused", async () => {
    await expect(installPlugin(await plugin(join(tmp, "nm"), "node_modules", { "skills/a/SKILL.md": skill("a") }), paths)).rejects.toThrow(/refusing plugin name "node_modules": a reserved name/);
    await installPlugin(await plugin(join(tmp, "lower"), "db-tools", { "skills/a/SKILL.md": skill("a") }), paths);
    await expect(installPlugin(await plugin(join(tmp, "upper"), "DB-Tools", { "skills/b/SKILL.md": skill("b") }), paths)).rejects.toThrow(/differ only in case/);
    await put(join(paths.forgeDir, "plugins", "notes", "server.js"), "// someone else's");
    await expect(installPlugin(await plugin(join(tmp, "notes"), "notes", { "skills/c/SKILL.md": skill("c") }), paths)).rejects.toThrow(/folder \.forge\/plugins\/notes \(not installed by forge plugin add\)/);
    expect(await readFile(join(paths.forgeDir, "plugins", "notes", "server.js"), "utf8")).toBe("// someone else's");
  });

  it("10: a lock source must be a git URL or an absolute path, an update must fetch the same plugin, and secrets are never copied", async () => {
    const src = await plugin(join(tmp, "src"), "notes", { "skills/a/SKILL.md": skill("a"), ".env": "TOKEN=1", ".ssh/id_ed25519": "KEY", "credentials.json": "{}", "docs/readme.md": "hi" });
    const r = await installPlugin(src, paths);
    const copy = join(paths.forgeDir, "plugins", "notes");
    expect(existsSync(join(copy, "docs", "readme.md"))).toBe(true);
    for (const secret of [".env", ".ssh", "credentials.json"]) expect(existsSync(join(copy, secret)), secret).toBe(false);
    expect(r.warnings.join("\n")).toMatch(/3 secret-looking file\(s\) or folder\(s\) in the plugin/);
    const lockFile = join(paths.forgeDir, "plugins.json");
    const good = JSON.parse(await readFile(lockFile, "utf8")) as { plugins: Record<string, Record<string, unknown>> };
    await writeFile(lockFile, JSON.stringify({ version: 1, plugins: { notes: { ...good.plugins["notes"], source: "../../home" } } }));
    await expect(updatePlugin("notes", paths)).rejects.toThrow(/"source" must be a git URL or an absolute path/);
    // An absolute source that is another plugin now (or a home folder): not taken.
    const home = join(tmp, "home-dir");
    await put(join(home, ".ssh", "id_ed25519"), "KEY");
    await put(join(home, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "home-dir" }));
    await put(join(home, "skills", "z", "SKILL.md"), skill("z"));
    await writeFile(lockFile, JSON.stringify({ version: 1, plugins: { notes: { ...good.plugins["notes"], source: home } } }));
    await expect(updatePlugin("notes", paths)).rejects.toThrow(/is plugin "home-dir" now, not "notes"/);
    await expect(installPlugin(join(tmp, "src", "docs"), paths)).rejects.toThrow(/has nothing forge can install/);
  });

  it("11: error messages and doctor escape what a terminal would act on", async () => {
    const market = join(tmp, "market");
    await put(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "acme\u001b]52;c;cGF5bG9hZA==\u0007", plugins: [{ name: "one", source: "./one" }] }));
    const io = testIo(paths.root);
    expect(await main(["plugin", "add", market, "--plugin", "nope", "--root", paths.root], io)).toBe(1);
    const err = io.stderr.join("\n");
    expect(err).toContain("acme\\u001b]52;c;");
    expect(err).not.toContain("\u001b");
    await installPlugin(await plugin(join(tmp, "src"), "notes-pack", { "skills/a/SKILL.md": skill("a") }), paths);
    const lockFile = join(paths.forgeDir, "plugins.json");
    const lock = JSON.parse(await readFile(lockFile, "utf8")) as { plugins: Record<string, Record<string, unknown>> };
    (lock.plugins["notes-pack"] as Record<string, unknown>)["version"] = "1.0\u001b[2K\r\u001b[32mok";
    await writeFile(lockFile, JSON.stringify(lock));
    const doc = testIo(paths.root);
    await main(["doctor", "--root", paths.root], doc);
    expect(doc.stdout.join("\n")).toContain("1.0\\u001b[2K\\u000d");
    expect(doc.stdout.join("\n")).not.toContain("\u001b");
  });

  it("12: what --force takes over from another plugin is no longer also that plugin's; servers without a hash stay", async () => {
    await installPlugin(await plugin(join(tmp, "alpha"), "alpha", { "skills/fmt/SKILL.md": skill("fmt", "alpha's") }), paths);
    await installPlugin(await plugin(join(tmp, "beta"), "beta", { "skills/fmt/SKILL.md": skill("fmt", "beta's") }), paths, { force: true });
    const lock = await readPluginLock(paths);
    expect(lock.plugins["alpha"]?.files.map((f) => f.path)).not.toContain(".forge/skills/fmt");
    expect(lock.plugins["beta"]?.files.map((f) => f.path)).toContain(".forge/skills/fmt");
    await removePlugin("alpha", paths, { force: true });
    expect(await readFile(join(paths.skillsDir, "fmt", "SKILL.md"), "utf8")).toMatch(/beta's/);
    // A lock entry with servers but no hashes: remove cannot tell they are still the plugin's, so it keeps them.
    await put(join(paths.forgeDir, "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    const lockFile = join(paths.forgeDir, "plugins.json");
    const raw = JSON.parse(await readFile(lockFile, "utf8")) as { plugins: Record<string, Record<string, unknown>> };
    raw.plugins["beta"] = { ...raw.plugins["beta"], mcpServers: ["mine"], mcpConfig: ".forge/mcp.json" };
    await writeFile(lockFile, JSON.stringify(raw));
    const r = await removePlugin("beta", paths);
    expect(r.keptServers).toEqual(["mine"]);
    expect(JSON.parse(await readFile(join(paths.forgeDir, "mcp.json"), "utf8")).mcpServers.mine).toEqual({ command: "x" });
  });

  it("a git plugin without a name is named after its repository, not the temp clone", async () => {
    const repo = join(tmp, "my-tools");
    await put(join(repo, "skills", "x", "SKILL.md"), skill("x"));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd: repo });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");
    const r = await installPlugin(`file://${repo}`, paths);
    expect(r.plugin.name).toBe("my-tools");
    const again = await updatePlugin("my-tools", paths);
    expect(again.plugin.name).toBe("my-tools");
    expect(Object.keys((await readPluginLock(paths)).plugins)).toEqual(["my-tools"]);
    expect(await readlink(join(tmp, "my-tools")).catch(() => "not a link")).toBe("not a link");
  });
});
