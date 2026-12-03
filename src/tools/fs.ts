import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool, optionalNumber, optionalString, requireString, ToolInputError, type Tool } from "../core/tool.js";

/**
 * Workspace-confined file tools. Every path the model supplies is untrusted:
 * it is resolved against the root, rejected if it escapes (`..`, absolute
 * paths elsewhere, symlinks pointing outside), and outputs are size-capped so a
 * single call can't flood the context window.
 */
export interface FsToolOptions {
  root: string;
  /** Max characters returned by read_file (default 60k ≈ 15k tokens). */
  maxReadChars?: number;
  /** Max entries listed / matches returned (default 200). */
  maxEntries?: number;
  /** Directory names never listed or searched. */
  ignore?: string[];
  /** read_file refuses files larger than this (default 5 MB). */
  maxFileBytes?: number;
}

export const DEFAULT_IGNORE = ["node_modules", ".git", "dist", ".forge", "coverage", ".next", "__pycache__", ".venv"];

/** Credential stores and VCS internals: no file under these directories is read. */
const SECRET_DIRS = new Set([".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"]);
/** Credential files by name (public keys such as `id_rsa.pub` are not among them). */
const SECRET_FILES = new Set([".envrc", ".npmrc", ".pypirc", ".netrc", "_netrc", ".git-credentials", ".pgpass", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);
const SECRET_EXTENSION = /\.(?:pem|key|p12|pfx|jks|keystore)$/;
const ENV_FILE = /^\.env(?:\..+)?$/;
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|dist)$/;

/**
 * Whether a workspace-relative path names a well-known secrets file: `.env`
 * files (not `.env.example`), private keys, credential files, or anything in
 * `.git/`, `.ssh/`, `.aws/` and similar. The file tools never read these, so
 * their contents reach neither a model nor a trace — whatever the agent CLI's
 * own permission rules (forge's tools run in forge, see BACKENDS.md).
 */
export function isSecretPath(relPath: string): boolean {
  const parts = relPath
    .split(/[\\/]+/)
    .filter((p) => p && p !== ".")
    .map((p) => p.toLowerCase());
  const name = parts.at(-1);
  if (!name) return false;
  if (parts.some((p) => SECRET_DIRS.has(p))) return true;
  if (SECRET_FILES.has(name)) return true;
  if (ENV_FILE.test(name) && !ENV_TEMPLATE.test(name)) return true;
  return SECRET_EXTENSION.test(name);
}

/** Refuse a secrets path, by the name given and by what it resolves to (a symlink to `.env`). */
async function assertNotSecret(root: string, userPath: string, full: string): Promise<void> {
  const real = relative(await realpath(resolve(root)), full);
  if (isSecretPath(userPath) || isSecretPath(real)) {
    throw new ToolInputError(
      `${userPath} looks like a secrets file (.env, private keys, credentials, .git/): forge's file tools do not read it, so it never reaches the model or a trace. If the task needs a value from it, put that value in another file.`,
    );
  }
}

function assertInside(base: string, candidate: string, userPath: string): void {
  const rel = relative(base, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ToolInputError(`path escapes the workspace: ${userPath}`);
}

/**
 * Resolve a model-supplied path inside the workspace root. Rejects lexical
 * escapes (`..`, absolute paths elsewhere) and symlink escapes: the nearest
 * existing ancestor is canonicalized with realpath and must stay inside the
 * root, and dangling symlinks are refused (writing through one would create a
 * file wherever it points).
 */
export async function resolveInside(root: string, userPath: string): Promise<string> {
  const base = await realpath(resolve(root));
  const target = resolve(base, userPath);
  assertInside(base, target, userPath);
  const missing: string[] = [];
  let probe = target;
  for (;;) {
    let st;
    try {
      st = await lstat(probe);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(probe);
      if (parent === probe) throw new ToolInputError(`path escapes the workspace: ${userPath}`);
      missing.unshift(basename(probe));
      probe = parent;
      continue;
    }
    let real: string;
    try {
      real = await realpath(probe);
    } catch {
      throw new ToolInputError(`refusing to follow a dangling symlink: ${userPath}`);
    }
    if (st.isSymbolicLink() && missing.length === 0) {
      // the target itself is a symlink: it must resolve inside the workspace
      assertInside(base, real, userPath);
      return real;
    }
    assertInside(base, real, userPath);
    return missing.length ? join(real, ...missing) : real;
  }
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** Walk a directory without following symlinks (shared by the file tools and repo_map). */
export async function* walk(dir: string, root: string, ignore: Set<string>, depth: number): AsyncGenerator<{ path: string; isDir: boolean }> {
  if (depth < 0) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    // Never follow symlinks while listing/searching: they may point outside the workspace.
    if (ignore.has(e.name) || e.name.startsWith(".") || e.isSymbolicLink()) continue;
    const full = join(dir, e.name);
    const isDir = e.isDirectory();
    yield { path: toPosix(relative(root, full)), isDir };
    if (isDir) yield* walk(full, root, ignore, depth - 1);
  }
}

export function fsTools(opts: FsToolOptions & { allowWrite?: boolean }): Tool[] {
  const tools = [readFileTool(opts), listFilesTool(opts), searchTextTool(opts)];
  if (opts.allowWrite) tools.push(writeFileTool(opts));
  return tools;
}

export function readFileTool(opts: FsToolOptions): Tool {
  const maxChars = opts.maxReadChars ?? 60_000;
  const maxFileBytes = opts.maxFileBytes ?? 5_000_000;
  return defineTool(
    {
      name: "read_file",
      description:
        "Read a UTF-8 text file from the workspace. Use start_line/end_line (1-based, inclusive) to read only the part you need; output is prefixed with line numbers.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root" },
          start_line: { type: "number" },
          end_line: { type: "number" },
        },
        required: ["path"],
      },
    },
    async (input) => {
      const path = requireString(input, "path");
      const start = optionalNumber(input, "start_line") ?? 1;
      const end = optionalNumber(input, "end_line");
      const full = await resolveInside(opts.root, path);
      await assertNotSecret(opts.root, path, full);
      const s = await stat(full);
      if (s.isDirectory()) return { content: `${path} is a directory; use list_files`, isError: true };
      if (s.size > maxFileBytes) {
        return { content: `${path} is ${(s.size / 1e6).toFixed(1)} MB — too large to read; use search_text to find the relevant lines`, isError: true };
      }
      const text = await readFile(full, "utf8");
      if (text.includes("\u0000")) return { content: `${path} looks binary; not shown`, isError: true };
      const lines = text.split("\n");
      const from = Math.max(1, Math.floor(start));
      const to = Math.min(lines.length, Math.floor(end ?? lines.length));
      let out = "";
      for (let i = from; i <= to; i++) {
        const line = `${String(i).padStart(5)}  ${lines[i - 1]}\n`;
        if (out.length + line.length > maxChars) {
          out += `… [truncated at line ${i - 1} of ${lines.length}; request a narrower range with start_line/end_line]\n`;
          break;
        }
        out += line;
      }
      return out || "(empty file)";
    },
  );
}

export function listFilesTool(opts: FsToolOptions): Tool {
  const maxEntries = opts.maxEntries ?? 200;
  const ignore = new Set(opts.ignore ?? DEFAULT_IGNORE);
  return defineTool(
    {
      name: "list_files",
      description: "List files and directories (recursively up to `depth`, default 2) under a workspace path. Hidden and build directories are skipped.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "Directory (default: workspace root)" }, depth: { type: "number" } },
      },
    },
    async (input) => {
      const path = optionalString(input, "path") ?? ".";
      const depth = Math.min(6, Math.max(0, optionalNumber(input, "depth") ?? 2));
      const base = await realpath(resolve(opts.root));
      const dir = await resolveInside(opts.root, path);
      const lines: string[] = [];
      for await (const e of walk(dir, base, ignore, depth)) {
        if (lines.length >= maxEntries) {
          lines.push(`… (more entries omitted; narrow the path or depth)`);
          break;
        }
        lines.push(e.isDir ? `${e.path}/` : e.path);
      }
      return lines.length ? lines.join("\n") : "(empty)";
    },
  );
}

export function searchTextTool(opts: FsToolOptions): Tool {
  const maxEntries = opts.maxEntries ?? 200;
  const ignore = new Set(opts.ignore ?? DEFAULT_IGNORE);
  return defineTool(
    {
      name: "search_text",
      description: "Search workspace text files for a regular expression (case-insensitive). Returns `path:line: text` matches.",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "JavaScript regular expression" },
          path: { type: "string", description: "Directory to search (default: root)" },
          glob: { type: "string", description: "Only files whose path ends with this suffix, e.g. .ts" },
        },
        required: ["pattern"],
      },
    },
    async (input) => {
      const pattern = requireString(input, "pattern");
      const suffix = optionalString(input, "glob");
      let re: RegExp;
      try {
        re = new RegExp(pattern, "i");
      } catch (err) {
        throw new ToolInputError(`invalid regular expression: ${(err as Error).message}`);
      }
      const base = await realpath(resolve(opts.root));
      const where = optionalString(input, "path") ?? ".";
      const dir = await resolveInside(opts.root, where);
      await assertNotSecret(opts.root, where, dir);
      const hits: string[] = [];
      let secrets = 0;
      outer: for await (const e of walk(dir, base, ignore, 12)) {
        if (e.isDir || (suffix && !e.path.endsWith(suffix))) continue;
        if (isSecretPath(e.path)) {
          secrets++;
          continue;
        }
        const full = join(base, e.path);
        const s = await stat(full);
        if (s.size > 1_000_000) continue;
        const text = await readFile(full, "utf8");
        if (text.includes("\u0000")) continue;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i] as string)) {
            hits.push(`${e.path}:${i + 1}: ${(lines[i] as string).trim().slice(0, 200)}`);
            if (hits.length >= maxEntries) {
              hits.push("… (more matches omitted; refine the pattern)");
              break outer;
            }
          }
        }
      }
      const skipped = secrets ? `\n(${secrets} secrets file(s) not searched: keys, .env and credentials are never read)` : "";
      return (hits.length ? hits.join("\n") : "No matches.") + skipped;
    },
  );
}

export function writeFileTool(opts: FsToolOptions): Tool {
  return defineTool(
    {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file in the workspace (parent directories are created).",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
    async (input) => {
      const path = requireString(input, "path");
      const content = input["content"];
      if (typeof content !== "string") throw new ToolInputError(`"content" must be a string`);
      const full = await resolveInside(opts.root, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
      return `Wrote ${content.length} chars to ${path}`;
    },
  );
}
