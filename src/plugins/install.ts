import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseAgentDefinition } from "../agents/definitions.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { installSkills } from "../skills/install.js";
import { validateSkillDir } from "../skills/validate.js";
import { locateEntry, readMarketplace, readPluginDir, relPosix, type Marketplace, type PluginContents, type PluginLocation } from "./read.js";
import { convertSubagent } from "./subagent.js";

const run = promisify(execFile);

/** What `.forge/plugins.json` remembers about one installed plugin. */
export interface InstalledPlugin {
  name: string;
  version?: string;
  description?: string;
  /** Where it came from: a git URL, or an absolute path (for a marketplace plugin, the marketplace's). */
  source: string;
  /** The marketplace it was picked from (then `name` is its entry there). */
  marketplace?: string;
  /** The commit installed, for git sources. */
  commit?: string;
  installedAt: string;
  /** Everything it put in the workspace (paths relative to the root) with a content hash, so remove leaves edited files alone. */
  files: { path: string; sha256: string }[];
  /** MCP servers it added, and the config file they went to. */
  mcpServers: string[];
  mcpConfig?: string;
}

export interface PluginLock {
  version: 1;
  plugins: Record<string, InstalledPlugin>;
}

export interface PluginInstallOptions {
  /** Which plugin, when the source is a marketplace. */
  plugin?: string;
  /** Replace what is in the way (an installed version of the same plugin, same-named skills, agents…). */
  force?: boolean;
  /** Environment for git (default process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface PluginInstallReport {
  plugin: InstalledPlugin;
  skills: string[];
  agents: { name: string; tools: string[]; model?: string; notes: string[] }[];
  workflows: string[];
  evals: string[];
  mcpServers: string[];
  /** The MCP config now needs `forge mcp trust` before its servers start. */
  mcpConfig?: string;
  skipped: string[];
  warnings: string[];
}

/** A marketplace source without --plugin: what it offers. */
export class MarketplaceChoiceError extends ValidationError {
  constructor(readonly marketplace: Marketplace) {
    const oneLine = (t: string) => {
      const s = t.replace(/\s+/g, " ").trim();
      return s.length > 90 ? `${s.slice(0, 89)}…` : s;
    };
    super(
      `${marketplace.name} is a plugin marketplace with ${marketplace.plugins.length} plugin${marketplace.plugins.length === 1 ? "" : "s"}; choose one with --plugin <name>:\n` +
        marketplace.plugins.map((p) => `  ${p.name}${p.version ? ` ${p.version}` : ""}${p.description ? ` — ${oneLine(p.description)}` : ""}`).join("\n"),
    );
  }
}

const lockFile = (paths: WorkspacePaths) => join(paths.forgeDir, "plugins.json");
export const pluginsDir = (paths: WorkspacePaths) => join(paths.forgeDir, "plugins");

export async function readPluginLock(paths: WorkspacePaths): Promise<PluginLock> {
  const file = lockFile(paths);
  if (!existsSync(file)) return { version: 1, plugins: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new ValidationError(`${relPosix(paths.root, file)}: ${errorMessage(err)}`);
  }
  if (!isRecord(raw) || !isRecord(raw["plugins"])) throw new ValidationError(`${relPosix(paths.root, file)}: expected {"version": 1, "plugins": {…}}`);
  return { version: 1, plugins: raw["plugins"] as Record<string, InstalledPlugin> };
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, file);
}

/** sha256 of a file, or of a directory's files (relative path + content, sorted); symlinks by their text. */
export async function hashPath(p: string): Promise<string> {
  const h = createHash("sha256");
  const st = await lstat(p);
  if (!st.isDirectory()) {
    h.update(await readFile(p));
    return h.digest("hex");
  }
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full, r);
      else if (e.isFile()) h.update(`${r}\0`).update(await readFile(full)).update("\0");
      else h.update(`${r}\0link\0`);
    }
  };
  await walk(p, "");
  return h.digest("hex");
}

/** Clone a git source into a temp dir (shallow; a pinned sha is fetched by itself). Never runs anything from the repository. */
async function fetchGit(loc: Extract<PluginLocation, { kind: "git" }>, env: NodeJS.ProcessEnv): Promise<{ dir: string; commit: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "forge-plugin-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  // No transport that runs commands, no credential prompts on a terminal nobody watches.
  const git = (args: string[]) => run("git", ["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", ...args], { timeout: 180_000, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
  try {
    if (loc.sha) {
      await git(["init", "--quiet", dir]);
      await git(["-C", dir, "remote", "add", "origin", "--", loc.url]);
      await git(["-C", dir, "fetch", "--quiet", "--depth", "1", "origin", loc.sha]);
      await git(["-C", dir, "checkout", "--quiet", "FETCH_HEAD"]);
    } else {
      await git(["clone", "--quiet", "--depth", "1", ...(loc.ref ? ["--branch", loc.ref] : []), "--", loc.url, dir]);
    }
    const commit = (await git(["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
    return { dir, commit, cleanup };
  } catch (err) {
    await cleanup();
    // git's own last words say why (the command line in the message does not).
    const stderr = String((err as { stderr?: unknown }).stderr ?? "").trim().split("\n").filter(Boolean);
    const last = stderr.at(-1) ?? errorMessage(err).split("\n")[0] ?? "";
    const why = /could not read Username|Authentication failed|terminal prompts disabled/.test(last)
      ? "the repository asks for a login: it is private, renamed or deleted"
      : /not our ref|no such remote ref|couldn't find remote ref|upload-pack: not our ref/i.test(last)
        ? `the pinned ${loc.sha ? "commit" : "ref"} is not in the repository (any more)`
        : last.replace(/^fatal:\s*/, "");
    throw new ValidationError(`could not fetch ${loc.url}${loc.ref ? ` (${loc.ref})` : ""}${loc.sha ? ` at ${loc.sha.slice(0, 12)}` : ""}: ${why}`);
  }
}

export function isGitSource(source: string): boolean {
  return /^(https:\/\/|ssh:\/\/|git@[A-Za-z0-9.-]+:|file:\/\/)/.test(source);
}

/** The installed plugin's copy inside the workspace, as `${CLAUDE_PLUGIN_ROOT}` will point to it. */
const pluginRootVar = (name: string) => `\${FORGE_ROOT}/.forge/plugins/${name}`;

/** Rewrite Claude Code's plugin variables in an MCP server definition; undefined = the server cannot work in forge. */
function rewriteServer(def: Record<string, unknown>, plugin: string): { def?: Record<string, unknown>; why?: string } {
  const text = JSON.stringify(def);
  if (/\$\{user_config\./.test(text)) return { why: "needs plugin user settings (${user_config.…}), which forge does not have" };
  if (/headersHelper/.test(text)) return { why: "uses headersHelper (a command), which forge does not run" };
  const rewritten = text
    .split("${CLAUDE_PLUGIN_ROOT}")
    .join(pluginRootVar(plugin))
    .split("${CLAUDE_PLUGIN_DATA}")
    .join(`${pluginRootVar(plugin)}/.data`)
    .split("${CLAUDE_PROJECT_DIR}")
    .join("${FORGE_ROOT}");
  return { def: JSON.parse(rewritten) as Record<string, unknown> };
}

/** The MCP config forge reads (the first that exists), or the one to create. */
export function activeMcpConfig(paths: WorkspacePaths): string {
  return [join(paths.forgeDir, "mcp.json"), join(paths.root, ".mcp.json")].find((f) => existsSync(f)) ?? join(paths.forgeDir, "mcp.json");
}

async function readMcpJson(file: string): Promise<Record<string, unknown>> {
  if (!existsSync(file)) return { mcpServers: {} };
  const raw: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(raw)) throw new ValidationError(`${file} must be a JSON object`);
  return raw;
}

/** Resolve a source (path, git URL, marketplace) to one plugin directory. */
async function resolveSource(
  source: string,
  opts: PluginInstallOptions,
): Promise<{ contents: PluginContents; description: string; marketplace?: string; commit?: string; cleanup: () => Promise<void> }> {
  const env = opts.env ?? process.env;
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = async () => {
    for (const c of cleanups.reverse()) await c();
  };
  try {
    let root: string;
    let commit: string | undefined;
    if (isGitSource(source)) {
      const fetched = await fetchGit({ kind: "git", url: source }, env);
      cleanups.push(fetched.cleanup);
      root = fetched.dir;
      commit = fetched.commit;
    } else {
      root = resolve(source);
      if (!existsSync(root) || !(await lstat(root)).isDirectory()) throw new ValidationError(`${source} is not a directory or a git URL (https://, ssh://, git@host:, file://)`);
    }
    const market = await readMarketplace(root);
    if (market) {
      const entry = opts.plugin ? market.plugins.find((p) => p.name === opts.plugin) : market.plugins.length === 1 ? market.plugins[0] : undefined;
      if (!entry) {
        if (opts.plugin) throw new ValidationError(`marketplace ${market.name} has no plugin "${opts.plugin}" (it has: ${market.plugins.map((p) => p.name).join(", ")})`);
        throw new MarketplaceChoiceError(market);
      }
      const loc = await locateEntry(market, entry);
      let dir: string;
      if (loc.kind === "dir") dir = loc.dir;
      else {
        const fetched = await fetchGit(loc, env);
        cleanups.push(fetched.cleanup);
        commit = fetched.commit;
        dir = loc.subdir ? resolve(fetched.dir, loc.subdir) : fetched.dir;
        if (!dir.startsWith(fetched.dir) || !existsSync(dir)) throw new ValidationError(`marketplace plugin "${entry.name}": ${loc.subdir} is not in ${loc.url}`);
      }
      const contents = await readPluginDir(dir, entry.raw);
      if (contents.manifest.name !== entry.name) contents.manifest.name = entry.name; // the marketplace's name is the one users type
      return { contents, description: isGitSource(source) ? source : root, marketplace: market.name, ...(commit ? { commit } : {}), cleanup };
    }
    if (opts.plugin) throw new ValidationError(`${source} is a single plugin, not a marketplace: drop --plugin`);
    return { contents: await readPluginDir(root), description: isGitSource(source) ? source : root, ...(commit ? { commit } : {}), cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Install a Claude Code plugin — a directory, a git repository, or one plugin
 * of a marketplace — into the workspace as ordinary forge files: its skills in
 * `.forge/skills/`, its subagents converted to `.forge/agents/*.md`, forge
 * extras (`forge/agents|workflows|evals`) next to them, its MCP servers in the
 * MCP config forge reads (which then has to be trusted again before anything
 * starts), and a copy of the plugin in `.forge/plugins/<name>/` for files its
 * servers or instructions refer to. Nothing from the plugin is executed.
 * All or nothing: a name already taken stops the install unless `force`.
 */
export async function installPlugin(source: string, paths: WorkspacePaths, opts: PluginInstallOptions = {}): Promise<PluginInstallReport> {
  const lock = await readPluginLock(paths);
  const resolved = await resolveSource(source, opts);
  try {
    const { contents } = resolved;
    const name = contents.manifest.name;
    const previous = lock.plugins[name];
    if (previous && !opts.force) throw new ValidationError(`plugin "${name}" is already installed (forge plugin update ${name}, or --force to reinstall)`);
    const warnings: string[] = [];
    const ownedBefore = new Set(previous?.files.map((f) => f.path) ?? []);
    const conflicts: string[] = [];
    const taken = (rel: string) => existsSync(join(paths.root, rel)) && !ownedBefore.has(rel);

    // Plan every write first (all or nothing).
    const skillPlan: { dir: string; name: string }[] = [];
    for (const dir of contents.skillDirs) {
      const { skill, issues } = await validateSkillDir(dir);
      if (!skill) {
        warnings.push(`skill in ${relPosix(contents.root, dir) || "."} skipped: ${issues[0]?.message ?? "unreadable SKILL.md"}`);
        continue;
      }
      if (skillPlan.some((s) => s.name === skill.name)) continue;
      skillPlan.push({ dir, name: skill.name });
      if (taken(`.forge/skills/${skill.name}`)) conflicts.push(`skill ${skill.name}`);
    }
    const agentPlan: { name: string; text: string; tools: string[]; model?: string; notes: string[] }[] = [];
    const copyRel = `.forge/plugins/${name}`;
    for (const file of contents.subagents) {
      const converted = convertSubagent(await readFile(file, "utf8"), { source: `${name}/${relPosix(contents.root, file)}`, pluginRoot: copyRel });
      if (agentPlan.some((a) => a.name === converted.name)) throw new ValidationError(`plugin "${name}" defines agent "${converted.name}" twice`);
      agentPlan.push(converted);
    }
    for (const file of contents.forgeAgents) {
      const text = await readFile(file, "utf8");
      const def = parseAgentDefinition(text, `${name}/${relPosix(contents.root, file)}`);
      if (agentPlan.some((a) => a.name === def.name)) throw new ValidationError(`plugin "${name}" defines agent "${def.name}" twice`);
      agentPlan.push({ name: def.name, text, tools: def.tools, ...(def.model ? { model: def.model } : {}), notes: [] });
    }
    for (const a of agentPlan) if (taken(`.forge/agents/${a.name}.md`)) conflicts.push(`agent ${a.name}`);
    for (const f of contents.workflows) if (taken(`.forge/workflows/${basename(f)}`)) conflicts.push(`workflow ${basename(f)}`);
    for (const f of contents.evals) if (taken(`.forge/evals/${basename(f)}`)) conflicts.push(`eval suite ${basename(f)}`);

    const mcpFile = activeMcpConfig(paths);
    const mcpDoc = await readMcpJson(mcpFile);
    const mcpKey = isRecord(mcpDoc["mcpServers"]) || !isRecord(mcpDoc["servers"]) ? "mcpServers" : "servers";
    const existing = (isRecord(mcpDoc[mcpKey]) ? mcpDoc[mcpKey] : {}) as Record<string, unknown>;
    const serverPlan: Record<string, Record<string, unknown>> = {};
    const skipped = [...contents.skipped];
    for (const [server, def] of Object.entries(contents.mcpServers)) {
      const r = rewriteServer(def, name);
      if (!r.def) {
        skipped.push(`MCP server ${server}: ${r.why}`);
        continue;
      }
      serverPlan[server] = r.def;
      if (server in existing && !previous?.mcpServers.includes(server)) conflicts.push(`MCP server ${server}`);
    }
    if (conflicts.length && !opts.force) {
      throw new ValidationError(`plugin "${name}" would replace what is already in the workspace: ${conflicts.join(", ")} (--force replaces them)`);
    }

    // Write: first take out what an earlier install of this plugin left (same rules as remove).
    if (previous) await removePlugin(name, paths, { force: true, keepLockEntry: true });
    const files: { path: string; sha256: string }[] = [];
    const record = async (rel: string) => files.push({ path: rel, sha256: await hashPath(join(paths.root, rel)) });

    // The plugin's own copy (no .git, node_modules or symlinks).
    const copyDir = join(paths.root, copyRel);
    await rm(copyDir, { recursive: true, force: true });
    await mkdir(pluginsDir(paths), { recursive: true });
    let droppedLinks = 0;
    await cp(contents.root, copyDir, {
      recursive: true,
      filter: async (src) => {
        if (/(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(src.slice(contents.root.length))) return false;
        if ((await lstat(src)).isSymbolicLink()) {
          droppedLinks++;
          return false;
        }
        return true;
      },
    });
    if (droppedLinks) warnings.push(`${droppedLinks} symlink(s) in the plugin were not copied`);
    await record(copyRel);

    for (const s of skillPlan) {
      const rel = `.forge/skills/${s.name}`;
      if (opts.force) await rm(join(paths.root, rel), { recursive: true, force: true });
      const report = await installSkills(s.dir, paths.skillsDir, { only: [s.name], force: Boolean(opts.force) });
      for (const sk of report.skipped) warnings.push(`skill ${sk.name} not installed: ${sk.reason}`);
      if (report.installed.some((i) => i.name === s.name)) await record(rel);
    }
    await mkdir(join(paths.forgeDir, "agents"), { recursive: true });
    for (const a of agentPlan) {
      const rel = `.forge/agents/${a.name}.md`;
      await writeFile(join(paths.root, rel), a.text, "utf8");
      await record(rel);
    }
    for (const [kind, list] of [
      ["workflows", contents.workflows],
      ["evals", contents.evals],
    ] as const) {
      if (list.length) await mkdir(join(paths.forgeDir, kind), { recursive: true });
      for (const f of list) {
        const rel = `.forge/${kind}/${basename(f)}`;
        await cp(f, join(paths.root, rel));
        await record(rel);
      }
    }
    const servers = Object.keys(serverPlan);
    if (servers.length) {
      const after = await readMcpJson(mcpFile);
      after[mcpKey] = { ...(isRecord(after[mcpKey]) ? after[mcpKey] : {}), ...serverPlan };
      await mkdir(resolve(mcpFile, ".."), { recursive: true });
      await writeJsonAtomic(mcpFile, after);
    }

    const plugin: InstalledPlugin = {
      name,
      ...(contents.manifest.version ? { version: contents.manifest.version } : {}),
      ...(contents.manifest.description ? { description: contents.manifest.description } : {}),
      source: resolved.description,
      ...(resolved.marketplace ? { marketplace: resolved.marketplace } : {}),
      ...(resolved.commit ? { commit: resolved.commit } : {}),
      installedAt: new Date().toISOString(),
      files,
      mcpServers: servers,
      ...(servers.length ? { mcpConfig: relPosix(paths.root, mcpFile) } : {}),
    };
    const lockNow = await readPluginLock(paths);
    lockNow.plugins[name] = plugin;
    await writeJsonAtomic(lockFile(paths), lockNow);
    return {
      plugin,
      skills: skillPlan.map((s) => s.name).filter((n) => files.some((f) => f.path === `.forge/skills/${n}`)),
      agents: agentPlan.map((a) => ({ name: a.name, tools: a.tools, ...(a.model ? { model: a.model } : {}), notes: a.notes })),
      workflows: contents.workflows.map((f) => basename(f)),
      evals: contents.evals.map((f) => basename(f)),
      mcpServers: servers,
      ...(servers.length ? { mcpConfig: relPosix(paths.root, mcpFile) } : {}),
      skipped,
      warnings,
    };
  } finally {
    await resolved.cleanup();
  }
}

export interface PluginRemoveReport {
  removed: string[];
  /** Files changed since install: left in place unless forced. */
  kept: string[];
  mcpServers: string[];
}

/** Remove what a plugin installed: files still as installed (edited ones stay unless `force`), its MCP servers, its lock entry. */
export async function removePlugin(name: string, paths: WorkspacePaths, opts: { force?: boolean; keepLockEntry?: boolean } = {}): Promise<PluginRemoveReport> {
  const lock = await readPluginLock(paths);
  const plugin = lock.plugins[name];
  if (!plugin) throw new ValidationError(`plugin "${name}" is not installed (forge plugin list)`);
  const report: PluginRemoveReport = { removed: [], kept: [], mcpServers: [] };
  for (const f of plugin.files) {
    // Only paths inside .forge/ that this lock could have written.
    if (!/^\.forge\/(skills|agents|workflows|evals|plugins)\/[^/]+(\.md|\.ya?ml)?$/.test(f.path) || f.path.includes("..")) continue;
    const full = join(paths.root, f.path);
    if (!existsSync(full)) continue;
    if (!opts.force && (await hashPath(full)) !== f.sha256) {
      report.kept.push(f.path);
      continue;
    }
    await rm(full, { recursive: true, force: true });
    report.removed.push(f.path);
  }
  if (plugin.mcpServers.length && plugin.mcpConfig) {
    const file = join(paths.root, plugin.mcpConfig);
    if (existsSync(file)) {
      const doc = await readMcpJson(file);
      for (const key of ["mcpServers", "servers"]) {
        const servers = doc[key];
        if (!isRecord(servers)) continue;
        for (const s of plugin.mcpServers) {
          if (s in servers) {
            delete servers[s];
            report.mcpServers.push(s);
          }
        }
      }
      await writeJsonAtomic(file, doc);
    }
  }
  if (!opts.keepLockEntry) {
    const now = await readPluginLock(paths);
    delete now.plugins[name];
    await writeJsonAtomic(lockFile(paths), now);
  }
  return report;
}

/** Fetch a plugin again from where it came from and reinstall it (edited files are replaced). */
export async function updatePlugin(name: string, paths: WorkspacePaths, opts: Omit<PluginInstallOptions, "plugin" | "force"> = {}): Promise<PluginInstallReport> {
  const plugin = (await readPluginLock(paths)).plugins[name];
  if (!plugin) throw new ValidationError(`plugin "${name}" is not installed (forge plugin list)`);
  return installPlugin(plugin.source, paths, { ...opts, force: true, ...(plugin.marketplace ? { plugin: name } : {}) });
}

export interface AgentImportReport {
  imported: { name: string; file: string; tools: string[]; model?: string; notes: string[] }[];
  skipped: { file: string; reason: string }[];
}

/**
 * Convert Claude Code subagents (`.claude/agents/*.md`, `~/.claude/agents`, or
 * single files) into `.forge/agents/<name>.md`. An agent name that is taken is
 * skipped unless `force`.
 */
export async function importSubagents(sources: readonly string[], paths: WorkspacePaths, opts: { force?: boolean } = {}): Promise<AgentImportReport> {
  const files: string[] = [];
  for (const src of sources) {
    const full = resolve(src);
    if (!existsSync(full)) throw new ValidationError(`${src} does not exist`);
    if ((await lstat(full)).isDirectory()) {
      const walk = async (d: string): Promise<void> => {
        for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          if (e.isDirectory() && !e.name.startsWith(".")) await walk(join(d, e.name));
          else if (e.isFile() && e.name.endsWith(".md")) files.push(join(d, e.name));
        }
      };
      await walk(full);
    } else files.push(full);
  }
  if (files.length === 0) throw new ValidationError(`no .md subagent files in ${sources.join(", ")}`);
  const report: AgentImportReport = { imported: [], skipped: [] };
  await mkdir(join(paths.forgeDir, "agents"), { recursive: true });
  const seen = new Set<string>();
  for (const file of files) {
    let converted;
    try {
      converted = convertSubagent(await readFile(file, "utf8"), { source: file });
    } catch (err) {
      report.skipped.push({ file, reason: errorMessage(err) });
      continue;
    }
    const dest = join(paths.forgeDir, "agents", `${converted.name}.md`);
    if (seen.has(converted.name)) {
      report.skipped.push({ file, reason: `another file in this import is also named "${converted.name}"` });
      continue;
    }
    seen.add(converted.name);
    if (existsSync(dest) && !opts.force) {
      report.skipped.push({ file, reason: `.forge/agents/${converted.name}.md exists (--force replaces it)` });
      continue;
    }
    await writeFile(dest, converted.text, "utf8");
    report.imported.push({ name: converted.name, file, tools: converted.tools, ...(converted.model ? { model: converted.model } : {}), notes: converted.notes });
  }
  return report;
}
