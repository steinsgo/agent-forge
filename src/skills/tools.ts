import {
  ToolInputError,
  defineTool,
  optionalNumber,
  requireString,
  type Tool,
  type ToolResultValue,
} from "../core/tool.js";
import { estimateTokens } from "../tokens/estimate.js";
import {
  SKILL_RESOURCE_MAX_BYTES,
  normalizeSkillResourcePath,
  rankSkills,
  readSkillResource,
  renderSkillBody,
  suggestSkillNames,
} from "./disclosure.js";
import type { SkillRegistry } from "./registry.js";
import { SkillResourceError, skillIndexLine, type Skill } from "./types.js";

/**
 * Remembers which skills each run has already loaded so a repeated
 * `load_skill` gets a short reminder instead of the whole body again. Keeps at
 * most `maxRuns` runs (oldest dropped first); `forgetRun` frees one early.
 */
export class SkillLoadTracker {
  private readonly runs = new Map<string, Set<string>>();

  constructor(private readonly maxRuns = 1000) {}

  isLoaded(runId: string, name: string): boolean {
    return this.runs.get(runId)?.has(name) ?? false;
  }

  markLoaded(runId: string, name: string): void {
    let set = this.runs.get(runId);
    if (!set) {
      set = new Set();
      this.runs.set(runId, set);
      while (this.runs.size > this.maxRuns) {
        const oldest = this.runs.keys().next();
        if (oldest.done) break;
        this.runs.delete(oldest.value);
      }
    }
    set.add(name);
  }

  loaded(runId: string): string[] {
    return [...(this.runs.get(runId) ?? [])];
  }

  forgetRun(runId: string): void {
    this.runs.delete(runId);
  }
}

export interface SkillToolsOptions {
  /** Restrict which (enabled) skills the tools can see. */
  filter?: (skill: Skill) => boolean;
  /** Share load tracking with a plugin (preloads count as loaded). */
  tracker?: SkillLoadTracker;
  /** Byte cap per `read_skill_resource` call (default 100 000). */
  maxResourceBytes?: number;
}

export const SKILL_TOOL_NAMES = ["load_skill", "read_skill_resource", "search_skills"] as const;

/**
 * The progressive-disclosure tools: `load_skill` (L2), `read_skill_resource`
 * (L3) and `search_skills`. Skills are looked up at call time, so registry
 * changes apply immediately; disabled skills are treated as unknown.
 */
export function skillTools(registry: SkillRegistry, opts: SkillToolsOptions = {}): Tool[] {
  const tracker = opts.tracker ?? new SkillLoadTracker();
  const maxBytes = opts.maxResourceBytes ?? SKILL_RESOURCE_MAX_BYTES;
  const visible = (): Skill[] => registry.list().filter((s) => opts.filter?.(s) ?? true);
  const lookup = (name: string): Skill | undefined => {
    const skills = visible();
    const wanted = name.trim().toLowerCase();
    return skills.find((s) => s.name === name) ?? skills.find((s) => s.name.toLowerCase() === wanted);
  };
  const unknown = (name: string): ToolResultValue => {
    const skills = visible();
    if (skills.length === 0) return { content: "No skills are available.", isError: true };
    const closest = suggestSkillNames(name, skills, 3);
    return {
      content: `Unknown skill "${name}". Closest names: ${closest.join(", ")}. Use search_skills to find skills by topic.`,
      isError: true,
    };
  };

  const loadSkill = defineTool(
    {
      name: "load_skill",
      description:
        "Load a skill's full instructions by its exact name (as listed in the skills index). Call this BEFORE doing a task that a skill covers, then follow the returned instructions.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact skill name, e.g. \"pdf-forms\"." },
          reload: {
            type: "boolean",
            description: "Send the instructions again even if already loaded in this conversation (e.g. after compaction).",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    (input, ctx) => {
      const name = requireString(input, "name");
      const reload = input.reload ?? false;
      if (typeof reload !== "boolean") throw new ToolInputError('"reload" must be a boolean');
      const skill = lookup(name);
      if (!skill) return unknown(name);
      if (!reload && tracker.isLoaded(ctx.runId, skill.name)) {
        return `Skill "${skill.name}" is already loaded above in this conversation; follow those instructions. If they are no longer visible, call load_skill again with reload: true.`;
      }
      const content = renderSkillBody(skill);
      tracker.markLoaded(ctx.runId, skill.name);
      ctx.events.emit({ type: "skill.load", skill: skill.name, level: 2, estTokens: estimateTokens(content) });
      return content;
    },
  );

  const readResource = defineTool(
    {
      name: "read_skill_resource",
      description:
        "Read a file bundled with a skill (e.g. references/guide.md) by skill name and the path relative to the skill directory, as listed after load_skill.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact skill name." },
          path: { type: "string", description: "File path relative to the skill directory, e.g. \"references/forms.md\"." },
        },
        required: ["name", "path"],
        additionalProperties: false,
      },
    },
    async (input, ctx) => {
      const name = requireString(input, "name");
      const path = requireString(input, "path");
      const skill = lookup(name);
      if (!skill) return unknown(name);
      try {
        const resource = normalizeSkillResourcePath(path);
        const content = await readSkillResource(skill, resource, { maxBytes });
        ctx.events.emit({ type: "skill.load", skill: skill.name, level: 3, resource, estTokens: estimateTokens(content) });
        return content;
      } catch (err) {
        if (err instanceof SkillResourceError) return { content: err.message, isError: true };
        throw err;
      }
    },
  );

  const searchSkills = defineTool(
    {
      name: "search_skills",
      description: "Search the available skills by keywords (any language); returns matching skill names and descriptions.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "What you need to do, in a few words." },
          limit: { type: "number", description: "Maximum results (default 5, max 25)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    (input) => {
      const query = requireString(input, "query");
      const limit = Math.min(25, Math.max(1, Math.floor(optionalNumber(input, "limit") ?? 5)));
      const hits = rankSkills(query, visible(), limit);
      if (hits.length === 0) return `No skills match "${query}".`;
      return `${hits.map(skillIndexLine).join("\n")}\n(load one with load_skill)`;
    },
  );

  return [loadSkill, readResource, searchSkills];
}
