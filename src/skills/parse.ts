import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseDocument, type YAMLError } from "yaml";
import { errorMessage } from "../core/errors.js";
import { isSecretPath } from "../core/secrets.js";
import { estimateTokens } from "../tokens/estimate.js";
import { decodeUtf8Prefix, isErrno, isInside, isRecord, looksBinary, mapLimit, oneLine, readHead } from "./files.js";
import { SKILL_FILE, SKILL_MAX_RESOURCES, SkillParseError, skillIndexLine, type Skill } from "./types.js";

export interface ParseSkillOptions {
  /** Absolute skill directory ("" if none). */
  dir?: string;
  /** Path of the SKILL.md (used in error messages). */
  file?: string;
  /** Source label, e.g. the registry root label. Default "inline". */
  source?: string;
}

/**
 * Parse SKILL.md text: YAML frontmatter between `---` lines, then the body.
 * Throws `SkillParseError` for missing/invalid frontmatter or missing
 * `name`/`description`. Content rules (name format, lengths) are checked by
 * `validateSkill`, not here. Resources are empty and `tokens.l3` is 0; use
 * `loadSkillDir` to also scan the directory.
 */
export function parseSkillMarkdown(text: string, opts: ParseSkillOptions = {}): Skill {
  const dir = opts.dir ?? "";
  const file = opts.file ?? (dir ? join(dir, SKILL_FILE) : SKILL_FILE);
  const fail = (message: string) => new SkillParseError(`${file}: ${message}`, file);

  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = withoutBom.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length && (lines[start] ?? "").trim() === "") start++;
  if ((lines[start] ?? "").trimEnd() !== "---") {
    throw fail("missing YAML frontmatter (SKILL.md must start with a '---' line, then name and description, then '---')");
  }
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  if (end < 0) throw fail("unterminated YAML frontmatter (no closing '---' line)");

  const doc = parseDocument(lines.slice(start + 1, end).join("\n"), { uniqueKeys: true });
  const yamlError = doc.errors[0];
  if (yamlError) throw fail(`invalid YAML frontmatter: ${describeYamlError(yamlError, start + 1)}`);
  const data: unknown = doc.toJS({ maxAliasCount: 100 });
  if (!isRecord(data)) throw fail("frontmatter must be a YAML mapping with at least 'name' and 'description'");

  const str = (key: string): string | undefined => {
    const v = data[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    throw fail(`frontmatter field '${key}' must be a string`);
  };
  const list = (key: string, split: (s: string) => string[]): string[] | undefined => {
    const v = data[key];
    if (v === undefined || v === null) return undefined;
    const items: unknown[] | undefined = typeof v === "string" ? split(v) : Array.isArray(v) ? (v as unknown[]) : undefined;
    if (!items || !items.every((x) => typeof x === "string" || typeof x === "number")) {
      throw fail(`frontmatter field '${key}' must be a string or a list of strings`);
    }
    return [...new Set(items.map((x) => String(x).trim()).filter(Boolean))];
  };

  const name = str("name")?.trim();
  if (!name) throw fail("missing required frontmatter field 'name'");
  const rawDescription = str("description");
  if (rawDescription === undefined) throw fail("missing required frontmatter field 'description'");
  if (data.metadata !== undefined && data.metadata !== null && !isRecord(data.metadata)) {
    throw fail("frontmatter field 'metadata' must be a mapping");
  }
  const description = oneLine(rawDescription);
  const version = str("version")?.trim();
  const license = str("license")?.trim();
  const allowedTools = list("allowed-tools", splitToolList);
  const body = lines
    .slice(end + 1)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();

  const skill: Skill = {
    name,
    description,
    dir,
    file,
    source: opts.source ?? "inline",
    frontmatter: data,
    body,
    tags: list("tags", (s) => s.split(",")) ?? [],
    resources: [],
    tokens: { l1: estimateTokens(skillIndexLine({ name, description })), l2: estimateTokens(body), l3: 0 },
  };
  if (version) skill.version = version;
  if (license) skill.license = license;
  if (allowedTools) skill.allowedTools = allowedTools;
  return skill;
}

/** Load `<dir>/SKILL.md` and scan the directory's resources (L3 token estimate included). */
export async function loadSkillDir(dir: string, source = "local"): Promise<Skill> {
  const abs = resolve(dir);
  const file = join(abs, SKILL_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    throw new SkillParseError(`${file}: cannot read ${SKILL_FILE} (${errorMessage(err)})`, file);
  }
  const skill = parseSkillMarkdown(text, { dir: abs, file, source });
  const { resources, l3 } = await scanSkillResources(abs);
  return { ...skill, resources, tokens: { ...skill.tokens, l3 } };
}

export interface CreateSkillInput {
  name: string;
  description: string;
  body?: string;
  source?: string;
  dir?: string;
  file?: string;
  tags?: string[];
  resources?: string[];
  frontmatter?: Record<string, unknown>;
  version?: string;
}

/** Build a programmatic skill (no files needed); token estimates are computed. */
export function createSkill(input: CreateSkillInput): Skill {
  const description = oneLine(input.description);
  const body = (input.body ?? "").trim();
  const skill: Skill = {
    name: input.name,
    description,
    dir: input.dir ?? "",
    file: input.file ?? "",
    source: input.source ?? "programmatic",
    frontmatter: input.frontmatter ?? { name: input.name, description },
    body,
    tags: input.tags ?? [],
    resources: input.resources ?? [],
    tokens: { l1: estimateTokens(skillIndexLine({ name: input.name, description })), l2: estimateTokens(body), l3: 0 },
  };
  if (input.version) skill.version = input.version;
  return skill;
}

const SKIP_NAMES = new Set(["node_modules", "__pycache__"]);
const MAX_RESOURCE_DEPTH = 8;
/** Files larger than this are token-estimated from a sample (linear extrapolation). */
const L3_SAMPLE_BYTES = 1 << 20;

/**
 * List a skill directory's resources: relative POSIX paths of all files except
 * the top-level SKILL.md, recursively, skipping dotfiles/dot-directories,
 * node_modules and __pycache__; capped at `SKILL_MAX_RESOURCES`. Symlinked
 * files are listed only when they resolve inside the skill directory;
 * symlinked directories are not followed. Secrets files (`isSecretPath`, by
 * name and by where a symlink leads) are never resources. `l3` sums the token
 * estimates of the text files.
 */
export async function scanSkillResources(dir: string): Promise<{ resources: string[]; l3: number }> {
  const root = resolve(dir);
  const realRoot = await realpath(root);
  const files: string[] = [];
  const walk = async (rel: string, depth: number): Promise<void> => {
    const entries = await readdir(rel ? join(root, rel) : root, { withFileTypes: true }).catch((): Dirent[] => []);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= SKILL_MAX_RESOURCES) return;
      if (entry.name.startsWith(".") || SKIP_NAMES.has(entry.name)) continue;
      if (!rel && entry.name === SKILL_FILE) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isSecretPath(childRel)) continue;
      if (entry.isDirectory()) {
        if (depth < MAX_RESOURCE_DEPTH) await walk(childRel, depth + 1);
      } else if (entry.isFile()) {
        files.push(childRel);
      } else if (entry.isSymbolicLink()) {
        // Listed only when it resolves to a file inside the skill that is not a secrets file (notes.txt -> .env).
        const real = await realFileInside(realRoot, join(root, childRel));
        if (real !== undefined && !isSecretPath(relative(realRoot, real))) files.push(childRel);
      }
    }
  };
  await walk("", 1);
  files.sort();
  const tokens = await mapLimit(files, 16, (f) => textFileTokens(join(root, f)));
  return { resources: files, l3: tokens.reduce((a, b) => a + b, 0) };
}

/** The real path of `path` when it is a file inside `realRoot`; undefined otherwise. */
async function realFileInside(realRoot: string, path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    return isInside(realRoot, real) && (await stat(real)).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

async function textFileTokens(path: string): Promise<number> {
  try {
    const { buf, size } = await readHead(path, L3_SAMPLE_BYTES);
    if (buf.length === 0 || looksBinary(buf)) return 0;
    const truncated = buf.length < size;
    const estimate = estimateTokens(decodeUtf8Prefix(buf, truncated));
    return truncated ? Math.round(estimate * (size / buf.length)) : estimate;
  } catch (err) {
    if (isErrno(err, "ENOENT", "EACCES", "EISDIR")) return 0;
    throw err;
  }
}

/** Split `allowed-tools` given as one string: commas or whitespace outside parentheses. */
function splitToolList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (current.trim()) out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** First line of a YAML error, with the position mapped to a SKILL.md line number. */
function describeYamlError(err: YAMLError, lineOffset: number): string {
  const first = (err.message.split("\n")[0] ?? err.message).replace(/ at line \d+, column \d+:?$/, "");
  const pos = err.linePos?.[0];
  const where = pos ? ` (SKILL.md line ${pos.line + lineOffset})` : "";
  const hint = err.code === "BLOCK_AS_IMPLICIT_KEY" ? " — quote values that contain ': '" : "";
  return `${first}${where}${hint}`;
}
