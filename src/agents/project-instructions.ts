import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { errorMessage } from "../core/errors.js";
import type { AgentPlugin } from "../core/plugin.js";
import { isSecretPath } from "../core/secrets.js";

/** Files other agent tools read as a project's standing instructions, in the order forge looks for them. */
export const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"] as const;

/** Longest part of the file put in the prompt (characters, about 8k tokens). */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 32_000;

export interface ProjectInstructions {
  /** Path relative to the workspace root. */
  file: string;
  text: string;
  truncated: boolean;
}

/**
 * Read the project's instruction file: `which` names one (relative to the
 * workspace, never outside it or a secret file), otherwise the first of
 * AGENTS.md, CLAUDE.md, .claude/CLAUDE.md that exists. Undefined when there is none.
 */
export async function readProjectInstructions(root: string, which: true | string, maxChars = PROJECT_INSTRUCTIONS_MAX_CHARS): Promise<ProjectInstructions | undefined> {
  const candidates = which === true ? [...PROJECT_INSTRUCTION_FILES] : [which];
  const rootReal = await realpath(root);
  for (const rel of candidates) {
    if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) throw new Error(`project instructions: "${rel}" must be a path inside the workspace`);
    if (isSecretPath(rel)) throw new Error(`project instructions: "${rel}" looks like a secret file`);
    const full = resolve(root, rel);
    let real: string;
    try {
      real = await realpath(full);
    } catch {
      continue; // not there: try the next name
    }
    if (real !== rootReal && !real.startsWith(rootReal + sep)) throw new Error(`project instructions: ${rel} points outside the workspace`);
    if (!(await lstat(real)).isFile()) continue;
    const text = (await readFile(real, "utf8")).trim();
    if (!text) continue;
    const truncated = text.length > maxChars;
    return { file: relative(root, full).split(sep).join("/"), text: truncated ? text.slice(0, maxChars) : text, truncated };
  }
  return undefined;
}

/**
 * Puts the project's AGENTS.md / CLAUDE.md (or a named file) into the agent's
 * system prompt, right after its own instructions, so the standing rules other
 * tools follow apply in forge too. Read at each run start; the block is stable
 * across a run's turns, so it stays in the cached prefix.
 */
export function projectInstructionsPlugin(root: string, which: true | string): AgentPlugin {
  return {
    name: "project-instructions",
    async systemBlocks(run) {
      let found: ProjectInstructions | undefined;
      try {
        found = await readProjectInstructions(root, which);
      } catch (err) {
        run.events.emit({ type: "log", level: "warn", message: errorMessage(err) });
        return [];
      }
      if (!found) {
        if (which !== true) run.events.emit({ type: "log", level: "warn", message: `project instructions: ${which} not found in ${root}` });
        return [];
      }
      if (found.truncated) {
        run.events.emit({ type: "log", level: "warn", message: `project instructions: ${found.file} is over ${PROJECT_INSTRUCTIONS_MAX_CHARS} characters; only the beginning is in the prompt` });
      }
      return [
        {
          label: "project-instructions",
          text: `# Project instructions (${found.file})\n\n${found.text}${found.truncated ? `\n\n[… ${found.file} continues; read it with read_file if you need the rest]` : ""}`,
        },
      ];
    },
  };
}
