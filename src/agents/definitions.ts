import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ACCESS_MODES, isAccessMode, type AccessMode } from "../backends/types.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import type { Effort } from "../core/types.js";

/**
 * Agents defined as Markdown files with YAML frontmatter (the format Claude
 * Code uses for subagents), e.g. `.forge/agents/researcher.md`:
 *
 * ---
 * name: researcher
 * description: Finds facts in the codebase
 * model: claude-sonnet-5-5
 * tools: [read_file, list_files, search_text]
 * skills: true            # or a list of skill names
 * preloadSkills: auto     # put the clearly best-matching skill in the prompt up front
 * nativeTools: false      # a CLI agent (Claude Code) works through forge's tools only
 * memory: true
 * projectInstructions: true  # AGENTS.md / CLAUDE.md in the prompt (or a file path)
 * delegates: [summarizer] # agents it may delegate to
 * maxTurns: 15
 * effort: medium
 * ---
 * You are a meticulous researcher...
 */
export interface AgentDefinition {
  name: string;
  description?: string;
  model?: string;
  effort?: Effort;
  /** Access for agents run by a vendor CLI; only ever lowers what the user granted. */
  access?: AccessMode;
  /** false: a vendor CLI offers none of its own tools (Claude Code `--tools ""`); forge tools still come through the bridge. */
  nativeTools?: false;
  maxTurns?: number;
  maxTokens?: number;
  cacheTtl?: "5m" | "1h";
  tools: string[];
  skills: boolean | string[];
  /**
   * Skill bodies put in the system prompt up front instead of waiting for a
   * load_skill call: `"auto"` = the single skill that clearly matches the task
   * (BM25 margin), or a list of skill names. Needs `skills`.
   */
  preloadSkills?: "auto" | string[];
  /** true = recall + memory tools; "auto" additionally extracts memories after each successful run. */
  memory: boolean | "auto";
  /** MCP servers whose tools the agent gets (`true` = all configured servers). */
  mcp: boolean | string[];
  /**
   * The project's standing instructions in the prompt: `true` = the first of
   * AGENTS.md, CLAUDE.md, .claude/CLAUDE.md in the workspace; a string = that file.
   */
  projectInstructions?: true | string;
  delegates: string[];
  instructions: string;
  file?: string;
}

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function memoryMode(v: unknown, where: string): boolean | "auto" {
  if (v === undefined || v === null) return false;
  if (typeof v === "boolean" || v === "auto") return v;
  throw new ValidationError(`agent definition${where}: "memory" must be true, false or auto`);
}

export function parseAgentDefinition(text: string, file?: string): AgentDefinition {
  const where = file ? ` (${file})` : "";
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new ValidationError(`agent definition${where} must start with YAML frontmatter between --- lines`);
  let fm: unknown;
  try {
    fm = parseYaml(m[1] as string);
  } catch (err) {
    throw new ValidationError(`agent definition${where}: invalid YAML: ${errorMessage(err)}`);
  }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) throw new ValidationError(`agent definition${where}: frontmatter must be a mapping`);
  const f = fm as Record<string, unknown>;
  const name = f["name"];
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new ValidationError(`agent definition${where}: "name" must match ${NAME_RE}`);
  const instructions = (m[2] as string).trim();
  if (!instructions) throw new ValidationError(`agent definition${where}: body (instructions) is empty`);

  const strList = (key: string): string[] => {
    const v = f[key];
    if (v === undefined || v === null) return [];
    if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
    throw new ValidationError(`agent definition${where}: "${key}" must be a list of strings`);
  };
  // `true`/`false` mean all/none; a string or list names specific entries (`mcp: github` is one server, not all).
  const allOrList = (key: string): boolean | string[] => {
    const v = f[key];
    if (v === undefined || v === null) return false;
    if (typeof v === "boolean") return v;
    return strList(key);
  };
  const posInt = (key: string): number | undefined => {
    const v = f[key];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new ValidationError(`agent definition${where}: "${key}" must be a positive integer`);
    return v;
  };

  const def: AgentDefinition = {
    name,
    instructions,
    tools: strList("tools"),
    skills: allOrList("skills"),
    memory: memoryMode(f["memory"], where),
    mcp: allOrList("mcp"),
    delegates: strList("delegates"),
  };
  const preload = f["preloadSkills"];
  if (preload !== undefined && preload !== null) {
    const bad = () => new ValidationError(`agent definition${where}: "preloadSkills" must be auto or a list of skill names`);
    if (preload === "auto") def.preloadSkills = "auto";
    else if (typeof preload === "string" || Array.isArray(preload)) {
      const names = strList("preloadSkills");
      if (names.length === 0 || names.includes("auto")) throw bad();
      def.preloadSkills = names;
    } else throw bad();
    if (def.skills === false || (Array.isArray(def.skills) && def.skills.length === 0)) {
      throw new ValidationError(`agent definition${where}: "preloadSkills" needs "skills" (true or a list of skill names)`);
    }
    const listed = def.skills;
    const outside = Array.isArray(def.preloadSkills) && Array.isArray(listed) ? def.preloadSkills.filter((n) => !listed.includes(n)) : [];
    if (outside.length > 0) throw new ValidationError(`agent definition${where}: "preloadSkills" names skills not in "skills": ${outside.join(", ")}`);
  }
  const pi = f["projectInstructions"];
  if (pi !== undefined && pi !== null && pi !== false) {
    if (pi === true) def.projectInstructions = true;
    else if (typeof pi === "string" && pi.trim() && !pi.split(/[\\/]/).includes("..") && !pi.startsWith("/")) def.projectInstructions = pi.trim();
    else throw new ValidationError(`agent definition${where}: "projectInstructions" must be true, false or a path inside the workspace`);
  }
  if (typeof f["description"] === "string") def.description = f["description"];
  if (typeof f["model"] === "string") def.model = f["model"];
  if (f["effort"] !== undefined) {
    if (typeof f["effort"] !== "string" || !EFFORTS.includes(f["effort"])) {
      throw new ValidationError(`agent definition${where}: "effort" must be one of ${EFFORTS.join(", ")}`);
    }
    def.effort = f["effort"] as Effort;
  }
  if (f["nativeTools"] !== undefined) {
    if (typeof f["nativeTools"] !== "boolean") throw new ValidationError(`agent definition${where}: "nativeTools" must be true or false`);
    if (f["nativeTools"] === false) def.nativeTools = false;
  }
  if (f["access"] !== undefined) {
    if (!isAccessMode(f["access"])) throw new ValidationError(`agent definition${where}: "access" must be one of ${ACCESS_MODES.join(", ")}`);
    def.access = f["access"];
  }
  const maxTurns = posInt("maxTurns");
  if (maxTurns !== undefined) def.maxTurns = maxTurns;
  const maxTokens = posInt("maxTokens");
  if (maxTokens !== undefined) def.maxTokens = maxTokens;
  if (f["cacheTtl"] !== undefined) {
    if (f["cacheTtl"] !== "5m" && f["cacheTtl"] !== "1h") throw new ValidationError(`agent definition${where}: "cacheTtl" must be 5m or 1h`);
    def.cacheTtl = f["cacheTtl"];
  }
  if (file) def.file = file;
  return def;
}

export interface LoadedDefinitions {
  agents: AgentDefinition[];
  errors: { file: string; message: string }[];
}

/** Load every `*.md` agent definition in a directory (missing dir = none). */
export async function loadAgentDefinitions(dir: string): Promise<LoadedDefinitions> {
  const out: LoadedDefinitions = { agents: [], errors: [] };
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".md")).sort();
  } catch {
    return out;
  }
  const seen = new Set<string>();
  for (const n of names) {
    const file = join(dir, n);
    try {
      const def = parseAgentDefinition(await readFile(file, "utf8"), file);
      if (seen.has(def.name)) throw new ValidationError(`duplicate agent name "${def.name}"`);
      seen.add(def.name);
      out.agents.push(def);
    } catch (err) {
      out.errors.push({ file, message: errorMessage(err) });
    }
  }
  return out;
}
