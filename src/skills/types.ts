import { ForgeError } from "../core/errors.js";
import { oneLine } from "./files.js";

/**
 * Skill data model (Anthropic "Agent Skills" format).
 *
 * A skill is a directory with a `SKILL.md` (YAML frontmatter + markdown body);
 * every other file in the directory is a resource. Skills are disclosed to the
 * model progressively:
 *   L1 — one index line (`- name: description`) in the system prompt,
 *   L2 — the SKILL.md body, loaded on demand with `load_skill`,
 *   L3 — individual resource files, read on demand with `read_skill_resource`.
 */

export const SKILL_FILE = "SKILL.md";
export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
/** Resource listing cap per skill (files beyond it are not listed or readable). */
export const SKILL_MAX_RESOURCES = 200;
/** Lowercase letters/digits in hyphen-separated groups (no leading, trailing or double hyphens). */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Estimated token cost per disclosure level (estimates, not exact counts). */
export interface SkillTokens {
  /** The L1 index line `- name: description`. */
  l1: number;
  /** The SKILL.md body. */
  l2: number;
  /** Sum over text resource files (binary files are skipped). */
  l3: number;
}

export interface Skill {
  name: string;
  /** Whitespace-normalized description: what the skill does and when to use it. */
  description: string;
  /** Absolute skill directory ("" for programmatic skills without files). */
  dir: string;
  /** Absolute path of SKILL.md ("" when the skill was not loaded from disk). */
  file: string;
  /** Where the skill came from: the registry root label ("project", "user", "bundled", ...). */
  source: string;
  /** Raw parsed frontmatter. */
  frontmatter: Record<string, unknown>;
  body: string;
  tags: string[];
  /** Relative POSIX paths of the other files in the skill directory (sorted). */
  resources: string[];
  tokens: SkillTokens;
  version?: string;
  license?: string;
  /** Normalized `allowed-tools` frontmatter. */
  allowedTools?: string[];
}

export interface SkillIssue {
  level: "error" | "warning";
  code: string;
  message: string;
}

/** SKILL.md could not be read or its frontmatter is missing/invalid. */
export class SkillParseError extends ForgeError {
  readonly file: string;
  constructor(message: string, file = "") {
    super("skill_parse", message);
    this.name = "SkillParseError";
    this.file = file;
  }
}

/** A resource path was rejected (traversal, unknown file, binary...). */
export class SkillResourceError extends ForgeError {
  constructor(message: string) {
    super("skill_resource", message);
    this.name = "SkillResourceError";
  }
}

/** The L1 index line for a skill. */
export function skillIndexLine(skill: Pick<Skill, "name" | "description">): string {
  let description = oneLine(skill.description);
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    description = `${description.slice(0, SKILL_DESCRIPTION_MAX_LENGTH - 1)}…`;
  }
  return `- ${skill.name}: ${description}`;
}

/** Deterministic (locale-independent) ordering by name. */
export function compareSkillNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
