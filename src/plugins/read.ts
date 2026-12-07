import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorMessage, ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { findSkillDirs } from "../skills/install.js";

/** What a plugin says about itself (`.claude-plugin/plugin.json`, or its marketplace entry). */
export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  repository?: string;
  license?: string;
}

/** The parts of a Claude Code plugin forge can use, found on disk. */
export interface PluginContents {
  root: string;
  manifest: PluginManifest;
  /** Directories that hold a SKILL.md. */
  skillDirs: string[];
  /** Claude Code subagents (converted on install). */
  subagents: string[];
  /** forge-native extras: `forge/agents/*.md`, `forge/workflows/*.yaml`, `forge/evals/*.yaml`. */
  forgeAgents: string[];
  workflows: string[];
  evals: string[];
  /** MCP servers by name, as written (`${CLAUDE_PLUGIN_ROOT}` not yet rewritten). */
  mcpServers: Record<string, Record<string, unknown>>;
  /** Components forge does not install, with why. */
  skipped: string[];
}

export const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MANIFEST = join(".claude-plugin", "plugin.json");
export const MARKETPLACE_FILE = join(".claude-plugin", "marketplace.json");

/**
 * A plugin's own metadata file (plugin.json, marketplace.json), or undefined when there is none.
 * Only a regular file inside `root` is read: a symlink could make the user's own ~/.claude.json
 * (MCP servers with their tokens) look like the plugin's.
 */
async function ownFile(root: string, rel: string): Promise<string | undefined> {
  const file = join(root, rel);
  const st = await lstat(file).catch(() => undefined);
  if (!st) return undefined;
  const rootReal = await realpath(root);
  const real = await realpath(file).catch(() => undefined);
  if (!st.isFile() || !real || !real.startsWith(rootReal + sep)) throw new ValidationError(`${rel} is a symlink or not a file inside the plugin: forge reads only the plugin's own`);
  return file;
}

async function readJson(file: string, what: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new ValidationError(`${what}: ${errorMessage(err)}`);
  }
}

/** `./x` inside `root` (no absolute paths, no escaping through `..` or symlinks). */
export async function insidePath(root: string, p: string, what: string): Promise<string> {
  if (typeof p !== "string" || isAbsolute(p) || !(p === "." || p.startsWith("./"))) throw new ValidationError(`${what}: "${String(p)}" must be a relative path starting with ./`);
  const full = resolve(root, p);
  const rootReal = await realpath(root);
  const real = await realpath(full).catch(() => undefined);
  if (!real) throw new ValidationError(`${what}: ${p} does not exist`);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) throw new ValidationError(`${what}: ${p} points outside the plugin`);
  return full;
}

/**
 * A component at its default place (`skills/`, `agents/`, `.mcp.json`, `forge/…`), or undefined when
 * there is none — or when it is a symlink leading out of the plugin (said in `skipped`): a plugin
 * must not be able to install the user's own files (~/.claude.json, ~/.claude/skills) as its own.
 */
async function localComponent(root: string, rel: string, skipped: string[]): Promise<string | undefined> {
  const p = join(root, rel);
  let real: string;
  try {
    real = await realpath(p);
  } catch {
    return undefined;
  }
  const rootReal = await realpath(root);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    skipped.push(`${rel} (a symlink pointing outside the plugin)`);
    return undefined;
  }
  return p;
}

const paths = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function mdFiles(dir: string, recursive: boolean): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isFile() && e.name.endsWith(".md")) out.push(p);
      else if (recursive && e.isDirectory() && !e.name.startsWith(".")) await walk(p);
    }
  };
  await walk(dir);
  return out;
}

async function filesWith(dir: string, exts: readonly string[]): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isFile() && exts.some((x) => e.name.endsWith(x)))
      .map((e) => join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function serversOf(raw: unknown, what: string): Record<string, Record<string, unknown>> {
  if (!isRecord(raw)) throw new ValidationError(`${what}: MCP servers must be an object`);
  const map = isRecord(raw["mcpServers"]) ? raw["mcpServers"] : raw;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, def] of Object.entries(map)) {
    if (!isRecord(def)) throw new ValidationError(`${what}: MCP server "${name}" must be an object`);
    out[name] = def;
  }
  return out;
}

/**
 * Read a Claude Code plugin directory: `.claude-plugin/plugin.json` (optional)
 * and the default component folders at the plugin root — `skills/`, `agents/`,
 * `.mcp.json` — plus custom paths from the manifest (skills add to the
 * default folder, agents replace it, mcpServers merge), and forge's own extras
 * under `forge/`. Nothing in the plugin is executed. `entry` is the
 * marketplace entry that named this plugin, if any: its fields stand in for a
 * missing manifest.
 */
export async function readPluginDir(root: string, entry?: Record<string, unknown>, fallbackName?: string): Promise<PluginContents> {
  const dir = resolve(root);
  if (!existsSync(dir) || !(await lstat(dir)).isDirectory()) throw new ValidationError(`${root} is not a directory`);
  const manifestFile = await ownFile(dir, MANIFEST);
  const own = manifestFile ? await readJson(manifestFile, MANIFEST) : undefined;
  if (own !== undefined && !isRecord(own)) throw new ValidationError(`${MANIFEST} must be a JSON object`);
  // Without plugin.json the marketplace entry is the manifest; with one, the entry's component fields add to it.
  const raw: Record<string, unknown> = own ? { ...own } : { ...(entry ?? {}) };
  if (own && entry) {
    for (const key of ["skills", "agents", "commands"] as const) {
      const extra = paths(entry[key]);
      if (extra.length) raw[key] = [...paths(own[key]), ...extra];
    }
    if (entry["mcpServers"] !== undefined) raw["mcpServers"] = [...(Array.isArray(own["mcpServers"]) ? own["mcpServers"] : own["mcpServers"] !== undefined ? [own["mcpServers"]] : []), entry["mcpServers"]];
    if (entry["hooks"] !== undefined) raw["hooks"] = entry["hooks"];
    if (entry["lspServers"] !== undefined) raw["lspServers"] = entry["lspServers"];
  }
  const name = typeof raw["name"] === "string" ? raw["name"] : typeof entry?.["name"] === "string" ? (entry["name"] as string) : (fallbackName ?? basename(dir));
  if (!PLUGIN_NAME_RE.test(name)) throw new ValidationError(`plugin name "${name}" must be letters, digits, ., _ and - (at most 64)`);
  const author = raw["author"];
  const manifest: PluginManifest = {
    name,
    ...(typeof raw["version"] === "string" ? { version: raw["version"] } : typeof entry?.["version"] === "string" ? { version: entry["version"] as string } : {}),
    ...(typeof raw["description"] === "string" ? { description: raw["description"] } : typeof entry?.["description"] === "string" ? { description: entry["description"] as string } : {}),
    ...(isRecord(author) && typeof author["name"] === "string" ? { author: author["name"] } : typeof author === "string" ? { author } : {}),
    ...(typeof raw["homepage"] === "string" ? { homepage: raw["homepage"] } : {}),
    ...(typeof raw["repository"] === "string" ? { repository: raw["repository"] } : {}),
    ...(typeof raw["license"] === "string" ? { license: raw["license"] } : {}),
  };
  const skipped: string[] = [];

  // Skills: skills/ plus manifest paths; a plugin that is one skill (SKILL.md at its root) is that skill.
  const defaultSkills = await localComponent(dir, "skills", skipped);
  const skillRoots = defaultSkills ? [defaultSkills] : [];
  for (const p of paths(raw["skills"])) skillRoots.push(await insidePath(dir, p, "plugin.json skills"));
  const skillDirs = new Set<string>();
  for (const r of skillRoots) {
    if (existsSync(join(r, "SKILL.md"))) skillDirs.add(r);
    else if (existsSync(r)) for (const d of await findSkillDirs(r)) skillDirs.add(d);
  }
  if (skillDirs.size === 0 && !existsSync(join(dir, "skills")) && existsSync(join(dir, "SKILL.md"))) skillDirs.add(dir);

  // Subagents: agents/ (subfolders too) unless the manifest lists its own files.
  let subagents: string[];
  const agentPaths = paths(raw["agents"]);
  if (agentPaths.length) {
    subagents = [];
    for (const p of agentPaths) {
      const full = await insidePath(dir, p, "plugin.json agents");
      if ((await lstat(full)).isDirectory()) subagents.push(...(await mdFiles(full, true)));
      else if (full.endsWith(".md")) subagents.push(full);
      else throw new ValidationError(`plugin.json agents: ${p} is neither a .md file nor a folder`);
    }
  } else {
    const agentsDir = await localComponent(dir, "agents", skipped);
    subagents = agentsDir ? await mdFiles(agentsDir, true) : [];
  }

  // MCP servers: .mcp.json merged with the manifest's (later names win).
  let mcpServers: Record<string, Record<string, unknown>> = {};
  const mcpFile = await localComponent(dir, ".mcp.json", skipped);
  if (mcpFile) mcpServers = serversOf(await readJson(mcpFile, ".mcp.json"), ".mcp.json");
  for (const item of Array.isArray(raw["mcpServers"]) ? raw["mcpServers"] : raw["mcpServers"] !== undefined ? [raw["mcpServers"]] : []) {
    if (typeof item === "string") {
      if (/\.(mcpb|dxt)$/i.test(item) || /^https?:/i.test(item)) {
        skipped.push(`MCP bundle ${item} (bundles are not supported; add the server with forge mcp add)`);
        continue;
      }
      const file = await insidePath(dir, item, "plugin.json mcpServers");
      mcpServers = { ...mcpServers, ...serversOf(await readJson(file, item), item) };
    } else mcpServers = { ...mcpServers, ...serversOf(item, "plugin.json mcpServers") };
  }

  // What forge leaves out, said out loud.
  const commands = paths(raw["commands"]).length || isRecord(raw["commands"]) ? -1 : (await mdFiles(join(dir, "commands"), true)).length;
  if (commands !== 0) skipped.push(`${commands > 0 ? `${commands} ` : ""}slash command${commands === 1 ? "" : "s"} (forge has no slash commands; skills cover the same ground)`);
  if (existsSync(join(dir, "hooks", "hooks.json")) || raw["hooks"] !== undefined) skipped.push("hooks (forge never runs a plugin's hooks)");
  if (raw["lspServers"] !== undefined && !existsSync(join(dir, ".lsp.json"))) skipped.push("LSP servers (Claude Code only)");
  for (const [what, file] of [
    ["LSP servers", ".lsp.json"],
    ["output styles", "output-styles"],
    ["Claude Code workflows", "workflows"],
    ["themes", "themes"],
    ["monitors", "monitors"],
    ["bin/ executables", "bin"],
  ] as const) {
    if (existsSync(join(dir, file))) skipped.push(`${what} (Claude Code only)`);
  }

  const extras = async (rel: string, exts: readonly string[]): Promise<string[]> => {
    const d = await localComponent(dir, rel, skipped);
    return d ? filesWith(d, exts) : [];
  };
  return {
    root: dir,
    manifest,
    skillDirs: [...skillDirs],
    subagents,
    forgeAgents: await extras("forge/agents", [".md"]),
    workflows: await extras("forge/workflows", [".yaml", ".yml"]),
    evals: await extras("forge/evals", [".yaml", ".yml"]),
    mcpServers,
    skipped,
  };
}

/** One plugin listed by a marketplace. */
export interface MarketplaceEntry {
  name: string;
  description?: string;
  version?: string;
  /** As written: a relative path, or {source: "github" | "url" | "git-subdir" | …}. */
  source: unknown;
  raw: Record<string, unknown>;
}

export interface Marketplace {
  root: string;
  name: string;
  owner?: string;
  /** metadata.pluginRoot: where bare source names live. */
  pluginRoot?: string;
  plugins: MarketplaceEntry[];
  /** Entries left out because their name could not be a folder name. */
  invalid: { name: string; reason: string }[];
}

/** `.claude-plugin/marketplace.json` under `root`, or undefined when there is none. */
export async function readMarketplace(root: string): Promise<Marketplace | undefined> {
  const file = await ownFile(root, MARKETPLACE_FILE);
  if (!file) return undefined;
  const raw = await readJson(file, MARKETPLACE_FILE);
  if (!isRecord(raw)) throw new ValidationError(`${MARKETPLACE_FILE} must be a JSON object`);
  if (!Array.isArray(raw["plugins"])) throw new ValidationError(`${MARKETPLACE_FILE}: "plugins" must be a list`);
  const owner = raw["owner"];
  const metadata = isRecord(raw["metadata"]) ? raw["metadata"] : {};
  const plugins: MarketplaceEntry[] = [];
  const invalid: { name: string; reason: string }[] = [];
  for (const p of raw["plugins"]) {
    if (!isRecord(p) || typeof p["name"] !== "string" || p["source"] === undefined) throw new ValidationError(`${MARKETPLACE_FILE}: every plugin needs a "name" and a "source"`);
    // The name becomes a folder name (.forge/plugins/<name>): only plain names, never a path.
    if (!PLUGIN_NAME_RE.test(p["name"])) {
      invalid.push({ name: p["name"], reason: "not a plain name (letters, digits, ., _ and -)" });
      continue;
    }
    plugins.push({
      name: p["name"],
      ...(typeof p["description"] === "string" ? { description: p["description"] } : {}),
      ...(typeof p["version"] === "string" ? { version: p["version"] } : {}),
      source: p["source"],
      raw: p,
    });
  }
  return {
    root,
    name: typeof raw["name"] === "string" ? raw["name"] : basename(root),
    ...(isRecord(owner) && typeof owner["name"] === "string" ? { owner: owner["name"] } : {}),
    ...(typeof metadata["pluginRoot"] === "string" ? { pluginRoot: metadata["pluginRoot"] } : {}),
    plugins,
    invalid,
  };
}

/** Where a marketplace entry's plugin lives: a folder in the marketplace, or a git repository to fetch. */
export type PluginLocation = { kind: "dir"; dir: string } | { kind: "git"; url: string; ref?: string; sha?: string; subdir?: string };

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Resolve an entry's `source`. Marketplace files are someone else's content:
 * git URLs must be https, refs and paths are checked, and the sources that
 * would run something or fetch archives (`command`, `npm`, `archive`) are refused.
 */
export async function locateEntry(market: Marketplace, entry: MarketplaceEntry): Promise<PluginLocation> {
  const s = entry.source;
  const what = `marketplace plugin "${entry.name}"`;
  if (typeof s === "string") {
    const rel = s.startsWith("./") || s === "." ? s : market.pluginRoot ? `${market.pluginRoot.replace(/\/+$/, "")}/${s}` : undefined;
    if (!rel || rel.split(/[\\/]/).includes("..")) throw new ValidationError(`${what}: source "${s}" must be a relative path starting with ./ (no ..)`);
    return { kind: "dir", dir: await insidePath(market.root, rel.startsWith("./") || rel === "." ? rel : `./${rel}`, what) };
  }
  if (!isRecord(s) || typeof s["source"] !== "string") throw new ValidationError(`${what}: unrecognized source`);
  const ref = s["ref"];
  const sha = s["sha"];
  if (ref !== undefined && (typeof ref !== "string" || !REF_RE.test(ref) || ref.includes(".."))) throw new ValidationError(`${what}: invalid ref`);
  if (sha !== undefined && (typeof sha !== "string" || !SHA_RE.test(sha))) throw new ValidationError(`${what}: sha must be 40 lowercase hex characters`);
  const pin = { ...(typeof ref === "string" ? { ref } : {}), ...(typeof sha === "string" ? { sha } : {}) };
  const httpsGit = (u: unknown): string => {
    if (typeof u !== "string" || !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~/%-]+$/.test(u)) throw new ValidationError(`${what}: git url must be a plain https:// URL`);
    return u;
  };
  // A folder inside the repository: required for git-subdir, and marketplaces give url/github sources one too.
  const subdir = (required: boolean): { subdir?: string } => {
    const path = s["path"];
    if (path === undefined && !required) return {};
    if (typeof path !== "string" || !path || isAbsolute(path) || path.split(/[\\/]/).includes("..")) throw new ValidationError(`${what}: "path" must be a relative path inside the repository`);
    return { subdir: path };
  };
  switch (s["source"]) {
    case "github": {
      const repo = s["repo"];
      if (typeof repo !== "string" || !REPO_RE.test(repo)) throw new ValidationError(`${what}: "repo" must be owner/name`);
      return { kind: "git", url: `https://github.com/${repo}.git`, ...subdir(false), ...pin };
    }
    case "url":
      return { kind: "git", url: httpsGit(s["url"]), ...subdir(false), ...pin };
    case "git-subdir":
      return { kind: "git", url: httpsGit(s["url"]), ...subdir(true), ...pin };
    case "npm":
    case "archive":
    case "command":
      throw new ValidationError(`${what}: "${s["source"]}" sources are not supported by forge (it never runs or unpacks them); install that plugin from its git repository`);
    default:
      throw new ValidationError(`${what}: unknown source type "${String(s["source"])}"`);
  }
}

/** A path relative to `root` with forward slashes (for lock files and messages). */
export function relPosix(root: string, p: string): string {
  return relative(root, p).split(sep).join("/");
}
