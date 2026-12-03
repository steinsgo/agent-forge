import type { AgentPlugin } from "../core/plugin.js";
import type { SystemBlock } from "../core/types.js";
import { estimateTokens } from "../tokens/estimate.js";
import { indexPrompt, renderSkillBody, scoreSkills } from "./disclosure.js";
import type { SkillRegistry } from "./registry.js";
import { SkillLoadTracker, skillTools } from "./tools.js";
import type { Skill } from "./types.js";

export interface SkillsPluginOptions {
  /**
   * "progressive" (default): L1 index in the system prompt + load tools.
   * "eager": every skill body in the system prompt, no tools (naive baseline).
   */
  mode?: "progressive" | "eager";
  /** Token budget for the L1 index; over it, the skills most relevant to the task are kept. */
  maxIndexTokens?: number;
  /** Only these skills (names; `*` wildcards allowed). Default: all enabled. */
  include?: string[];
  /** Never these skills (names; `*` wildcards allowed). */
  exclude?: string[];
  /** Skills whose bodies go straight into the system prompt (progressive mode). */
  preload?: string[];
  /** Byte cap per `read_skill_resource` call. */
  maxResourceBytes?: number;
  /**
   * Preload the single most relevant skill when it clearly matches the task
   * (BM25 score ≥ minScore and ≥ minRatio × the runner-up), saving the
   * load_skill round trip. `true` uses minScore 1.5 and minRatio 1.5.
   */
  autoPreload?: boolean | { minScore?: number; minRatio?: number };
}

/** Wires a SkillRegistry into an agent run (system blocks + tools). */
export function skillsPlugin(registry: SkillRegistry, opts: SkillsPluginOptions = {}): AgentPlugin {
  const mode = opts.mode ?? "progressive";
  const include = opts.include?.length ? opts.include.map(globToRegExp) : undefined;
  const exclude = (opts.exclude ?? []).map(globToRegExp);
  const filter = (s: Skill): boolean =>
    (!include || include.some((re) => re.test(s.name))) && !exclude.some((re) => re.test(s.name));
  const tracker = new SkillLoadTracker();
  // Skills auto-preloaded in a conversation, by trace: a follow-up message ("make it shorter") keeps
  // them, though it would not match on its own — and the system prompt stays the same across turns.
  const conversationPreloads = new Map<string, string[]>();
  const tools =
    mode === "progressive"
      ? skillTools(registry, { filter, tracker, ...(opts.maxResourceBytes ? { maxResourceBytes: opts.maxResourceBytes } : {}) })
      : [];

  return {
    name: "skills",
    systemBlocks(run): SystemBlock[] {
      const skills = registry.list().filter(filter);
      if (skills.length === 0) return [];
      if (mode === "eager") {
        const text = [
          "# Skills",
          "The following skills are loaded in full. Follow the instructions of every skill relevant to the task.",
          ...skills.map((s) => renderSkillBody(s, { resources: false, description: true })),
        ].join("\n\n");
        return [{ label: "skills-eager", text }];
      }
      const blocks: SystemBlock[] = [
        { label: "skills-index", text: indexPrompt(skills, { query: run.task, maxTokens: opts.maxIndexTokens }) },
      ];
      const bodies: string[] = [];
      const seen = new Set<string>();
      const preload = [...(opts.preload ?? [])];
      if (opts.autoPreload) {
        const cfg = typeof opts.autoPreload === "object" ? opts.autoPreload : {};
        const earlier = run.history ? (conversationPreloads.get(run.traceId) ?? []) : [];
        const auto = [...earlier];
        const [top, second] = scoreSkills(run.task, skills, 2);
        if (top && top.score >= (cfg.minScore ?? 1.5) && (!second || top.score >= (cfg.minRatio ?? 1.5) * second.score) && !auto.includes(top.skill.name)) {
          auto.push(top.skill.name);
        }
        preload.push(...auto);
        conversationPreloads.delete(run.traceId);
        if (auto.length) conversationPreloads.set(run.traceId, auto);
        // Bounded: the oldest conversations are forgotten first.
        for (const key of conversationPreloads.keys()) {
          if (conversationPreloads.size <= 500) break;
          conversationPreloads.delete(key);
        }
      }
      for (const name of preload) {
        if (seen.has(name)) continue;
        seen.add(name);
        const skill = skills.find((s) => s.name === name);
        if (!skill) {
          run.events.emit({ type: "log", level: "warn", message: `skills: preload "${name}" is not an available skill` });
          continue;
        }
        const text = renderSkillBody(skill);
        tracker.markLoaded(run.runId, skill.name);
        run.events.emit({ type: "skill.load", skill: skill.name, level: 2, estTokens: estimateTokens(text) });
        bodies.push(text);
      }
      if (bodies.length > 0) blocks.push({ label: "skills-preload", text: bodies.join("\n\n") });
      return blocks;
    },
    tools() {
      return tools;
    },
    onRunEnd(run) {
      tracker.forgetRun(run.runId);
    },
  };
}

function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}
