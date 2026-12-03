import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Bm25Index } from "../core/bm25.js";
import { errorMessage } from "../core/errors.js";
import { isSecretPath } from "../core/secrets.js";
import { estimateTokens } from "../tokens/estimate.js";
import { decodeUtf8Prefix, isInside, looksBinary, readHead } from "./files.js";
import { SkillResourceError, compareSkillNames, skillIndexLine, type Skill } from "./types.js";

export const SKILL_RESOURCE_MAX_BYTES = 100_000;

/** Fixed L1 preamble placed before the skill index lines. */
export const SKILLS_INDEX_PREAMBLE = [
  "# Skills",
  "Skills are packaged instructions (plus optional reference files and scripts) for specialized tasks. Only each skill's name and description are listed below.",
  "- BEFORE starting a task that a listed skill covers, call `load_skill` with the skill's exact name and follow the instructions it returns.",
  "- When those instructions refer to a bundled file (e.g. `references/guide.md`), call `read_skill_resource` with the skill name and that relative path.",
  "- If no listed skill fits, `search_skills` finds skills by keyword.",
  "",
  "Available skills:",
].join("\n");

export interface IndexPromptOptions {
  /** Token budget for the whole index text (estimated). */
  maxTokens?: number;
  /** Relevance query (usually the task) deciding which skills survive truncation. */
  query?: string;
}

/**
 * L1: the system-prompt index — a short preamble plus one line per skill
 * (pass enabled skills only). Over `maxTokens`, the skills most relevant to
 * `query` are kept (BM25, then name order) and a `(+N more skills — use
 * search_skills)` footer is added. Returns "" when there are no skills.
 */
export function indexPrompt(skills: readonly Skill[], opts: IndexPromptOptions = {}): string {
  const unique = dedupeByName(skills).sort((a, b) => compareSkillNames(a.name, b.name));
  if (unique.length === 0) return "";
  const lines = new Map(unique.map((s) => [s.name, skillIndexLine(s)]));
  const full = [SKILLS_INDEX_PREAMBLE, ...lines.values()].join("\n");
  const max = opts.maxTokens;
  if (max === undefined || estimateTokens(full) <= max) return full;

  const ranked = rankSkills(opts.query ?? "", unique, unique.length);
  const rankedNames = new Set(ranked.map((s) => s.name));
  const order = [...ranked, ...unique.filter((s) => !rankedNames.has(s.name))];
  // Per-line estimates (+1 for the newline) upper-bound the joined text.
  let used = estimateTokens(SKILLS_INDEX_PREAMBLE) + estimateTokens(moreSkillsLine(unique.length)) + 1;
  const kept: string[] = [];
  for (const skill of order) {
    const line = lines.get(skill.name) ?? skillIndexLine(skill);
    const cost = estimateTokens(line) + 1;
    if (used + cost > max) continue;
    used += cost;
    kept.push(line);
  }
  const hidden = unique.length - kept.length;
  return [SKILLS_INDEX_PREAMBLE, ...kept, ...(hidden > 0 ? [moreSkillsLine(hidden)] : [])].join("\n");
}

function moreSkillsLine(n: number): string {
  return `(+${n} more skills — use search_skills)`;
}

export interface RenderSkillOptions {
  /** List the skill's resource files (default true). */
  resources?: boolean;
  /** Add the description as an attribute (used by eager mode, which has no index). */
  description?: boolean;
}

/** L2: the skill body wrapped in `<skill name="…">`, followed by its resource paths. */
export function renderSkillBody(skill: Skill, opts: RenderSkillOptions = {}): string {
  const attrs = [`name="${escapeAttr(skill.name)}"`];
  if (opts.description) attrs.push(`description="${escapeAttr(skill.description)}"`);
  const parts = [`<skill ${attrs.join(" ")}>`];
  if (skill.body) parts.push(skill.body);
  if (opts.resources !== false && skill.resources.length > 0) {
    const where = skill.dir ? `relative to ${skill.dir}; ` : "";
    parts.push(
      `\nResources (${where}read with read_skill_resource):\n${skill.resources.map((r) => `- ${r}`).join("\n")}`,
    );
  }
  parts.push("</skill>");
  return parts.join("\n");
}

/**
 * Validate a model-supplied resource path: relative, no `..` segments, no
 * NUL; backslashes become `/`, `./` and empty segments are dropped.
 */
export function normalizeSkillResourcePath(path: string): string {
  const p = path.trim().replace(/\\/g, "/");
  if (!p || p.includes("\0")) throw new SkillResourceError("resource path must be a non-empty relative path");
  if (p.startsWith("/") || isAbsolute(p) || /^[a-zA-Z]:/.test(p)) {
    throw new SkillResourceError(`resource path "${path}" must be relative to the skill directory`);
  }
  const segments = p.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) throw new SkillResourceError(`resource path "${path}" must not contain ".."`);
  if (segments.length === 0) throw new SkillResourceError("resource path must name a file");
  return segments.join("/");
}

/**
 * L3: read one resource file of a skill as text. Only paths listed in
 * `skill.resources` are readable, and the resolved real path (symlinks
 * followed) must stay inside the skill directory. Files over `maxBytes` are
 * truncated with a notice; binary files are rejected.
 */
export async function readSkillResource(
  skill: Skill,
  relPath: string,
  opts: { maxBytes?: number } = {},
): Promise<string> {
  const rel = normalizeSkillResourcePath(relPath);
  if (!skill.resources.includes(rel)) {
    const available = skill.resources.length
      ? ` Available: ${skill.resources.slice(0, 30).join(", ")}${skill.resources.length > 30 ? ", …" : ""}`
      : " This skill has no resource files.";
    throw new SkillResourceError(`skill "${skill.name}" has no resource "${rel}".${available}`);
  }
  if (!skill.dir) throw new SkillResourceError(`skill "${skill.name}" has no directory to read resources from`);
  const base = resolve(skill.dir);
  const abs = resolve(base, rel);
  if (!isInside(base, abs)) throw new SkillResourceError(`resource "${rel}" is outside the skill directory`);
  let real: string;
  try {
    const [realBase, realFile] = await Promise.all([realpath(base), realpath(abs)]);
    if (!isInside(realBase, realFile)) {
      throw new SkillResourceError(`resource "${rel}" resolves outside the skill directory`);
    }
    // By its name and by where it leads (notes.txt -> .env): secrets never reach the model or a trace.
    if (isSecretPath(rel) || isSecretPath(relative(realBase, realFile))) {
      throw new SkillResourceError(`resource "${rel}" looks like a secrets file (.env, private keys, credentials): skill resources do not include it`);
    }
    if (!(await stat(realFile)).isFile()) throw new SkillResourceError(`resource "${rel}" is not a file`);
    real = realFile;
  } catch (err) {
    if (err instanceof SkillResourceError) throw err;
    throw new SkillResourceError(`resource "${rel}" of skill "${skill.name}" cannot be read (${errorMessage(err)})`);
  }
  const requested = opts.maxBytes ?? SKILL_RESOURCE_MAX_BYTES;
  const maxBytes = Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : SKILL_RESOURCE_MAX_BYTES;
  const { buf, size } = await readHead(real, maxBytes);
  if (looksBinary(buf)) throw new SkillResourceError(`resource "${rel}" is a binary file and cannot be read as text`);
  const truncated = buf.length < size;
  const text = decodeUtf8Prefix(buf, truncated);
  if (!truncated) return text;
  return `${text}\n\n[truncated: showing the first ${Buffer.byteLength(text)} of ${size} bytes of ${rel}]`;
}

/**
 * Rank skills by BM25 relevance to `query` over name (hyphen/underscore
 * split, boosted), description and tags; ties by name. Non-matching skills are
 * omitted. Works for CJK queries (character bigrams).
 */
/** BM25 relevance of skills to a query (name, description and tags), best first. */
export function scoreSkills(query: string, skills: readonly Skill[], limit = 10): { skill: Skill; score: number }[] {
  const unique = dedupeByName(skills);
  if (!query.trim() || unique.length === 0 || limit <= 0) return [];
  const byName = new Map(unique.map((s) => [s.name, s]));
  const index = new Bm25Index(
    unique.map((s) => ({
      id: s.name,
      text: [s.name, s.name.replace(/[-_.]+/g, " "), s.description, s.tags.join(" ")].join("\n"),
    })),
  );
  return index.search(query, limit).flatMap((hit) => {
    const skill = byName.get(hit.id);
    return skill ? [{ skill, score: hit.score }] : [];
  });
}

export function rankSkills(query: string, skills: readonly Skill[], limit = 10): Skill[] {
  return scoreSkills(query, skills, limit).map((h) => h.skill);
}

/**
 * "Did you mean" candidates for an unknown skill name: BM25 matches first,
 * then the nearest names by edit distance.
 */
export function suggestSkillNames(query: string, skills: readonly Skill[], limit = 3): string[] {
  const q = query.trim().toLowerCase().slice(0, 200);
  const out = rankSkills(q, skills, limit).map((s) => s.name);
  const rest = dedupeByName(skills)
    .filter((s) => !out.includes(s.name))
    .map((s) => ({ name: s.name, d: s.name.includes(q) || q.includes(s.name) ? 0 : levenshtein(q, s.name) }))
    .sort((a, b) => a.d - b.d || compareSkillNames(a.name, b.name));
  for (const r of rest) {
    if (out.length >= limit) break;
    out.push(r.name);
  }
  return out;
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur.push(Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

/** First occurrence of each name wins. */
function dedupeByName(skills: readonly Skill[]): Skill[] {
  const seen = new Set<string>();
  const out: Skill[] = [];
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  return out;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
