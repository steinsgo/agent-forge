import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { errorMessage, ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { isGitSource, openSource } from "./install.js";
import { PLUGIN_NAME_RE, readMarketplace, type MarketplaceEntry } from "./read.js";

/**
 * Marketplaces forge knows by name, so `forge plugin add <plugin>@<marketplace>`
 * and `forge plugin search` work without a URL. Kept per user (like the MCP
 * trust store), never in a repository: a repository cannot add a marketplace.
 */
export interface KnownMarketplace {
  name: string;
  source: string;
  builtIn: boolean;
}

/** Built in, as in Claude Code: Anthropic's official plugin directory. */
export const BUILT_IN_MARKETPLACES: Readonly<Record<string, string>> = {
  "claude-plugins-official": "https://github.com/anthropics/claude-plugins-official.git",
};

/** `$FORGE_HOME/marketplaces.json`, else `$XDG_CONFIG_HOME/agent-forge/…`, else `~/.config/agent-forge/…`. */
export function marketplacesFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env["FORGE_HOME"]) return join(env["FORGE_HOME"], "marketplaces.json");
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "agent-forge", "marketplaces.json");
}

/** name → source, or null for a built-in one the user removed. */
async function readStore(file: string): Promise<Record<string, string | null>> {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new ValidationError(`${file}: ${errorMessage(err)}`);
  }
  const map = isRecord(raw) && isRecord(raw["marketplaces"]) ? raw["marketplaces"] : undefined;
  if (!map) throw new ValidationError(`${file}: expected {"marketplaces": {"<name>": "<source>"}}`);
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(map)) if (PLUGIN_NAME_RE.test(k) && (typeof v === "string" || v === null)) out[k] = v;
  return out;
}

async function writeStore(file: string, map: Record<string, string | null>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ marketplaces: map }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

export async function listMarketplaces(file = marketplacesFile()): Promise<KnownMarketplace[]> {
  const store = await readStore(file);
  const out: KnownMarketplace[] = [];
  for (const [name, source] of Object.entries(BUILT_IN_MARKETPLACES)) if (store[name] !== null && store[name] === undefined) out.push({ name, source, builtIn: true });
  for (const [name, source] of Object.entries(store)) if (source !== null) out.push({ name, source, builtIn: false });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read a marketplace once (clone or folder) to learn its name, then remember its source under that name (or `as`). */
export async function addMarketplace(source: string, opts: { as?: string; file?: string; env?: NodeJS.ProcessEnv } = {}): Promise<KnownMarketplace & { plugins: number }> {
  const opened = await openSource(source, opts.env);
  try {
    const market = await readMarketplace(opened.root);
    if (!market) throw new ValidationError(`${source} has no .claude-plugin/marketplace.json`);
    const name = opts.as ?? market.name;
    if (!PLUGIN_NAME_RE.test(name)) throw new ValidationError(`marketplace name "${name}" is not a plain name (use --as <name>)`);
    const file = opts.file ?? marketplacesFile(opts.env);
    const store = await readStore(file);
    // A folder is remembered by its absolute path, so it works from any directory.
    store[name] = isGitSource(source) ? source : opened.root;
    await writeStore(file, store);
    return { name, source: store[name] as string, builtIn: false, plugins: market.plugins.length };
  } finally {
    await opened.cleanup();
  }
}

export async function removeMarketplace(name: string, file = marketplacesFile()): Promise<void> {
  const store = await readStore(file);
  if (store[name] === undefined && !(name in BUILT_IN_MARKETPLACES)) throw new ValidationError(`no marketplace named "${name}" (forge plugin marketplace list)`);
  if (name in BUILT_IN_MARKETPLACES) store[name] = null;
  else delete store[name];
  await writeStore(file, store);
}

export async function marketplaceSource(name: string, file = marketplacesFile()): Promise<string> {
  const found = (await listMarketplaces(file)).find((m) => m.name === name);
  if (!found) throw new ValidationError(`no marketplace named "${name}": add it with forge plugin marketplace add <git URL or folder>`);
  return found.source;
}

/** `<plugin>@<marketplace>`, or undefined when the text is not of that form. */
export function parsePluginRef(text: string): { plugin: string; marketplace: string } | undefined {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})@([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(text);
  return m ? { plugin: m[1] as string, marketplace: m[2] as string } : undefined;
}

export interface SearchHit {
  marketplace: string;
  plugin: string;
  description?: string;
  category?: string;
  score: number;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Plugins whose name, description, category or tags match every word of `query` (name matches rank first). */
export function searchEntries(marketplace: string, entries: readonly MarketplaceEntry[], query: string): SearchHit[] {
  const q = words(query);
  const hits: SearchHit[] = [];
  for (const e of entries) {
    const name = e.name.toLowerCase();
    const category = typeof e.raw["category"] === "string" ? e.raw["category"] : undefined;
    const tags = Array.isArray(e.raw["tags"]) ? e.raw["tags"].filter((x): x is string => typeof x === "string") : [];
    const text = [name, e.description ?? "", category ?? "", ...tags].join(" ").toLowerCase();
    if (!q.every((w) => text.includes(w))) continue;
    const score = q.reduce((sum, w) => sum + (name === w ? 10 : name.includes(w) ? 5 : (category ?? "").toLowerCase().includes(w) ? 2 : 1), 0);
    hits.push({ marketplace, plugin: e.name, ...(e.description ? { description: e.description } : {}), ...(category ? { category } : {}), score });
  }
  return hits.sort((a, b) => b.score - a.score || a.plugin.localeCompare(b.plugin));
}

/** Search one or all known marketplaces (each is read from its source: a clone for git ones). */
export async function searchMarketplaces(query: string, opts: { marketplace?: string; file?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ hits: SearchHit[]; failed: { marketplace: string; error: string }[] }> {
  const known = (await listMarketplaces(opts.file ?? marketplacesFile(opts.env))).filter((m) => !opts.marketplace || m.name === opts.marketplace);
  if (opts.marketplace && known.length === 0) throw new ValidationError(`no marketplace named "${opts.marketplace}" (forge plugin marketplace list)`);
  const hits: SearchHit[] = [];
  const failed: { marketplace: string; error: string }[] = [];
  for (const m of known) {
    try {
      const opened = await openSource(m.source, opts.env);
      try {
        const market = await readMarketplace(opened.root);
        if (!market) throw new ValidationError("no .claude-plugin/marketplace.json");
        hits.push(...searchEntries(m.name, market.plugins, query));
      } finally {
        await opened.cleanup();
      }
    } catch (err) {
      failed.push({ marketplace: m.name, error: errorMessage(err) });
    }
  }
  return { hits: hits.sort((a, b) => b.score - a.score || a.plugin.localeCompare(b.plugin)), failed };
}
