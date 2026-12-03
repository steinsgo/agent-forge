import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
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
/** The user's home folder, from the environment given (HOME, USERPROFILE) or the system. */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env["HOME"] || env["USERPROFILE"] || homedir();
}

export function findWorkspaceRoot(start: string = process.cwd(), home: string = homeDir()): string {
  const from = resolve(start);
  // ~/.forge holds personal skills (~/.forge/skills): the home folder is a workspace only when forge
  // runs in it, never the workspace of every project below it that has no .forge of its own.
  const homeRoot = resolve(home);
  let dir = from;
  for (;;) {
    if (existsSync(join(dir, FORGE_DIR)) && (dir !== homeRoot || dir === from)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return from;
    dir = parent;
  }
}

export async function ensureWorkspace(paths: WorkspacePaths): Promise<WorkspacePaths> {
  await mkdir(paths.tracesDir, { recursive: true });
  await mkdir(paths.memoryDir, { recursive: true });
  await mkdir(paths.skillsDir, { recursive: true });
  return paths;
}

/**
 * `text` with the paths inside the workspace written relative to it (shorter, and no home directory in
 * messages). Only a path that starts the text or follows a space, quote, bracket, `=` or `,` is rewritten
 * (`/opt/app/x` is not a path inside `/app`), and a filesystem root is left alone.
 */
export function relativeToWorkspace(root: string, text: string): string {
  const abs = resolve(root);
  if (dirname(abs) === abs) return text;
  const prefix = `${abs}${sep}`;
  let out = "";
  for (let i = 0; ; ) {
    const at = text.indexOf(prefix, i);
    if (at < 0) return out + text.slice(i);
    const atBoundary = at === 0 || /[\s"'`([{=,<]/.test(text[at - 1] as string);
    out += text.slice(i, at) + (atBoundary ? "" : prefix);
    i = at + prefix.length;
  }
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
