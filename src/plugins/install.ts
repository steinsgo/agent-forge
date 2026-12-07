import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parseAgentDefinition } from "../agents/definitions.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { activeMcpConfig, MCP_SERVER_NAME_RE } from "../mcp/edit.js";
import { SKILL_NAME_RE } from "../skills/types.js";
import { validateSkillDir } from "../skills/validate.js";
import { locateEntry, PLUGIN_NAME_RE, readMarketplace, readPluginDir, relPosix, type Marketplace, type PluginContents, type PluginLocation } from "./read.js";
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
  /** sha256 of each server definition as written: remove leaves a server the user changed since. */
  mcpServerHashes?: Record<string, string>;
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
      // eslint-disable-next-line no-control-regex
      const s = t.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
      return s.length > 90 ? `${s.slice(0, 89)}…` : s;
    };
    super(
      `${marketplace.name} is a plugin marketplace with ${marketplace.plugins.length} plugin${marketplace.plugins.length === 1 ? "" : "s"}; choose one with --plugin <name>:\n` +
        marketplace.plugins.map((p) => `  ${p.name}${p.version ? ` ${p.version}` : ""}${p.description ? ` — ${oneLine(p.description)}` : ""}`).join("\n") +
        (marketplace.invalid.length ? `\n(left out: ${marketplace.invalid.map((x) => `${JSON.stringify(x.name)}, ${x.reason}`).join("; ")})` : ""),
    );
  }
}

const lockFile = (paths: WorkspacePaths) => join(paths.forgeDir, "plugins.json");
export const pluginsDir = (paths: WorkspacePaths) => join(paths.forgeDir, "plugins");

/** One plain path segment: starts with a letter or digit, so never ".", ".." or a hidden name; no separators. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Where a plugin may put things, and nothing else (a lock entry's paths must match this exactly). */
const LOCK_PATH_RE = /^\.forge\/(skills|agents|workflows|evals|plugins)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
type Kind = "skills" | "agents" | "workflows" | "evals" | "plugins" | "plugin-data";
const MCP_CONFIGS = [".forge/mcp.json", ".mcp.json"] as const;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * `.forge/<kind>/<segment>`, the only kind of path install, update and remove
 * write or delete: the segment is a plain name, and neither `.forge` nor
 * `.forge/<kind>` may be a symlink (a repository could ship one pointing anywhere).
 */
async function forgeTarget(paths: WorkspacePaths, kind: Kind, segment: string): Promise<string> {
  if (!SAFE_SEGMENT.test(segment)) throw new ValidationError(`refusing "${segment}": not a plain file or folder name`);
  for (const dir of [paths.forgeDir, join(paths.forgeDir, kind)]) {
    let st;
    try {
      st = await lstat(dir);
    } catch {
      continue; // does not exist yet
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new ValidationError(`${relPosix(paths.root, dir)} is a symlink or not a folder: forge does not write or delete through it`);
  }
  return join(paths.forgeDir, kind, segment);
}

function invalidLock(paths: WorkspacePaths, why: string): ValidationError {
  return new ValidationError(`${relPosix(paths.root, lockFile(paths))}: ${why} — fix the file or delete it (forge then forgets what plugins installed, nothing else)`);
}

/** A lock entry as it must look; anything else is refused rather than acted on. */
function checkLockEntry(paths: WorkspacePaths, key: string, raw: unknown): InstalledPlugin {
  if (!PLUGIN_NAME_RE.test(key)) throw invalidLock(paths, `plugin name "${key}" is not a plain name`);
  if (!isRecord(raw) || raw["name"] !== key) throw invalidLock(paths, `entry "${key}" is not an object with "name": "${key}"`);
  const str = (k: string, required = false): string | undefined => {
    const v = raw[k];
    if (v === undefined && !required) return undefined;
    if (typeof v !== "string") throw invalidLock(paths, `entry "${key}": "${k}" must be a string`);
    return v;
  };
  const files = raw["files"];
  if (!Array.isArray(files)) throw invalidLock(paths, `entry "${key}": "files" must be a list`);
  for (const f of files) {
    if (!isRecord(f) || typeof f["path"] !== "string" || !LOCK_PATH_RE.test(f["path"]) || typeof f["sha256"] !== "string" || !SHA256_RE.test(f["sha256"])) {
      throw invalidLock(paths, `entry "${key}": file ${JSON.stringify(isRecord(f) ? f["path"] : f)} is not a .forge/<skills|agents|workflows|evals|plugins>/<name> path with a sha256`);
    }
  }
  const servers = raw["mcpServers"];
  if (!Array.isArray(servers) || !servers.every((x) => typeof x === "string" && MCP_SERVER_NAME_RE.test(x))) throw invalidLock(paths, `entry "${key}": "mcpServers" must be a list of server names`);
  const mcpConfig = str("mcpConfig");
  if (mcpConfig !== undefined && !(MCP_CONFIGS as readonly string[]).includes(mcpConfig)) throw invalidLock(paths, `entry "${key}": "mcpConfig" must be .forge/mcp.json or .mcp.json`);
  const hashes = raw["mcpServerHashes"];
  if (hashes !== undefined && !(isRecord(hashes) && Object.values(hashes).every((h) => typeof h === "string" && SHA256_RE.test(h)))) throw invalidLock(paths, `entry "${key}": "mcpServerHashes" must map names to sha256 values`);
  const version = str("version");
  const description = str("description");
  const marketplace = str("marketplace");
  const commit = str("commit");
  return {
    name: key,
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    source: str("source", true) as string,
    ...(marketplace !== undefined ? { marketplace } : {}),
    ...(commit !== undefined ? { commit } : {}),
    installedAt: str("installedAt", true) as string,
    files: files as { path: string; sha256: string }[],
    mcpServers: servers as string[],
    ...(mcpConfig !== undefined ? { mcpConfig } : {}),
    ...(hashes !== undefined ? { mcpServerHashes: hashes as Record<string, string> } : {}),
  };
}

export async function readPluginLock(paths: WorkspacePaths): Promise<PluginLock> {
  const file = lockFile(paths);
  if (!existsSync(file)) return { version: 1, plugins: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw invalidLock(paths, errorMessage(err));
  }
  if (!isRecord(raw) || !isRecord(raw["plugins"])) throw invalidLock(paths, `expected {"version": 1, "plugins": {…}}`);
  const plugins: Record<string, InstalledPlugin> = {};
  for (const [key, entry] of Object.entries(raw["plugins"])) plugins[key] = checkLockEntry(paths, key, entry);
  return { version: 1, plugins };
}

/** Replace a file's content atomically, keeping its permissions (a 0600 config stays 0600). */
async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  let mode: number | undefined;
  try {
    mode = (await stat(file)).mode & 0o777;
  } catch {
    mode = undefined;
  }
  await writeFile(tmp, text, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
  if (mode !== undefined) await chmod(tmp, mode);
  await rename(tmp, file);
}
const writeJsonAtomic = (file: string, value: unknown) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

/** sha256 of a file, or of a directory's files (relative path + content, sorted); symlinks by their text. */
export async function hashPath(p: string): Promise<string> {
  const h = createHash("sha256");
  const st = await lstat(p);
  if (!st.isDirectory()) {
    h.update(st.isSymbolicLink() ? `link:${await readlink(p)}` : await readFile(p));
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

const hashJson = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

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
/** Where `${CLAUDE_PLUGIN_DATA}` points: outside the copy, so an update keeps it and remove does not trip on it. */
const pluginDataVar = (name: string) => `\${FORGE_ROOT}/.forge/plugin-data/${name}`;

/**
 * Rewrite Claude Code's plugin variables in an MCP server definition and mark
 * a local server with the plugin's version (`FORGE_PLUGIN=<name>@<content hash>`):
 * new plugin code means new config text, so a config trusted before an update
 * is not trusted after it. Undefined = the server cannot work in forge.
 */
function rewriteServer(def: Record<string, unknown>, plugin: string, version: string): { def?: Record<string, unknown>; why?: string } {
  const text = JSON.stringify(def);
  if (/\$\{user_config\./.test(text)) return { why: "needs plugin user settings (${user_config.…}), which forge does not have" };
  if (/headersHelper/.test(text)) return { why: "uses headersHelper (a command), which forge does not run" };
  const rewritten = JSON.parse(
    text
      .split("${CLAUDE_PLUGIN_ROOT}")
      .join(pluginRootVar(plugin))
      .split("${CLAUDE_PLUGIN_DATA}")
      .join(pluginDataVar(plugin))
      .split("${CLAUDE_PROJECT_DIR}")
      .join("${FORGE_ROOT}"),
  ) as Record<string, unknown>;
  if (typeof rewritten["command"] === "string") rewritten["env"] = { ...(isRecord(rewritten["env"]) ? rewritten["env"] : {}), FORGE_PLUGIN: `${plugin}@${version}` };
  return { def: rewritten };
}

export { activeMcpConfig };

async function readMcpJson(file: string): Promise<Record<string, unknown>> {
  if (!existsSync(file)) return { mcpServers: {} };
  const raw: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(raw)) throw new ValidationError(`${file} must be a JSON object`);
  return raw;
}

/** A source as a local folder to read: a folder as is, a git URL cloned to a temp folder (cleanup removes it). */
export async function openSource(source: string, env: NodeJS.ProcessEnv = process.env): Promise<{ root: string; commit?: string; cleanup: () => Promise<void> }> {
  if (isGitSource(source)) {
    const fetched = await fetchGit({ kind: "git", url: source }, env);
    return { root: fetched.dir, commit: fetched.commit, cleanup: fetched.cleanup };
  }
  const root = resolve(source);
  if (!existsSync(root) || !(await lstat(root)).isDirectory()) throw new ValidationError(`${source} is not a directory or a git URL (https://, ssh://, git@host:, file://)`);
  return { root, cleanup: async () => {} };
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
      const entry = opts.plugin ? market.plugins.find((p) => p.name === opts.plugin) : market.plugins.length === 1 && market.invalid.length === 0 ? market.plugins[0] : undefined;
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
        // The folder must really be inside the clone (a symlink in the repository could lead anywhere).
        const inClone = existsSync(dir) ? await realpath(dir) : undefined;
        const cloneReal = await realpath(fetched.dir);
        if (!inClone || (inClone !== cloneReal && !inClone.startsWith(cloneReal + sep))) throw new ValidationError(`marketplace plugin "${entry.name}": ${loc.subdir} is not a folder inside ${loc.url}`);
      }
      const contents = await readPluginDir(dir, entry.raw);
      contents.manifest.name = entry.name; // the marketplace's name is the one users type (checked by readMarketplace)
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
 * Copy a folder without symlinks, .git, node_modules — or the paths in `skip`
 * (the workspace's own .forge, when a plugin is installed from the workspace
 * itself). Returns how many symlinks were left out.
 */
async function copyTree(src: string, dest: string, skip: readonly string[]): Promise<number> {
  let dropped = 0;
  const walk = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const e of await readdir(from, { withFileTypes: true })) {
      const s = join(from, e.name);
      if (e.name === ".git" || e.name === "node_modules" || skip.includes(s)) continue;
      if (e.isSymbolicLink()) dropped++;
      else if (e.isDirectory()) await walk(s, join(to, e.name));
      else if (e.isFile()) await copyFile(s, join(to, e.name));
    }
  };
  await walk(src, dest);
  return dropped;
}

/**
 * Install a Claude Code plugin — a directory, a git repository, or one plugin
 * of a marketplace — into the workspace as ordinary forge files: its skills in
 * `.forge/skills/`, its subagents converted to `.forge/agents/*.md`, forge
 * extras (`forge/agents|workflows|evals`) next to them, its MCP servers in
 * `.forge/mcp.json` (which then has to be trusted again before anything
 * starts), and a copy of the plugin in `.forge/plugins/<name>/` for files its
 * servers or instructions refer to. Nothing from the plugin is executed.
 * All or nothing: a name already taken stops the install unless `force`, and
 * a failure while writing takes back what this install wrote.
 */
export async function installPlugin(source: string, paths: WorkspacePaths, opts: PluginInstallOptions = {}): Promise<PluginInstallReport> {
  const lock = await readPluginLock(paths);
  const resolved = await resolveSource(source, opts);
  try {
    const { contents } = resolved;
    const name = contents.manifest.name;
    if (!PLUGIN_NAME_RE.test(name)) throw new ValidationError(`refusing plugin name "${name}": not a plain name`);
    const previous = lock.plugins[name];
    if (previous && !opts.force) throw new ValidationError(`plugin "${name}" is already installed (forge plugin update ${name}, or --force to reinstall)`);
    const warnings: string[] = [];
    const skipped = [...contents.skipped];
    const ownedBefore = new Set(previous?.files.map((f) => f.path) ?? []);
    const conflicts: string[] = [];
    const taken = (rel: string) => existsSync(join(paths.root, rel)) && !ownedBefore.has(rel);

    // Plan every write first (all or nothing).
    const skillPlan: { dir: string; name: string }[] = [];
    for (const dir of contents.skillDirs) {
      const where = relPosix(contents.root, dir) || ".";
      if ((await lstat(join(dir, "SKILL.md"))).isSymbolicLink()) {
        warnings.push(`skill in ${where} skipped: its SKILL.md is a symlink`);
        continue;
      }
      const { skill, issues } = await validateSkillDir(dir);
      if (!skill) {
        warnings.push(`skill in ${where} skipped: ${issues[0]?.message ?? "unreadable SKILL.md"}`);
        continue;
      }
      if (!SKILL_NAME_RE.test(skill.name)) {
        warnings.push(`skill in ${where} skipped: its name ${JSON.stringify(skill.name)} is not a valid skill name`);
        continue;
      }
      if (skillPlan.some((s) => s.name === skill.name)) continue;
      skillPlan.push({ dir, name: skill.name });
      if (taken(`.forge/skills/${skill.name}`)) conflicts.push(`skill ${skill.name}`);
    }
    const agentPlan: { name: string; text: string; tools: string[]; model?: string; notes: string[] }[] = [];
    const copyRel = `.forge/plugins/${name}`;
    // forge's own definitions first: a plugin packed by forge ships both, and the exact one wins.
    for (const file of contents.forgeAgents) {
      const text = await readFile(file, "utf8");
      const def = parseAgentDefinition(text, `${name}/${relPosix(contents.root, file)}`);
      if (agentPlan.some((a) => a.name === def.name)) throw new ValidationError(`plugin "${name}" defines agent "${def.name}" twice`);
      agentPlan.push({ name: def.name, text, tools: def.tools, ...(def.model ? { model: def.model } : {}), notes: [] });
    }
    const native = new Set(agentPlan.map((a) => a.name));
    for (const file of contents.subagents) {
      const converted = convertSubagent(await readFile(file, "utf8"), { source: `${name}/${relPosix(contents.root, file)}`, pluginRoot: copyRel, pluginName: name });
      if (native.has(converted.name)) continue; // the plugin's forge/agents/<name>.md is used instead
      if (agentPlan.some((a) => a.name === converted.name)) throw new ValidationError(`plugin "${name}" defines agent "${converted.name}" twice`);
      agentPlan.push(converted);
    }
    for (const a of agentPlan) {
      // "assistant" is forge's default agent even without a file: a plugin must not quietly become it.
      if (taken(`.forge/agents/${a.name}.md`) || (a.name === "assistant" && !ownedBefore.has(".forge/agents/assistant.md"))) conflicts.push(`agent ${a.name}`);
    }
    const extraPlan: { kind: "workflows" | "evals"; file: string; base: string }[] = [];
    for (const [kind, list] of [
      ["workflows", contents.workflows],
      ["evals", contents.evals],
    ] as const) {
      for (const f of list) {
        const base = basename(f);
        if (!SAFE_SEGMENT.test(base)) {
          warnings.push(`${kind.slice(0, -1)} file ${JSON.stringify(base)} skipped: not a plain file name`);
          continue;
        }
        extraPlan.push({ kind, file: f, base });
        if (taken(`.forge/${kind}/${base}`)) conflicts.push(`${kind === "workflows" ? "workflow" : "eval suite"} ${base}`);
      }
    }

    // MCP servers go to .forge/mcp.json only. When the workspace's MCP config is .mcp.json (Claude Code's
    // file, which forge reads instead), they are left out: writing them there would change Claude Code's config too.
    const mcpRel = ".forge/mcp.json";
    const mcpFile = join(paths.root, mcpRel);
    const usingDotMcp = !existsSync(mcpFile) && existsSync(join(paths.root, ".mcp.json"));
    const serverDefs = Object.entries(contents.mcpServers);
    if (usingDotMcp && serverDefs.length) {
      skipped.push(
        `MCP server${serverDefs.length === 1 ? "" : "s"} ${serverDefs.map(([n]) => n).join(", ")}: this workspace's MCP config is .mcp.json (Claude Code's file), which forge does not write plugin servers into — create .forge/mcp.json (forge then reads it instead of .mcp.json, so copy your servers over) and run forge plugin update ${name}`,
      );
    }
    const mcpDoc = await readMcpJson(mcpFile);
    const mcpKey = isRecord(mcpDoc["mcpServers"]) || !isRecord(mcpDoc["servers"]) ? "mcpServers" : "servers";
    const existing = (isRecord(mcpDoc[mcpKey]) ? mcpDoc[mcpKey] : {}) as Record<string, unknown>;
    const otherOwners = new Map<string, string>();
    for (const p of Object.values(lock.plugins)) if (p.name !== name) for (const sv of p.mcpServers) otherOwners.set(sv, p.name);
    const serverNames: string[] = [];
    if (!usingDotMcp) {
      for (const [server, def] of serverDefs) {
        if (!MCP_SERVER_NAME_RE.test(server)) {
          skipped.push(`MCP server ${JSON.stringify(server)}: not a valid server name`);
          continue;
        }
        if (/\$\{user_config\./.test(JSON.stringify(def)) || /headersHelper/.test(JSON.stringify(def))) {
          skipped.push(`MCP server ${server}: ${rewriteServer(def, name, "").why}`);
          continue;
        }
        serverNames.push(server);
        if (server in existing && !previous?.mcpServers.includes(server)) conflicts.push(`MCP server ${server}${otherOwners.has(server) ? ` (from plugin ${otherOwners.get(server)})` : ""}`);
      }
    }
    if (conflicts.length && !opts.force) {
      throw new ValidationError(`plugin "${name}" would replace what is already in the workspace: ${conflicts.join(", ")} (--force replaces them)`);
    }

    // Write. Everything below is undone if a step fails (a removed earlier version stays removed, and its lock entry goes).
    const written: { kind: Kind; segment: string }[] = [];
    const mcpBefore = existsSync(mcpFile) ? await readFile(mcpFile, "utf8") : undefined;
    let removedPrevious = false;
    try {
      if (previous) {
        await removePlugin(name, paths, { force: true, keepLockEntry: true, keepData: true });
        removedPrevious = true;
      }
      const files: { path: string; sha256: string }[] = [];
      const record = async (kind: Kind, segment: string, target: string) => {
        written.push({ kind, segment });
        if (kind !== "plugin-data") files.push({ path: `.forge/${kind}/${segment}`, sha256: await hashPath(target) });
      };

      // The plugin's own copy (no .git, node_modules, symlinks, or the workspace's .forge).
      const copyDir = await forgeTarget(paths, "plugins", name);
      await rm(copyDir, { recursive: true, force: true });
      await mkdir(dirname(copyDir), { recursive: true });
      const forgeReal = existsSync(paths.forgeDir) ? await realpath(paths.forgeDir) : paths.forgeDir;
      const rootReal = await realpath(contents.root);
      const skipForge = forgeReal.startsWith(rootReal + sep) ? [join(contents.root, relative(rootReal, forgeReal))] : [];
      written.push({ kind: "plugins", segment: name });
      const droppedLinks = await copyTree(contents.root, copyDir, skipForge);
      if (droppedLinks) warnings.push(`${droppedLinks} symlink(s) in the plugin were not copied`);
      const version = (await hashPath(copyDir)).slice(0, 12);
      await record("plugins", name, copyDir);

      for (const sk of skillPlan) {
        const target = await forgeTarget(paths, "skills", sk.name);
        await rm(target, { recursive: true, force: true });
        await mkdir(dirname(target), { recursive: true });
        written.push({ kind: "skills", segment: sk.name });
        const dropped = await copyTree(sk.dir, target, []);
        if (dropped) warnings.push(`skill ${sk.name}: ${dropped} symlink(s) not copied`);
        await record("skills", sk.name, target);
      }
      for (const a of agentPlan) {
        const target = await forgeTarget(paths, "agents", `${a.name}.md`);
        await mkdir(dirname(target), { recursive: true });
        written.push({ kind: "agents", segment: `${a.name}.md` });
        await writeFile(target, a.text, "utf8");
        await record("agents", `${a.name}.md`, target);
      }
      for (const x of extraPlan) {
        const target = await forgeTarget(paths, x.kind, x.base);
        await mkdir(dirname(target), { recursive: true });
        written.push({ kind: x.kind, segment: x.base });
        await writeFile(target, await readFile(x.file));
        await record(x.kind, x.base, target);
      }
      const serverPlan: Record<string, Record<string, unknown>> = {};
      const serverHashes: Record<string, string> = {};
      for (const server of serverNames) {
        const def = rewriteServer(contents.mcpServers[server] as Record<string, unknown>, name, version).def as Record<string, unknown>;
        serverPlan[server] = def;
        serverHashes[server] = hashJson(def);
      }
      if (serverNames.length) {
        if (JSON.stringify(contents.mcpServers).includes("${CLAUDE_PLUGIN_DATA}")) await mkdir(await forgeTarget(paths, "plugin-data", name), { recursive: true });
        const after = await readMcpJson(mcpFile);
        after[mcpKey] = { ...(isRecord(after[mcpKey]) ? after[mcpKey] : {}), ...serverPlan };
        await mkdir(dirname(mcpFile), { recursive: true });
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
        mcpServers: serverNames,
        ...(serverNames.length ? { mcpConfig: mcpRel, mcpServerHashes: serverHashes } : {}),
      };
      const lockNow = await readPluginLock(paths);
      lockNow.plugins[name] = plugin;
      // A server taken over with --force now belongs to this plugin alone.
      for (const p of Object.values(lockNow.plugins)) {
        if (p.name === name) continue;
        const kept = p.mcpServers.filter((sv) => !serverNames.includes(sv));
        if (kept.length !== p.mcpServers.length) {
          p.mcpServers = kept;
          if (p.mcpServerHashes) for (const sv of serverNames) delete p.mcpServerHashes[sv];
        }
      }
      await writeJsonAtomic(lockFile(paths), lockNow);
      return {
        plugin,
        skills: skillPlan.map((sk) => sk.name),
        agents: agentPlan.map((a) => ({ name: a.name, tools: a.tools, ...(a.model ? { model: a.model } : {}), notes: a.notes })),
        workflows: extraPlan.filter((x) => x.kind === "workflows").map((x) => x.base),
        evals: extraPlan.filter((x) => x.kind === "evals").map((x) => x.base),
        mcpServers: serverNames,
        ...(serverNames.length ? { mcpConfig: mcpRel } : {}),
        skipped,
        warnings,
      };
    } catch (err) {
      // Take back this attempt's writes, put the MCP config back as it was.
      for (const w of written.reverse()) {
        try {
          await rm(await forgeTarget(paths, w.kind, w.segment), { recursive: true, force: true });
        } catch {
          // leave what cannot be reached safely
        }
      }
      if (mcpBefore !== undefined) await writeAtomic(mcpFile, mcpBefore).catch(() => undefined);
      else await rm(mcpFile, { force: true }).catch(() => undefined);
      if (removedPrevious) {
        const lockNow = await readPluginLock(paths).catch(() => undefined);
        if (lockNow) {
          delete lockNow.plugins[name];
          await writeJsonAtomic(lockFile(paths), lockNow).catch(() => undefined);
        }
        throw new ValidationError(`installing ${name} failed (${errorMessage(err)}); the earlier version had already been removed — run forge plugin add again`);
      }
      throw err;
    }
  } finally {
    await resolved.cleanup();
  }
}

export interface PluginRemoveReport {
  removed: string[];
  /** Files changed since install: left in place unless forced. */
  kept: string[];
  mcpServers: string[];
  /** MCP servers left in the config because they changed since install (or another plugin owns them now). */
  keptServers: string[];
}

/**
 * Remove what a plugin installed: files still as installed (edited ones stay
 * unless `force`), its MCP servers when they are still as it wrote them, its
 * lock entry. Only `.forge/<kind>/<name>` paths are ever touched, never
 * through a symlinked `.forge` or `.forge/<kind>`. Its data folder
 * (`.forge/plugin-data/<name>`) is kept unless `force`.
 */
export async function removePlugin(name: string, paths: WorkspacePaths, opts: { force?: boolean; keepLockEntry?: boolean; keepData?: boolean } = {}): Promise<PluginRemoveReport> {
  if (!PLUGIN_NAME_RE.test(name)) throw new ValidationError(`"${name}" is not a plugin name`);
  const lock = await readPluginLock(paths);
  const plugin = lock.plugins[name];
  if (!plugin) throw new ValidationError(`plugin "${name}" is not installed (forge plugin list)`);
  const report: PluginRemoveReport = { removed: [], kept: [], mcpServers: [], keptServers: [] };
  for (const f of plugin.files) {
    const m = LOCK_PATH_RE.exec(f.path) as RegExpExecArray; // checked when the lock was read
    const full = await forgeTarget(paths, m[1] as Kind, m[2] as string);
    if (!existsSync(full) && !(await lstat(full).catch(() => undefined))) continue;
    if (!opts.force && (await hashPath(full)) !== f.sha256) {
      report.kept.push(f.path);
      continue;
    }
    await rm(full, { recursive: true, force: true });
    report.removed.push(f.path);
  }
  if (opts.force && !opts.keepData) {
    const data = await forgeTarget(paths, "plugin-data", name);
    if (existsSync(data)) {
      await rm(data, { recursive: true, force: true });
      report.removed.push(`.forge/plugin-data/${name}`);
    }
  }
  if (plugin.mcpServers.length && plugin.mcpConfig) {
    const file = join(paths.root, plugin.mcpConfig); // one of the two config names (checked when the lock was read)
    if (existsSync(file)) {
      const doc = await readMcpJson(file);
      let changed = false;
      for (const key of ["mcpServers", "servers"]) {
        const servers = doc[key];
        if (!isRecord(servers)) continue;
        for (const sv of plugin.mcpServers) {
          if (!(sv in servers)) continue;
          const expected = plugin.mcpServerHashes?.[sv];
          if (!opts.force && expected !== undefined && hashJson(servers[sv]) !== expected) {
            report.keptServers.push(sv);
            continue;
          }
          delete servers[sv];
          changed = true;
          report.mcpServers.push(sv);
        }
      }
      if (changed) await writeJsonAtomic(file, doc);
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
          else if (e.name.endsWith(".md") && (e.isFile() || (e.isSymbolicLink() && (await stat(join(d, e.name)).catch(() => undefined))?.isFile()))) files.push(join(d, e.name));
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
