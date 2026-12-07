import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, lstat, mkdtemp, readdir, readlink, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { ValidationError } from "../core/errors.js";
import { assertRealDirs, pathTaken } from "../storage/safe-write.js";
import { SKILL_FILE, SKILL_NAME_RE, type SkillIssue } from "./types.js";
import { validateSkillDir } from "./validate.js";

const run = promisify(execFile);

/** Errors that make a skill unloadable; other spec violations are reported but installable. */
const BLOCKING_CODES = new Set(["parse", "name-missing", "name-format", "name-too-long", "description-missing"]);

export interface InstallOptions {
  /** Only install these skill names (when the source holds several). */
  only?: string[];
  /** Install even when validation reports errors, and overwrite existing skills. */
  force?: boolean;
  /**
   * The workspace root: every folder from it down to `targetDir` must be a real folder (a cloned
   * repository can ship `.forge/skills` as a symlink to anywhere). Without it only `targetDir` is checked.
   */
  root?: string;
}

export interface InstallReport {
  installed: { name: string; dir: string; warnings: number; droppedLinks?: string[] }[];
  skipped: { name: string; reason: string }[];
}

/**
 * A git source to clone: a URL, or a path ending in .git that is a git
 * repository (or not a local folder at all). A plain folder that happens to be
 * named `*.git` is a folder. Clones never use transports that run commands.
 */
export function isGitUrl(source: string): boolean {
  if (/^(https?:\/\/|git@[A-Za-z0-9.-]+:|ssh:\/\/|git:\/\/|file:\/\/)/.test(source)) return true;
  if (!source.endsWith(".git")) return false;
  return !existsSync(source) || existsSync(join(source, "HEAD"));
}

/** Directories under `root` (depth ≤ 3) that contain a SKILL.md. */
export async function findSkillDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (existsSync(join(dir, SKILL_FILE))) {
      out.push(dir);
      return; // a skill's own subfolders are its resources
    }
    if (depth <= 0) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") await walk(join(dir, e.name), depth - 1);
    }
  };
  await walk(root, 3);
  return out;
}

/**
 * Install skills from a local directory or a git repository into `targetDir`
 * (normally `.forge/skills`). Each skill is validated first; skills with
 * errors are skipped unless `force`. Nothing from the source is executed.
 */
export async function installSkills(source: string, targetDir: string, opts: InstallOptions = {}): Promise<InstallReport> {
  let root = source;
  let cleanup: string | undefined;
  if (isGitUrl(source)) {
    cleanup = await mkdtemp(join(tmpdir(), "forge-skill-src-"));
    try {
      await run("git", ["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null", "clone", "--depth", "1", "--quiet", "--", source, cleanup], {
        timeout: 120_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (err) {
      await rm(cleanup, { recursive: true, force: true });
      throw new ValidationError(`git clone failed for ${source}: ${(err as Error).message.split("\n")[0]}`);
    }
    root = cleanup;
  } else {
    root = resolve(source);
    if (!existsSync(root) || !(await stat(root)).isDirectory()) throw new ValidationError(`${source} is not a directory or git URL`);
  }
  try {
    await assertRealDirs(opts.root ?? dirname(targetDir), targetDir);
    const dirs = await findSkillDirs(root);
    if (dirs.length === 0) throw new ValidationError(`no ${SKILL_FILE} found in ${source}`);
    const report: InstallReport = { installed: [], skipped: [] };
    for (const dir of dirs) {
      const { skill, issues } = await validateSkillDir(dir);
      const name = skill?.name ?? basename(dir);
      if (opts.only && !opts.only.includes(name)) continue;
      const errors = issues.filter((i: SkillIssue) => i.level === "error");
      const blocking = errors.filter((i) => BLOCKING_CODES.has(i.code));
      if (!skill || !SKILL_NAME_RE.test(name)) {
        report.skipped.push({ name, reason: errors[0]?.message ?? "could not parse SKILL.md" });
        continue;
      }
      if (blocking.length > 0 && !opts.force) {
        report.skipped.push({ name, reason: `validation errors: ${blocking.map((e) => e.code).join(", ")} (use --force)` });
        continue;
      }
      const dest = join(targetDir, name);
      // Anything there counts, a dangling symlink too; --force removes the link itself, never what it points to.
      if (await pathTaken(dest)) {
        if (!opts.force) {
          report.skipped.push({ name, reason: "already installed (use --force to overwrite)" });
          continue;
        }
        await rm(dest, { recursive: true, force: true });
      }
      // Relative symlinks are copied as-is (not rewritten to absolute paths into
      // the source or a deleted temp clone); links leading outside the skill are dropped.
      const droppedLinks: string[] = [];
      const root = await realpath(dir);
      await cp(dir, dest, {
        recursive: true,
        verbatimSymlinks: true,
        filter: async (src) => {
          if (/(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(src.slice(dir.length))) return false;
          if (!(await lstat(src)).isSymbolicLink()) return true;
          // The link text is copied verbatim, so it must stay inside the skill by
          // itself (relative, resolved from the link's own folder) — and what it
          // points to in the source must be inside the skill as well.
          const text = await readlink(src);
          // Resolve the text where the link will live (the destination folder and
          // skill name can differ from the source's), not where it lives now.
          const destRoot = resolve(dest);
          const lexical = resolve(dirname(join(destRoot, relative(dir, src))), text);
          const lexicallyInside = !isAbsolute(text) && (lexical === destRoot || lexical.startsWith(destRoot + sep));
          const target = await realpath(src).catch(() => undefined);
          const inside = lexicallyInside && target !== undefined && (target === root || target.startsWith(root + sep));
          if (!inside) droppedLinks.push(relative(dir, src));
          return inside;
        },
      });
      report.installed.push({ name, dir: dest, warnings: issues.length - blocking.length + droppedLinks.length, ...(droppedLinks.length ? { droppedLinks } : {}) });
    }
    return report;
  } finally {
    if (cleanup) await rm(cleanup, { recursive: true, force: true });
  }
}

/** Remove a project skill directory (only directly under `targetDir`, never through a symlinked folder above it). */
export async function removeSkill(name: string, targetDir: string, root?: string): Promise<boolean> {
  if (!SKILL_NAME_RE.test(name)) throw new ValidationError(`invalid skill name "${name}"`);
  await assertRealDirs(root ?? dirname(targetDir), targetDir);
  const dir = join(targetDir, name);
  if (!existsSync(join(dir, SKILL_FILE))) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}
