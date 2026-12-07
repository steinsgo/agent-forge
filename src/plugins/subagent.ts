import { Document, parse as parseYaml } from "yaml";
import { parseAgentDefinition } from "../agents/definitions.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { resolveModelAlias } from "../pricing/models.js";

/** Claude Code tool → the forge built-in tool that does the same job. */
const TOOL_MAP: Readonly<Record<string, string>> = {
  Read: "read_file",
  NotebookRead: "read_file",
  Write: "write_file",
  Edit: "write_file",
  MultiEdit: "write_file",
  NotebookEdit: "write_file",
  Glob: "list_files",
  LS: "list_files",
  Grep: "search_text",
  Bash: "run_command",
};
/** What a forge agent gets when the subagent lists no tools (Claude Code would give it all of them). */
const DEFAULT_TOOLS = ["read_file", "list_files", "search_text", "repo_map"];
const GATED = new Set(["write_file", "run_command"]);
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Frontmatter that has no forge meaning and is dropped (reported, never applied). */
const IGNORED = ["permissionMode", "hooks", "mcpServers", "isolation", "background", "color", "initialPrompt", "autoCompactWindow"];

export interface ConvertedAgent {
  name: string;
  /** The forge agent definition (Markdown with YAML frontmatter), parseable by parseAgentDefinition. */
  text: string;
  /** Forge tools the agent got. */
  tools: string[];
  model?: string;
  /** What did not carry over, for the user to see. */
  notes: string[];
}

export interface ConvertOptions {
  /** Where the definition came from, for messages and the provenance comment. */
  source?: string;
  /** Replaces `${CLAUDE_PLUGIN_ROOT}` in the instructions (a plugin copy inside the workspace). */
  pluginRoot?: string;
  /** Rename the agent (it must still be a valid forge agent name). */
  name?: string;
  /** The plugin the agent comes from: Claude Code names its MCP tools `mcp__plugin_<plugin>_<server>__…`. */
  pluginName?: string;
  /**
   * The MCP servers this plugin install writes: `mcp__plugin_<name>_<server>` (and the plugin's
   * wildcard) map only to these, never to a server of the same name the workspace already had.
   */
  pluginServers?: readonly string[];
}

/** A forge agent name from a Claude Code one (which allows more characters and length). */
export function forgeAgentName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!cleaned) throw new ValidationError(`cannot make a forge agent name from "${name}"`);
  return cleaned;
}

/**
 * Claude Code reads frontmatter that strict YAML rejects — most often a
 * description with unquoted ": " in it ("Examples: Context: …"). Read such a
 * block line by line as `key: value` (indented lines continue the value), then
 * give each value YAML's reading when it has one (lists, numbers, quotes).
 */
export function lenientFrontmatter(block: string): Record<string, unknown> {
  const raw: Record<string, string> = {};
  let key: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (m) {
      key = m[1] as string;
      raw[key] = (m[2] ?? "").trim();
    } else if (key !== undefined && /^\s/.test(line) && line.trim()) raw[key] = `${raw[key]} ${line.trim()}`.trim();
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    try {
      const parsed: unknown = parseYaml(v);
      out[k] = parsed === null || parsed === undefined ? v : parsed;
    } catch {
      out[k] = v;
    }
  }
  return out;
}

const listOf = (v: unknown, key: string, where: string): string[] => {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.map((s) => s.trim()).filter(Boolean);
  throw new ValidationError(`${where}: "${key}" must be a comma-separated string or a list of strings`);
};

/**
 * Convert a Claude Code subagent (`.claude/agents/*.md`, a plugin's
 * `agents/*.md`) into a forge agent definition. Tools map to forge's
 * equivalents (Read → read_file, Grep → search_text, Bash → run_command, …;
 * write and command tools stay behind forge's approval gate), `mcp__server__*`
 * tools become the agent's MCP servers, model aliases become model ids, and
 * listed skills are preloaded as Claude Code does. Fields with no forge
 * meaning — permissionMode, hooks and the like — are dropped, never applied.
 */
export function convertSubagent(text: string, opts: ConvertOptions = {}): ConvertedAgent {
  const where = opts.source ?? "subagent";
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new ValidationError(`${where}: must start with YAML frontmatter between --- lines`);
  let fm: unknown;
  try {
    fm = parseYaml(m[1] as string);
  } catch (err) {
    fm = lenientFrontmatter(m[1] as string);
    if (typeof (fm as Record<string, unknown>)["name"] !== "string") throw new ValidationError(`${where}: invalid YAML: ${errorMessage(err)}`);
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) throw new ValidationError(`${where}: frontmatter must be a mapping`);
  const f = fm as Record<string, unknown>;
  const rawName = opts.name ?? f["name"];
  if (typeof rawName !== "string" || !rawName.trim()) throw new ValidationError(`${where}: "name" is required`);
  const name = forgeAgentName(rawName);
  const notes: string[] = [];
  if (name !== rawName) notes.push(`renamed "${rawName}" to "${name}" (forge agent names are letters, digits, - and _)`);

  let body = (m[2] as string).trim();
  if (opts.pluginRoot !== undefined) body = body.split("${CLAUDE_PLUGIN_ROOT}").join(opts.pluginRoot);
  if (!body) throw new ValidationError(`${where}: the body (the agent's instructions) is empty`);

  // Tools. forge grants a tool whole (no patterns) and an MCP server whole (no single tools): a grant that
  // Claude Code scopes more narrowly is dropped rather than widened, and the notes say so.
  const listed = listOf(f["tools"], "tools", where);
  const disallowedRaw = listOf(f["disallowedTools"], "disallowedTools", where);
  const tools = new Set<string>();
  const mcp = new Set<string>();
  let mcpAll = false;
  const dropped: string[] = [];
  const scopedDropped: string[] = [];
  const singleMcp: string[] = [];
  const mcpDropped: string[] = [];
  const selfPrefix = opts.pluginName ? `plugin_${opts.pluginName}_` : undefined;
  /** A Claude Code MCP server reference as forge server names; `all` only for `mcp__*` itself. */
  const serverRef = (raw: string): { servers: string[] } | { all: true } | { why: string } => {
    if (raw === "*") return { all: true };
    let server = raw;
    if (selfPrefix && raw.startsWith(selfPrefix)) {
      const rest = raw.slice(selfPrefix.length);
      if (rest === "" || rest === "*") return opts.pluginServers?.length ? { servers: [...opts.pluginServers] } : { why: "the plugin installs no MCP server here" };
      if (!opts.pluginServers?.includes(rest)) return { why: `the plugin's server ${rest} is not installed in this workspace` };
      server = rest;
    }
    if (server.includes("*")) return { why: "forge cannot grant servers by a pattern" };
    return { servers: [server] };
  };
  if (listed.length === 0) {
    for (const t of DEFAULT_TOOLS) tools.add(t);
    notes.push(`lists no tools (Claude Code would give it all): it gets forge's read-only tools ${DEFAULT_TOOLS.join(", ")}`);
  }
  for (const entry of listed) {
    if (/\(.*\)\s*$/.test(entry)) {
      scopedDropped.push(entry); // Bash(git status:*), Edit(docs/**): forge cannot hold a tool to a pattern
      continue;
    }
    const tool = entry.trim();
    const whole = /^mcp__(.+?)(?:__\*)?$/.exec(tool);
    const single = /^mcp__(.+?)__(.+)$/.exec(tool);
    if (single && single[2] !== "*") {
      singleMcp.push(tool);
      continue;
    }
    if (whole) {
      const ref = serverRef(whole[1] as string);
      if ("all" in ref) mcpAll = true;
      else if ("servers" in ref) for (const sv of ref.servers) mcp.add(sv);
      else mcpDropped.push(`${tool} (${ref.why})`);
      continue;
    }
    const mapped = TOOL_MAP[tool];
    if (mapped) tools.add(mapped);
    else dropped.push(tool);
  }
  // A disallowed tool goes, whatever its pattern: forge cannot take away part of a tool.
  for (const entry of disallowedRaw) {
    const tool = entry.replace(/\(.*$/, "").trim();
    // A disallowed MCP server, or one tool of it, takes the whole server away (forge grants servers
    // whole); with every server granted there is no "all but this one", so then none are.
    const mcpEntry = /^mcp__(.+?)(?:__(.+))?$/.exec(tool);
    if (mcpEntry) {
      const ref = serverRef(mcpEntry[1] as string);
      const partial = mcpEntry[2] !== undefined && mcpEntry[2] !== "*";
      if ("all" in ref || mcpAll) {
        if (mcpAll || mcp.size) notes.push(`disallowedTools ${entry}: forge cannot grant "every MCP server but this", so no MCP server is granted — add mcp: [<server>] yourself`);
        mcpAll = false;
        mcp.clear();
        continue;
      }
      for (const sv of "servers" in ref ? ref.servers : []) {
        if (mcp.delete(sv) && partial) notes.push(`disallowedTools ${entry}: forge cannot forbid one tool of a server, so ${sv} is not granted at all`);
      }
      continue;
    }
    const mapped = TOOL_MAP[tool];
    if (mapped && tools.delete(mapped) && entry !== tool) notes.push(`disallowedTools ${entry}: forge cannot forbid part of a tool, so ${mapped} is not granted at all`);
  }
  if (dropped.length) notes.push(`no forge equivalent, dropped: ${[...new Set(dropped)].join(", ")}`);
  if (scopedDropped.length) notes.push(`limited to a pattern in Claude Code, so not granted here (forge cannot hold a tool to a pattern): ${scopedDropped.join(", ")}`);
  if (mcpDropped.length) notes.push(`MCP servers not granted: ${mcpDropped.join(", ")}`);
  if (singleMcp.length) {
    notes.push(`single MCP tools are not granted (forge gives an agent a whole server): ${singleMcp.join(", ")} — add mcp: [<server>] yourself if the whole server is fine`);
  }
  const gated = [...tools].filter((t) => GATED.has(t));
  if (gated.length) notes.push(`${gated.join(" and ")} need approval at run time (--yes or an interactive prompt)`);
  if (mcpAll || mcp.size) notes.push(`MCP tools run without forge's approval prompt: ${mcpAll ? "all configured servers" : [...mcp].join(", ")}`);

  // Everything else.
  const out: Record<string, unknown> = { name };
  if (typeof f["description"] === "string" && f["description"].trim()) out["description"] = f["description"].trim().replace(/\s+/g, " ");
  else notes.push("has no description");
  let model: string | undefined;
  if (typeof f["model"] === "string" && f["model"].trim() && f["model"].trim() !== "inherit") {
    model = resolveModelAlias(f["model"].trim());
    out["model"] = model;
  }
  if (typeof f["effort"] === "string" && EFFORTS.includes(f["effort"])) out["effort"] = f["effort"];
  if (typeof f["maxTurns"] === "number" && Number.isInteger(f["maxTurns"]) && f["maxTurns"] > 0) out["maxTurns"] = f["maxTurns"];
  out["tools"] = [...tools];
  const skills = listOf(f["skills"], "skills", where);
  if (skills.length) {
    out["skills"] = skills;
    out["preloadSkills"] = skills;
  }
  if (f["memory"] !== undefined && f["memory"] !== null && f["memory"] !== false) out["memory"] = true;
  if (mcpAll) out["mcp"] = true;
  else if (mcp.size) out["mcp"] = [...mcp];
  const experimental = f["experimental"];
  if (experimental && typeof experimental === "object" && !Array.isArray(experimental)) {
    const ttl = (experimental as Record<string, unknown>)["cacheTtl"];
    if (ttl === "5m" || ttl === "1h") out["cacheTtl"] = ttl;
  }
  // Claude Code gives subagents the project's CLAUDE.md unless omitClaudeMd: forge does the same (AGENTS.md first).
  if (f["omitClaudeMd"] !== true) out["projectInstructions"] = true;
  const ignored = IGNORED.filter((k) => f[k] !== undefined);
  if (ignored.length) notes.push(`ignored (no forge meaning; never applied): ${ignored.join(", ")}`);

  const doc = new Document(out);
  doc.commentBefore = ` Imported from a Claude Code subagent${opts.source ? ` (${opts.source})` : ""}`;
  const converted = `---\n${doc.toString({ lineWidth: 0 })}---\n${body}\n`;
  // What we write must load as a forge agent.
  parseAgentDefinition(converted, where);
  return { name, text: converted, tools: [...tools], ...(model ? { model } : {}), notes };
}
