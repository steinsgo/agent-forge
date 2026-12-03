import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const FORGE_DIR = ".forge";

/** Locations of everything agent-forge persists for a workspace. */
export interface WorkspacePaths {
  root: string;
  forgeDir: string;
  /** One line per model call (cost ledger). */
  ledgerFile: string;
  /** One line per finished run (summary index). */
  runsFile: string;
  /** Full event streams, one file per trace (root run + sub-agents). */
  tracesDir: string;
  memoryDir: string;
  /** Project-local skills (highest precedence). */
  skillsDir: string;
  budgetsFile: string;
  configFile: string;
}

export function workspacePaths(root: string = process.cwd()): WorkspacePaths {
  const r = resolve(root);
  const forgeDir = join(r, FORGE_DIR);
  return {
    root: r,
    forgeDir,
    ledgerFile: join(forgeDir, "ledger.jsonl"),
    runsFile: join(forgeDir, "runs.jsonl"),
    tracesDir: join(forgeDir, "traces"),
    memoryDir: join(forgeDir, "memory"),
    skillsDir: join(forgeDir, "skills"),
    budgetsFile: join(forgeDir, "budgets.json"),
    configFile: join(forgeDir, "config.json"),
  };
}

/**
 * Walk up from `start` to the nearest directory containing `.forge/`; falls
 * back to `start` itself so a fresh directory becomes the workspace.
 */
export function findWorkspaceRoot(start: string = process.cwd()): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, FORGE_DIR))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

export async function ensureWorkspace(paths: WorkspacePaths): Promise<WorkspacePaths> {
  await mkdir(paths.tracesDir, { recursive: true });
  await mkdir(paths.memoryDir, { recursive: true });
  await mkdir(paths.skillsDir, { recursive: true });
  return paths;
}

/** `text` with the paths inside the workspace written relative to it (shorter, and no home directory in messages). */
export function relativeToWorkspace(root: string, text: string): string {
  return text.split(`${resolve(root)}${sep}`).join("");
}

/** A path relative to the workspace when it is inside it, else as it is. */
export function shortWorkspacePath(root: string, path: string): string {
  const rel = relative(resolve(root), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/**
 * A config file that did not load, for people: the file by its path in the workspace, and the
 * message without that path repeated (loaders put it in front, or in parentheses) or absolute.
 */
export function describeFileError(root: string, file: string, message: string): { file: string; message: string } {
  const text = message.split(` (${file})`).join("").split(`${file}: `).join("");
  return { file: shortWorkspacePath(root, file), message: relativeToWorkspace(root, text) };
}
