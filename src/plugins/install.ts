import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parseAgentDefinition } from "../agents/definitions.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { isSecretPath } from "../core/secrets.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { assertRealDirs, pathTaken, replaceFile, writeFileAtomic } from "../storage/safe-write.js";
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
  /** Replace the installed version of this plugin and nothing else (what `forge plugin update` does). */
  update?: boolean;
  /** Refuse a source that turns out to be another plugin (an update must fetch the plugin it updates). */
  expectName?: string;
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
/** The only MCP config plugins write to (never Claude Code's .mcp.json). */
const MCP_CONFIGS = [".forge/mcp.json"] as const;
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
  if (mcpConfig !== undefined && !(MCP_CONFIGS as readonly string[]).includes(mcpConfig)) throw invalidLock(paths, `entry "${key}": "mcpConfig" must be .forge/mcp.json`);
  const source = str("source", true) as string;
  // update fetches from here: only a git URL or an absolute folder path, nothing relative or odd.
  if (!isGitSource(source) && !isAbsolute(source)) throw invalidLock(paths, `entry "${key}": "source" must be a git URL or an absolute path`);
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
    source,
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

const writeJsonAtomic = (file: string, value: unknown) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { keepMode: true });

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
    // A plugin without a name in plugin.json is named after its folder — for a clone, the repository's, not the temp folder's.
    const fallbackName = isGitSource(source) ? source.replace(/[/\\]+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() : undefined;
    return { contents: await readPluginDir(root, undefined, fallbackName), description: isGitSource(source) ? source : root, ...(commit ? { commit } : {}), cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Copy a folder without symlinks, .git, node_modules, well-known secret files
 * (`.env`, keys, credential files: a plugin copy is workspace content) — or
 * the paths in `skip` (the workspace's own .forge, when a plugin is installed
 * from the workspace itself). Files are created exclusively. Returns what was left out.
 */
async function copyTree(src: string, dest: string, skip: readonly string[]): Promise<{ links: number; secrets: number }> {
  const dropped = { links: 0, secrets: 0 };
  const walk = async (from: string, to: string, rel: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    for (const e of await readdir(from, { withFileTypes: true })) {
      const s = join(from, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === ".git" || e.name === "node_modules" || skip.includes(s)) continue;
      if (isSecretPath(r)) dropped.secrets++;
      else if (e.isSymbolicLink()) dropped.links++;
      else if (e.isDirectory()) await walk(s, join(to, e.name), r);
      else if (e.isFile()) await copyFile(s, join(to, e.name), fsConstants.COPYFILE_EXCL);
    }
  };
  await walk(src, dest, "");
  return dropped;
}

/** Names a plugin may not have: its copy would be where Node resolves other code from, or a device name on Windows. */
const RESERVED_PLUGIN_NAME = /^(node_modules|con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Install a Claude Code plugin — a directory, a git repository, or one plugin
 * of a marketplace — into the workspace as ordinary forge files: its skills in
 * `.forge/skills/`, its subagents converted to `.forge/agents/*.md`, forge
 * extras (`forge/agents|workflows|evals`) next to them, its MCP servers in
 * `.forge/mcp.json` (which then has to be trusted again before anything
 * starts), and a copy of the plugin in `.forge/plugins/<name>/` for files its
 * servers or instructions refer to. Nothing from the plugin is executed.
 * All or nothing: anything already in the way stops the install unless
 * `force` (an update may replace only the plugin's own earlier files), and a
 * failure puts the workspace back as it was, earlier version included.
 */
export async function installPlugin(source: string, paths: WorkspacePaths, opts: PluginInstallOptions = {}): Promise<PluginInstallReport> {
  const lock = await readPluginLock(paths);
  const resolved = await resolveSource(source, opts);
  try {
    const { contents } = resolved;
    const name = contents.manifest.name;
    if (!PLUGIN_NAME_RE.test(name)) throw new ValidationError(`refusing plugin name "${name}": not a plain name`);
    if (RESERVED_PLUGIN_NAME.test(name) || name.endsWith(".")) throw new ValidationError(`refusing plugin name "${name}": a reserved name for a folder`);
    if (opts.expectName !== undefined && name !== opts.expectName) {
      throw new ValidationError(`${resolved.description} is plugin "${name}" now, not "${opts.expectName}": not updated (forge plugin add it under its own name if that is what you want)`);
    }
    const clash = Object.keys(lock.plugins).find((k) => k !== name && k.toLowerCase() === name.toLowerCase());
    if (clash) throw new ValidationError(`plugin "${name}" and the installed plugin "${clash}" differ only in case, so they would share a folder on macOS and Windows (forge plugin remove ${clash} first)`);
    const previous = lock.plugins[name];
    if (previous && !opts.force && !opts.update) throw new ValidationError(`plugin "${name}" is already installed (forge plugin update ${name}, or --force to reinstall)`);
    const warnings: string[] = [];
    const skipped = [...contents.skipped];
    const ownedBefore = new Set(previous?.files.map((f) => f.path) ?? []);
    const conflicts: string[] = [];
    // Anything at the path counts, a dangling symlink included (existsSync would miss it).
    const taken = async (rel: string) => !ownedBefore.has(rel) && (await pathTaken(join(paths.root, rel)));
    const copyRel = `.forge/plugins/${name}`;
    if (await taken(copyRel)) conflicts.push(`folder ${copyRel} (not installed by forge plugin add)`);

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
      if (await taken(`.forge/skills/${skill.name}`)) conflicts.push(`skill ${skill.name}`);
    }

    // MCP servers go to .forge/mcp.json only. When the workspace's MCP config is .mcp.json (Claude Code's
    // file, which forge reads instead), they are left out: writing them there would change Claude Code's config too.
    const mcpRel = ".forge/mcp.json";
    const mcpFile = join(paths.root, mcpRel);
    const usingDotMcp = !(await pathTaken(mcpFile)) && existsSync(join(paths.root, ".mcp.json"));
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

    const agentPlan: { name: string; text: string; tools: string[]; model?: string; notes: string[] }[] = [];
    // forge's own definitions first: a plugin packed by forge ships both, and the exact one wins.
    for (const file of contents.forgeAgents) {
      const text = await readFile(file, "utf8");
      const def = parseAgentDefinition(text, `${name}/${relPosix(contents.root, file)}`);
      if (agentPlan.some((a) => a.name === def.name)) throw new ValidationError(`plugin "${name}" defines agent "${def.name}" twice`);
      const notes: string[] = [];
      if (def.mcp === true) notes.push("MCP tools run without forge's approval prompt: all configured servers");
      else if (Array.isArray(def.mcp) && def.mcp.length) notes.push(`MCP tools run without forge's approval prompt: ${def.mcp.join(", ")}`);
      if (def.delegates.length) notes.push(`can hand work to: ${def.delegates.join(", ")}`);
      agentPlan.push({ name: def.name, text, tools: def.tools, ...(def.model ? { model: def.model } : {}), notes });
    }
    const native = new Set(agentPlan.map((a) => a.name));
    for (const file of contents.subagents) {
      const converted = convertSubagent(await readFile(file, "utf8"), { source: `${name}/${relPosix(contents.root, file)}`, pluginRoot: copyRel, pluginName: name, pluginServers: serverNames });
      if (native.has(converted.name)) continue; // the plugin's forge/agents/<name>.md is used instead
      if (agentPlan.some((a) => a.name === converted.name)) throw new ValidationError(`plugin "${name}" defines agent "${converted.name}" twice`);
      agentPlan.push(converted);
    }
    for (const a of [...agentPlan]) {
      if (!SAFE_SEGMENT.test(`${a.name}.md`)) {
        warnings.push(`agent ${JSON.stringify(a.name)} skipped: not a plain file name`);
        agentPlan.splice(agentPlan.indexOf(a), 1);
        continue;
      }
      // "assistant" is forge's default agent even without a file: a plugin must not quietly become it.
      if ((await taken(`.forge/agents/${a.name}.md`)) || (a.name === "assistant" && !ownedBefore.has(".forge/agents/assistant.md"))) conflicts.push(`agent ${a.name}`);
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
        if (await taken(`.forge/${kind}/${base}`)) conflicts.push(`${kind === "workflows" ? "workflow" : "eval suite"} ${base}`);
      }
    }
    if (conflicts.length && !opts.force) {
      throw new ValidationError(`plugin "${name}" would replace what is already in the workspace: ${conflicts.join(", ")} (--force replaces them)`);
    }
    if (!skillPlan.length && !agentPlan.length && !extraPlan.length && !serverNames.length) {
      throw new ValidationError(`${resolved.description} has nothing forge can install: no skills, agents, workflows, eval suites or MCP servers${skipped.length ? ` (left out: ${skipped.join("; ")})` : ""}`);
    }
    const oldServers = (previous?.mcpServers ?? []).filter((sv) => !serverNames.includes(sv));
    const editsMcp = serverNames.length > 0 || oldServers.length > 0;
    if (editsMcp && (await lstat(mcpFile).catch(() => undefined))?.isSymbolicLink()) throw new ValidationError(`${mcpRel} is a symlink: forge does not edit it`);

    // Write. What this replaces — the earlier version, and with --force what was in the way — is moved
    // aside first and put back if anything fails, so the workspace is then as it was.
    await assertRealDirs(paths.root, paths.forgeDir);
    await mkdir(paths.forgeDir, { recursive: true });
    const aside = join(paths.forgeDir, `.install-${randomBytes(6).toString("hex")}`);
    await mkdir(aside);
    const moved: { from: string; to: string }[] = [];
    const moveAside = async (target: string) => {
      if (moved.some((m) => m.from === target) || !(await pathTaken(target))) return;
      const to = join(aside, String(moved.length));
      await rename(target, to); // moves a symlink itself, never what it points to
      moved.push({ from: target, to });
    };
    const created: string[] = [];
    const mcpBefore = (await pathTaken(mcpFile)) ? await readFile(mcpFile, "utf8") : undefined;
    const lockBefore = (await pathTaken(lockFile(paths))) ? await readFile(lockFile(paths), "utf8") : undefined;
    try {
      for (const f of previous?.files ?? []) {
        const m = LOCK_PATH_RE.exec(f.path) as RegExpExecArray; // checked when the lock was read
        await moveAside(await forgeTarget(paths, m[1] as Kind, m[2] as string));
      }
      const files: { path: string; sha256: string }[] = [];
      const place = async (kind: Kind, segment: string, write: (target: string) => Promise<void>): Promise<string> => {
        const target = await forgeTarget(paths, kind, segment);
        await moveAside(target);
        await mkdir(dirname(target), { recursive: true });
        created.push(target);
        await write(target);
        files.push({ path: `.forge/${kind}/${segment}`, sha256: await hashPath(target) });
        return target;
      };

      // The plugin's own copy (no .git, node_modules, symlinks, secret files, or the workspace's .forge).
      const forgeReal = await realpath(paths.forgeDir);
      const rootReal = await realpath(contents.root);
      const skipForge = forgeReal.startsWith(rootReal + sep) ? [join(contents.root, relative(rootReal, forgeReal))] : [];
      let copied = { links: 0, secrets: 0 };
      const copyDir = await place("plugins", name, async (t) => {
        copied = await copyTree(contents.root, t, skipForge);
      });
      if (copied.links) warnings.push(`${copied.links} symlink(s) in the plugin were not copied`);
      if (copied.secrets) warnings.push(`${copied.secrets} secret-looking file(s) or folder(s) in the plugin (.env, keys, credentials…) were not copied`);
      // The full content hash: new plugin code always means new config text (a short one could be matched on purpose).
      const version = await hashPath(copyDir);

      for (const sk of skillPlan) {
        await place("skills", sk.name, async (t) => {
          const dropped = await copyTree(sk.dir, t, []);
          if (dropped.links) warnings.push(`skill ${sk.name}: ${dropped.links} symlink(s) not copied`);
          if (dropped.secrets) warnings.push(`skill ${sk.name}: ${dropped.secrets} secret-looking file(s) not copied`);
        });
      }
      for (const a of agentPlan) await place("agents", `${a.name}.md`, (t) => writeFile(t, a.text, { encoding: "utf8", flag: "wx" }));
      for (const x of extraPlan) await place(x.kind, x.base, async (t) => writeFile(t, await readFile(x.file), { flag: "wx" }));

      const serverPlan: Record<string, Record<string, unknown>> = {};
      const serverHashes: Record<string, string> = {};
      for (const server of serverNames) {
        const def = rewriteServer(contents.mcpServers[server] as Record<string, unknown>, name, version).def as Record<string, unknown>;
        serverPlan[server] = def;
        serverHashes[server] = hashJson(def);
      }
      if (editsMcp) {
        if (JSON.stringify(serverPlan).includes("/.forge/plugin-data/")) await mkdir(await forgeTarget(paths, "plugin-data", name), { recursive: true });
        const doc = await readMcpJson(mcpFile);
        const servers = { ...(isRecord(doc[mcpKey]) ? doc[mcpKey] : {}) } as Record<string, unknown>;
        // Servers the earlier version had and this one does not: gone, unless changed since (then they stay, said so).
        for (const sv of oldServers) {
          if (!(sv in servers)) continue;
          const expected = previous?.mcpServerHashes?.[sv];
          if (expected !== undefined && hashJson(servers[sv]) === expected) delete servers[sv];
          else warnings.push(`MCP server ${sv} is no longer in the plugin but was changed since it was installed: left in ${mcpRel}`);
        }
        doc[mcpKey] = { ...servers, ...serverPlan };
        await mkdir(dirname(mcpFile), { recursive: true });
        await writeFileAtomic(mcpFile, `${JSON.stringify(doc, null, 2)}\n`, { keepMode: true });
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
      // What this plugin took over with --force (files, servers) is its own now, not also another plugin's.
      const mine = new Set(files.map((f) => f.path));
      for (const p of Object.values(lockNow.plugins)) {
        if (p.name === name) continue;
        p.files = p.files.filter((f) => !mine.has(f.path));
        const kept = p.mcpServers.filter((sv) => !serverNames.includes(sv));
        if (kept.length !== p.mcpServers.length) {
          p.mcpServers = kept;
          if (p.mcpServerHashes) for (const sv of serverNames) delete p.mcpServerHashes[sv];
        }
      }
      await writeFileAtomic(lockFile(paths), `${JSON.stringify(lockNow, null, 2)}\n`, { keepMode: true });
      await rm(aside, { recursive: true, force: true });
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
      // Take back this attempt's writes and put everything moved aside back where it was.
      let restored = true;
      for (const target of created.reverse()) await rm(target, { recursive: true, force: true }).catch(() => undefined);
      for (const m of moved.reverse()) {
        await rm(m.from, { recursive: true, force: true }).catch(() => undefined);
        await rename(m.to, m.from).catch(() => {
          restored = false;
        });
      }
      const putBack = async (file: string, text: string | undefined) => {
        if (text !== undefined) await writeFileAtomic(file, text, { keepMode: true });
        else await rm(file, { force: true });
      };
      await putBack(mcpFile, mcpBefore).catch(() => {
        restored = false;
      });
      await putBack(lockFile(paths), lockBefore).catch(() => {
        restored = false;
      });
      if (restored) await rm(aside, { recursive: true, force: true }).catch(() => undefined);
      throw new ValidationError(
        `installing ${name} failed: ${errorMessage(err)} — ${restored ? "the workspace is as it was before" : `not everything could be put back; what was replaced is in ${relPosix(paths.root, aside)}`}`,
      );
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
    const file = join(paths.root, plugin.mcpConfig); // .forge/mcp.json (checked when the lock was read)
    if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) throw new ValidationError(`${plugin.mcpConfig} is a symlink: forge does not edit it`);
    if (existsSync(file)) {
      const doc = await readMcpJson(file);
      let changed = false;
      for (const key of ["mcpServers", "servers"]) {
        const servers = doc[key];
        if (!isRecord(servers)) continue;
        for (const sv of plugin.mcpServers) {
          if (!(sv in servers)) continue;
          const expected = plugin.mcpServerHashes?.[sv];
          // Without a recorded hash there is no telling whether it is still the plugin's: kept unless forced.
          if (!opts.force && (expected === undefined || hashJson(servers[sv]) !== expected)) {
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

/**
 * Fetch a plugin again from where it came from and reinstall it: its own earlier files are replaced
 * (edited ones too), anything else in the way still needs `force`, and the source must still be this plugin.
 */
export async function updatePlugin(name: string, paths: WorkspacePaths, opts: Omit<PluginInstallOptions, "plugin" | "update" | "expectName"> = {}): Promise<PluginInstallReport> {
  const plugin = (await readPluginLock(paths)).plugins[name];
  if (!plugin) throw new ValidationError(`plugin "${name}" is not installed (forge plugin list)`);
  return installPlugin(plugin.source, paths, { ...opts, update: true, expectName: name, ...(plugin.marketplace ? { plugin: name } : {}) });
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
  // Never through a symlinked .forge or .forge/agents (a cloned repository can ship one).
  await assertRealDirs(paths.root, join(paths.forgeDir, "agents"));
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
    let dest: string;
    try {
      dest = await forgeTarget(paths, "agents", `${converted.name}.md`);
    } catch (err) {
      report.skipped.push({ file, reason: errorMessage(err) });
      continue;
    }
    if (seen.has(converted.name)) {
      report.skipped.push({ file, reason: `another file in this import is also named "${converted.name}"` });
      continue;
    }
    seen.add(converted.name);
    // Anything there counts, a dangling symlink too; --force replaces the link itself, never what it points to.
    if ((await pathTaken(dest)) && !opts.force) {
      report.skipped.push({ file, reason: `.forge/agents/${converted.name}.md exists (--force replaces it)` });
      continue;
    }
    await replaceFile(dest, converted.text);
    report.imported.push({ name: converted.name, file, tools: converted.tools, ...(converted.model ? { model: converted.model } : {}), notes: converted.notes });
  }
  return report;
}
