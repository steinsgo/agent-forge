import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Document } from "yaml";
import { loadAgentDefinitions, type AgentDefinition } from "../agents/definitions.js";
import { ValidationError } from "../core/errors.js";
import { getPricing } from "../pricing/models.js";
import { SKILL_NAME_RE } from "../skills/types.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { PLUGIN_NAME_RE } from "./read.js";

/** forge built-in tool → the Claude Code tools that do the same job. */
const TO_CLAUDE: Readonly<Record<string, string[]>> = {
  read_file: ["Read"],
  list_files: ["Glob", "LS"],
  search_text: ["Grep"],
  write_file: ["Edit", "Write"],
  run_command: ["Bash"],
};

export interface ExportedAgent {
  name: string;
  /** A Claude Code subagent file (`.claude/agents/<name>.md`, or a plugin's `agents/`). */
  text: string;
  notes: string[];
}

/** Model ids Claude Code can run: Claude models forge knows (no routing prefixes like openai:, codex:). */
function claudeModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  if (/^[a-z-]+:/.test(model)) return undefined;
  const p = getPricing(model);
  return p && /^claude-/.test(p.id) ? model : undefined;
}

/**
 * A forge agent as a Claude Code subagent. It never gets more than in forge:
 * tools map to Claude Code's equivalents (an agent without tools is not
 * exported — Claude Code would give it every tool), MCP servers become
 * `mcp__<server>` tools, preloaded skills become `skills`. What Claude Code
 * cannot express (delegates, repo_map, non-Claude models, memory) is left out
 * and said so. Undefined, with the reason, when it cannot be exported.
 */
export function exportAgent(def: AgentDefinition): ExportedAgent | { name: string; skipped: string } {
  const notes: string[] = [];
  const tools: string[] = [];
  for (const t of def.tools) {
    const mapped = TO_CLAUDE[t];
    if (mapped) tools.push(...mapped.filter((m) => !tools.includes(m)));
    else notes.push(`${t} has no Claude Code equivalent: left out`);
  }
  if (def.mcp === true) notes.push("mcp: true (every configured server) left out: name the servers (mcp: [a, b]) to export them as mcp__<server> tools");
  else if (Array.isArray(def.mcp)) tools.push(...def.mcp.map((s) => `mcp__${s}`));
  if (tools.length === 0) return { name: def.name, skipped: "it has no tools Claude Code knows, and a subagent without a tools list gets every tool there" };
  const fm: Record<string, unknown> = { name: def.name, description: def.description ?? `forge agent ${def.name}` };
  fm["tools"] = tools.join(", ");
  const model = claudeModel(def.model);
  if (model) fm["model"] = model;
  else if (def.model) notes.push(`model ${def.model} is not a Claude model Claude Code can run: the subagent inherits the session's model`);
  if (def.effort) fm["effort"] = def.effort;
  if (def.maxTurns) fm["maxTurns"] = def.maxTurns;
  if (Array.isArray(def.preloadSkills) && def.preloadSkills.length) fm["skills"] = def.preloadSkills;
  if (def.cacheTtl) fm["experimental"] = { cacheTtl: def.cacheTtl };
  if (def.delegates.length) notes.push(`delegates (${def.delegates.join(", ")}) left out: a Claude Code subagent cannot start other subagents`);
  if (def.memory) notes.push("forge memory left out (Claude Code's subagent memory is a different thing)");
  if (def.projectInstructions === undefined) fm["omitClaudeMd"] = true;
  if (def.tools.some((t) => t === "write_file" || t === "run_command")) notes.push("write and command tools follow Claude Code's own permission settings there, not forge's approval prompt");
  const doc = new Document(fm);
  doc.commentBefore = " Exported from a forge agent definition (forge agents export)";
  return { name: def.name, text: `---\n${doc.toString({ lineWidth: 0 })}---\n${def.instructions.trim()}\n`, notes };
}

export interface ExportReport {
  written: { name: string; file: string; notes: string[] }[];
  skipped: { name: string; reason: string }[];
}

async function writeNew(file: string, text: string, force: boolean): Promise<boolean> {
  if (existsSync(file) && !force) return false;
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, text, "utf8");
  return true;
}

/** Write the workspace's agents (all, or the named ones) as Claude Code subagents into `dir` (usually `.claude/agents`). */
export async function exportAgents(paths: WorkspacePaths, dir: string, opts: { names?: string[]; force?: boolean } = {}): Promise<ExportReport> {
  const { agents } = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
  const wanted = opts.names?.length ? opts.names : agents.map((a) => a.name);
  const report: ExportReport = { written: [], skipped: [] };
  for (const name of wanted) {
    const def = agents.find((a) => a.name === name);
    if (!def) {
      report.skipped.push({ name, reason: "no such agent in .forge/agents" });
      continue;
    }
    const out = exportAgent(def);
    if ("skipped" in out) {
      report.skipped.push({ name, reason: out.skipped });
      continue;
    }
    const file = join(dir, `${name}.md`);
    if (!(await writeNew(file, out.text, Boolean(opts.force)))) {
      report.skipped.push({ name, reason: `${file} exists (--force replaces it)` });
      continue;
    }
    report.written.push({ name, file, notes: out.notes });
  }
  return report;
}

/** Copy a folder (no symlinks, no hidden entries). */
async function copyPlain(src: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const e of await readdir(src, { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
    if (e.isDirectory()) await copyPlain(join(src, e.name), join(dest, e.name));
    else if (e.isFile()) await copyFile(join(src, e.name), join(dest, e.name));
  }
}

export interface PackOptions {
  name: string;
  version?: string;
  description?: string;
  /** Only these agents / skills / workflows / eval suites (default: all of the workspace's own). */
  agents?: string[];
  skills?: string[];
  workflows?: string[];
  evals?: string[];
  force?: boolean;
}

export interface PackReport {
  dir: string;
  skills: string[];
  agents: string[];
  workflows: string[];
  evals: string[];
  notes: string[];
}

const listYaml = async (dir: string): Promise<string[]> => (existsSync(dir) ? (await readdir(dir)).filter((f) => /\.ya?ml$/.test(f)).sort() : []);

/**
 * Pack the workspace's own skills, agents, workflows and eval suites as a
 * plugin in Claude Code's format, with forge's exact definitions next to it:
 * `skills/` (as they are), `agents/` (exported subagents, for Claude Code),
 * `forge/agents|workflows|evals` (forge's own files, which forge installs in
 * place of the exported agents). MCP configs are not packed (they may hold
 * machine-specific commands or secrets).
 */
export async function packPlugin(paths: WorkspacePaths, dir: string, opts: PackOptions): Promise<PackReport> {
  if (!PLUGIN_NAME_RE.test(opts.name)) throw new ValidationError(`plugin name "${opts.name}" must be letters, digits, ., _ and -`);
  if (existsSync(dir) && (await readdir(dir)).length > 0 && !opts.force) throw new ValidationError(`${dir} is not empty (--force writes into it)`);
  const report: PackReport = { dir, skills: [], agents: [], workflows: [], evals: [], notes: [] };

  // Skills: the workspace's own (.forge/skills), as they are.
  const skillNames = existsSync(paths.skillsDir)
    ? (await readdir(paths.skillsDir, { withFileTypes: true })).filter((e) => e.isDirectory() && existsSync(join(paths.skillsDir, e.name, "SKILL.md"))).map((e) => e.name).sort()
    : [];
  for (const s of opts.skills ?? skillNames) {
    if (!SKILL_NAME_RE.test(s) || !skillNames.includes(s)) throw new ValidationError(`no skill "${s}" in .forge/skills`);
    if ((await lstat(join(paths.skillsDir, s))).isSymbolicLink()) throw new ValidationError(`.forge/skills/${s} is a symlink: copy the skill into the workspace first`);
    await copyPlain(join(paths.skillsDir, s), join(dir, "skills", s));
    report.skills.push(s);
  }

  // Agents: exported for Claude Code, and forge's exact definitions for forge.
  const { agents } = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
  for (const name of opts.agents ?? agents.map((a) => a.name)) {
    const def = agents.find((a) => a.name === name);
    if (!def) throw new ValidationError(`no agent "${name}" in .forge/agents`);
    await mkdir(join(dir, "forge", "agents"), { recursive: true });
    await copyFile(def.file as string, join(dir, "forge", "agents", `${name}.md`));
    const out = exportAgent(def);
    if ("skipped" in out) report.notes.push(`agent ${name}: not exported for Claude Code (${out.skipped}); forge installs it from forge/agents`);
    else {
      await mkdir(join(dir, "agents"), { recursive: true });
      await writeFile(join(dir, "agents", `${name}.md`), out.text, "utf8");
      for (const n of out.notes) report.notes.push(`agent ${name}: ${n}`);
    }
    report.agents.push(name);
  }

  for (const [kind, chosen] of [
    ["workflows", opts.workflows],
    ["evals", opts.evals],
  ] as const) {
    const available = await listYaml(join(paths.forgeDir, kind));
    const names = chosen ? chosen.map((n) => available.find((f) => f.replace(/\.ya?ml$/, "") === n) ?? n) : available;
    for (const f of names) {
      if (!available.includes(f)) throw new ValidationError(`no ${kind === "workflows" ? "workflow" : "eval suite"} "${f}" in .forge/${kind}`);
      await mkdir(join(dir, "forge", kind), { recursive: true });
      await copyFile(join(paths.forgeDir, kind, f), join(dir, "forge", kind, basename(f)));
      report[kind].push(f.replace(/\.ya?ml$/, ""));
    }
  }

  const manifest = { name: opts.name, version: opts.version ?? "0.1.0", description: opts.description ?? `Skills and agents packed from a forge workspace` };
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const readme = [
    `# ${opts.name}`,
    "",
    manifest.description,
    "",
    "A plugin in Claude Code's format, packed from a forge workspace (`forge plugin pack`):",
    "",
    ...(report.skills.length ? [`- skills: ${report.skills.join(", ")}`] : []),
    ...(report.agents.length ? [`- agents: ${report.agents.join(", ")} (agents/ for Claude Code, forge/agents for forge)`] : []),
    ...(report.workflows.length ? [`- forge workflows: ${report.workflows.join(", ")}`] : []),
    ...(report.evals.length ? [`- forge eval suites: ${report.evals.join(", ")}`] : []),
    "",
    "Install it:",
    "",
    "```bash",
    `forge plugin add <this folder or its git URL>          # forge`,
    `claude plugin marketplace add <a marketplace that lists it>   # Claude Code`,
    "```",
    "",
  ].join("\n");
  await writeFile(join(dir, "README.md"), readme, "utf8");
  return report;
}
