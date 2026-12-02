import { basename, posix } from "node:path";
import { estimateTokens } from "../tokens/estimate.js";
import { loadSkillDir } from "./parse.js";
import {
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_FILE,
  SKILL_MAX_RESOURCES,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_RE,
  SkillParseError,
  type Skill,
  type SkillIssue,
} from "./types.js";

/** Bodies above this many estimated tokens should move detail into references/. */
export const SKILL_BODY_MAX_TOKENS = 5000;
export const SKILL_DESCRIPTION_MIN_LENGTH = 20;
const RESERVED_WORDS = ["anthropic", "claude"];

/** Check a skill against the Agent Skills rules and authoring best practices. */
export function validateSkill(skill: Skill): SkillIssue[] {
  const issues: SkillIssue[] = [];
  const error = (code: string, message: string) => issues.push({ level: "error", code, message });
  const warn = (code: string, message: string) => issues.push({ level: "warning", code, message });

  const name = skill.name;
  if (!name) {
    error("name-missing", "name is required");
  } else {
    if (name.length > SKILL_NAME_MAX_LENGTH) {
      error("name-too-long", `name is ${name.length} characters (max ${SKILL_NAME_MAX_LENGTH})`);
    }
    if (!SKILL_NAME_RE.test(name)) {
      error("name-format", `name "${name}" must use only lowercase letters, digits and single hyphens (e.g. "pdf-forms")`);
    }
    const reserved = RESERVED_WORDS.find((w) => name.includes(w));
    if (reserved) warn("name-reserved", `name "${name}" contains the reserved word "${reserved}"`);
    if (skill.dir && basename(skill.dir) !== name) {
      warn("name-mismatch", `name "${name}" does not match its directory name "${basename(skill.dir)}"`);
    }
  }

  const description = skill.description.trim();
  if (!description) {
    error("description-missing", "description is required: say what the skill does and when to use it");
  } else if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    error("description-too-long", `description is ${description.length} characters (max ${SKILL_DESCRIPTION_MAX_LENGTH})`);
  } else if (description.length < SKILL_DESCRIPTION_MIN_LENGTH) {
    warn(
      "description-too-short",
      `description is only ${description.length} characters; say what the skill does AND when to use it`,
    );
  }

  if (!skill.body.trim()) {
    warn("body-empty", `${SKILL_FILE} has no instructions after the frontmatter`);
  } else {
    const tokens = estimateTokens(skill.body);
    if (tokens > SKILL_BODY_MAX_TOKENS) {
      warn(
        "body-too-long",
        `body is ~${tokens} tokens (recommended max ${SKILL_BODY_MAX_TOKENS}); move detail into references/ files and link to them`,
      );
    }
    const lines = skill.body.split("\n").length;
    if (lines > 500) warn("body-too-many-lines", `body has ${lines} lines (spec recommends under 500)`);
  }

  // Agent Skills spec: optional `compatibility` must be 1-500 characters.
  const compatibility = skill.frontmatter["compatibility"];
  if (compatibility !== undefined && (typeof compatibility !== "string" || compatibility.length === 0 || compatibility.length > 500)) {
    error("compatibility-invalid", "compatibility must be a string of 1-500 characters");
  }

  // A capped resource list is incomplete, so link checks would be unreliable.
  if (skill.resources.length < SKILL_MAX_RESOURCES) {
    for (const target of brokenSkillLinks(skill.body, skill.resources)) {
      warn(
        "broken-link",
        target === ".." || target.startsWith("../")
          ? `link "${target}" points outside the skill directory`
          : `link "${target}" does not match any file in the skill directory`,
      );
    }
  }
  return issues;
}

export function hasSkillErrors(issues: readonly SkillIssue[]): boolean {
  return issues.some((i) => i.level === "error");
}

/**
 * Load and validate a skill directory. Parse failures become a single
 * `parse` error issue instead of throwing.
 */
export async function validateSkillDir(dir: string): Promise<{ skill?: Skill; issues: SkillIssue[] }> {
  try {
    const skill = await loadSkillDir(dir);
    return { skill, issues: validateSkill(skill) };
  } catch (err) {
    if (err instanceof SkillParseError) return { issues: [{ level: "error", code: "parse", message: err.message }] };
    throw err;
  }
}

/** Relative link targets in a markdown body that are not files of the skill. */
export function brokenSkillLinks(body: string, resources: readonly string[]): string[] {
  const files = new Set(resources);
  const exists = (target: string) =>
    target === SKILL_FILE || files.has(target) || resources.some((r) => r.startsWith(`${target.replace(/\/+$/, "")}/`));
  const broken: string[] = [];
  for (const raw of markdownLinkTargets(body)) {
    const target = normalizeLinkTarget(raw);
    if (target === undefined || exists(target) || broken.includes(target)) continue;
    broken.push(target);
  }
  return broken;
}

function markdownLinkTargets(body: string): string[] {
  const prose = body
    // Fenced code blocks (``` or ~~~), unclosed ones run to the end.
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[ \t]*$|(?![\s\S]))/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const targets: string[] = [];
  const inline = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
  for (const m of prose.matchAll(inline)) if (m[1]) targets.push(m[1]);
  const definitions = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(<[^>\n]+>|\S+)/gm;
  for (const m of prose.matchAll(definitions)) if (m[1]) targets.push(m[1]);
  return targets;
}

/** Normalized relative path, or undefined for URLs, anchors and absolute paths. */
function normalizeLinkTarget(raw: string): string | undefined {
  let target = raw.replace(/^<|>$/g, "").trim();
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || /^[#/\\~]/.test(target)) return undefined;
  target = target.replace(/[?#].*$/, "");
  try {
    target = decodeURI(target);
  } catch {
    // keep as written
  }
  const normalized = posix.normalize(target.replace(/\\/g, "/")).replace(/^\.\//, "");
  return normalized === "." || normalized === "" ? undefined : normalized;
}
