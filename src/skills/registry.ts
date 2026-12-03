import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ValidationError, errorMessage } from "../core/errors.js";
import { workspacePaths } from "../storage/workspace.js";
import { isErrno, isInside, isRecord, mapLimit } from "./files.js";
import { loadSkillDir } from "./parse.js";
import { SKILL_FILE, compareSkillNames, type Skill } from "./types.js";

/** Conventional precedences: higher wins when two roots define the same skill name. */
export const SKILL_PRECEDENCE = { programmatic: 100, project: 30, user: 20, bundled: 10 } as const;

export interface SkillRootOptions {
  /** Becomes `skill.source` (default: the directory path). */
  label?: string;
  /** Higher wins on duplicate names (default 0). */
  precedence?: number;
  /**
   * Skills from this root must really live inside this directory (real paths,
   * symlinks resolved): a project's skills stay in its workspace, even when
   * `.forge/skills` or a skill folder is a symlink pointing elsewhere.
   */
  within?: string;
}

export interface SkillRoot {
  dir: string;
  label: string;
  precedence: number;
  within?: string;
}

/** A skill directory that could not be loaded during `discover()`. */
export interface SkillLoadError {
  dir: string;
  source: string;
  message: string;
}

/** A load error's message without its folder's path in front of file names (it is shown next to the folder). */
export function skillLoadErrorText(e: SkillLoadError): string {
  return e.message.split(`${e.dir}${sep}`).join("");
}

interface Entry {
  skill: Skill;
  precedence: number;
  /** Tie-break among equal precedence: lower wins (programmatic = -1, then discovery order). */
  order: number;
}

/**
 * Skills from several roots (project, user, bundled...) plus programmatic
 * ones, resolved by precedence, with a persisted enable/disable state.
 */
export class SkillRegistry {
  /** Problems from the last `discover()`; broken skills never abort discovery. */
  readonly errors: SkillLoadError[] = [];
  private readonly rootList: SkillRoot[] = [];
  private discovered: Entry[] = [];
  private readonly added = new Map<string, Entry>();
  private readonly disabled = new Set<string>();
  private active = new Map<string, Entry>();
  private shadowedSkills: Skill[] = [];

  /** Register a skills root. `~` expands to the home directory. */
  addRoot(dir: string, opts: SkillRootOptions = {}): this {
    const abs = expandHome(dir);
    this.rootList.push({ dir: abs, label: opts.label ?? abs, precedence: opts.precedence ?? 0, ...(opts.within ? { within: resolve(opts.within) } : {}) });
    return this;
  }

  get roots(): readonly SkillRoot[] {
    return this.rootList;
  }

  /** Skills hidden by a same-named skill of higher precedence. */
  get shadowed(): readonly Skill[] {
    return this.shadowedSkills;
  }

  /**
   * (Re)scan every root for directories containing SKILL.md, up to two levels
   * deep (`<root>/<skill>/SKILL.md` or `<root>/<group>/<skill>/SKILL.md`; a
   * skill's own subdirectories are resources, not skills). Missing roots are
   * ignored; unparseable skills go to `errors`. Returns the enabled skills.
   */
  async discover(): Promise<Skill[]> {
    const errors: SkillLoadError[] = [];
    const found: Entry[] = [];
    for (const root of this.rootList) {
      let dirs = await findSkillDirs(root.dir, 2, (dir, err) =>
        errors.push({ dir, source: root.label, message: errorMessage(err) }),
      );
      if (root.within) {
        // `.forge/skills -> ../..` would turn the workspace (and projects beside it) into skills.
        const within = await realpath(root.within).catch(() => root.within as string);
        const inside = await mapLimit(dirs, 8, async (dir) => {
          // The folder and its SKILL.md (a symlinked SKILL.md would bring in any file outside).
          for (const path of [dir, join(dir, SKILL_FILE)]) {
            const real = await realpath(path).catch(() => undefined);
            if (real !== undefined && isInside(within, real)) continue;
            errors.push({ dir, source: root.label, message: `${path === dir ? "" : `${SKILL_FILE} `}resolves to ${real ?? "a missing path"}, not inside ${within}: ${root.label} skills must live in the workspace (shared skills go in ~/.forge/skills)` });
            return false;
          }
          return true;
        });
        dirs = dirs.filter((_, i) => inside[i]);
      }
      const results = await mapLimit(dirs, 8, (dir) =>
        loadSkillDir(dir, root.label).then(
          (skill) => ({ skill, dir }),
          (err: unknown) => ({ error: errorMessage(err), dir }),
        ),
      );
      for (const r of results) {
        if ("skill" in r) found.push({ skill: r.skill, precedence: root.precedence, order: found.length });
        else errors.push({ dir: r.dir, source: root.label, message: r.error });
      }
    }
    this.discovered = found;
    this.errors.splice(0, this.errors.length, ...errors);
    this.rebuild();
    return this.list();
  }

  /**
   * Add a programmatic skill (replaces an earlier `add` of the same name). Its
   * precedence defaults to `SKILL_PRECEDENCE.programmatic` (100), so it wins
   * over discovered skills; on equal precedence it also wins.
   */
  add(skill: Skill, opts: { precedence?: number } = {}): this {
    this.added.set(skill.name, { skill, precedence: opts.precedence ?? SKILL_PRECEDENCE.programmatic, order: -1 });
    this.rebuild();
    return this;
  }

  /** Effective skills sorted by name; disabled ones only with `includeDisabled`. */
  list(opts: { includeDisabled?: boolean } = {}): Skill[] {
    const out: Skill[] = [];
    for (const { skill } of this.active.values()) {
      if (opts.includeDisabled || !this.disabled.has(skill.name)) out.push(skill);
    }
    return out.sort((a, b) => compareSkillNames(a.name, b.name));
  }

  /** Lookup by exact name, enabled or not. */
  get(name: string): Skill | undefined {
    return this.active.get(name)?.skill;
  }

  has(name: string): boolean {
    return this.active.has(name);
  }

  /** Names may refer to skills not (yet) discovered; the state is kept by name. */
  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(name);
    else this.disabled.add(name);
  }

  isEnabled(name: string): boolean {
    return this.active.has(name) && !this.disabled.has(name);
  }

  disabledNames(): string[] {
    return [...this.disabled].sort(compareSkillNames);
  }

  /** Load the disabled set from `{ "disabled": [...] }`; a missing file means all enabled. */
  async loadState(file: string): Promise<void> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
      this.disabled.clear();
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new ValidationError(`${file}: invalid skills state JSON (${errorMessage(err)})`);
    }
    const list = isRecord(data) ? (data.disabled ?? []) : undefined;
    if (!Array.isArray(list) || !list.every((x): x is string => typeof x === "string")) {
      throw new ValidationError(`${file}: expected {"disabled": [<skill names>]}`);
    }
    this.disabled.clear();
    for (const name of list) this.disabled.add(name);
  }

  /** Persist the disabled set (atomic write via a temp file + rename). */
  async saveState(file: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ disabled: this.disabledNames() }, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  private rebuild(): void {
    const active = new Map<string, Entry>();
    const shadowed: Skill[] = [];
    for (const entry of [...this.added.values(), ...this.discovered]) {
      const current = active.get(entry.skill.name);
      if (!current) {
        active.set(entry.skill.name, entry);
      } else if (
        entry.precedence > current.precedence ||
        (entry.precedence === current.precedence && entry.order < current.order)
      ) {
        active.set(entry.skill.name, entry);
        shadowed.push(current.skill);
      } else {
        shadowed.push(entry.skill);
      }
    }
    this.active = active;
    this.shadowedSkills = shadowed;
  }
}

/** The package's bundled `skills/` directory (works from src/ and dist/). */
export function bundledSkillsDir(): string {
  return resolve(fileURLToPath(new URL("../../skills/", import.meta.url)));
}

/** Project (`.forge/skills`, 30), user (`~/.forge/skills`, 20) and bundled (10) roots. */
export function defaultSkillRoots(workspaceRoot: string = process.cwd()): SkillRoot[] {
  return [
    { dir: workspacePaths(workspaceRoot).skillsDir, label: "project", precedence: SKILL_PRECEDENCE.project, within: resolve(workspaceRoot) },
    { dir: join(homedir(), ".forge", "skills"), label: "user", precedence: SKILL_PRECEDENCE.user },
    { dir: bundledSkillsDir(), label: "bundled", precedence: SKILL_PRECEDENCE.bundled },
  ];
}

function expandHome(dir: string): string {
  if (dir === "~") return homedir();
  if (dir.startsWith("~/") || dir.startsWith("~\\")) return join(homedir(), dir.slice(2));
  return resolve(dir);
}

async function findSkillDirs(root: string, maxDepth: number, onError: (dir: string, err: unknown) => void): Promise<string[]> {
  const out: string[] = [];
  const realRoot = await realpath(root).catch(() => resolve(root));
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // A missing root is normal (e.g. no user skills); anything else is reported.
      if (depth > 1 || !isErrno(err, "ENOENT", "ENOTDIR")) onError(dir, err);
      return;
    }
    entries.sort((a, b) => compareSkillNames(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (!(await isDirectory(entry, full))) continue;
      if (entry.isSymbolicLink()) {
        // A link to the skills folder or above it (`repo-notes -> ../..`) would make the whole
        // workspace one skill's "resources": refused.
        const real = await realpath(full).catch(() => undefined);
        if (real === undefined || real === realRoot || isInside(real, realRoot)) {
          onError(full, new Error(`${entry.name} links to ${real ?? "a missing directory"}, which contains the skills folder itself: not loaded`));
          continue;
        }
      }
      if (await isFile(join(full, SKILL_FILE))) out.push(full);
      else if (depth < maxDepth) await walk(full, depth + 1);
    }
  };
  await walk(root, 1);
  return out;
}

async function isDirectory(entry: Dirent, full: string): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  return stat(full).then((s) => s.isDirectory(), () => false);
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}
