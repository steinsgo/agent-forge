import { randomBytes } from "node:crypto";
import { chmod, lstat, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { ValidationError } from "../core/errors.js";

/**
 * Replace `file` atomically: the data goes to a temp file next to it with an
 * unguessable name, created exclusively (a symlink planted under a predictable
 * name is never followed), which is then renamed over `file` (replacing a
 * symlink at `file` itself, never writing through it). `keepMode` keeps the
 * permissions of the file it replaces (a 0600 config stays 0600).
 */
export async function writeFileAtomic(file: string, data: string | Uint8Array, opts: { keepMode?: boolean; mode?: number } = {}): Promise<void> {
  let mode = opts.mode;
  if (opts.keepMode) {
    const st = await lstat(file).catch(() => undefined);
    if (st?.isFile()) mode = st.mode & 0o777;
  }
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined) await chmod(tmp, mode); // the umask may have narrowed it
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Every folder from `root` (exclusive) down to `dir` (inclusive) that exists
 * must be a real folder, not a symlink: a repository can ship `.forge` or
 * `.forge/skills` as a link to anywhere, and writing "into" it would write there.
 */
export async function assertRealDirs(root: string, dir: string): Promise<void> {
  const rel = relative(root, dir);
  if (rel === "") return;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ValidationError(`${dir} is not inside ${root}`);
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    const st = await lstat(cur).catch(() => undefined);
    if (!st) return; // nothing below it exists either
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ValidationError(`${relative(root, cur) || cur} is a symlink or not a folder: forge does not write or delete through it`);
    }
  }
}

/** Whether anything is at `p` — a file, a folder, or a symlink, dangling or not (existsSync misses dangling links). */
export async function pathTaken(p: string): Promise<boolean> {
  return (await lstat(p).catch(() => undefined)) !== undefined;
}

/**
 * Write a new file at `file`, replacing whatever is there: a symlink there is
 * removed (not followed), and the file is created exclusively.
 */
export async function replaceFile(file: string, data: string | Uint8Array): Promise<void> {
  await rm(file, { recursive: true, force: true });
  await writeFile(file, data, { flag: "wx" });
}
