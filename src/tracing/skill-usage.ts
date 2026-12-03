import type { WorkspacePaths } from "../storage/workspace.js";
import { listTraces, readTrace } from "./recorder.js";

/** How one skill was used in the recorded traces. */
export interface SkillUsage {
  skill: string;
  /** SKILL.md bodies loaded (by the agent's load_skill call or the plugin's auto-preload). */
  loads: number;
  /** Resource files read through read_skill_resource. */
  resourceReads: number;
  /** Estimated tokens those loads put into prompts. */
  tokens: number;
  /** Traces in which it was used. */
  traces: number;
  lastUsed: string;
}

export interface SkillUsageReport {
  days: number;
  since: string;
  /** Traces looked at (those written to in the window). */
  traces: number;
  /** Used skills, most loads first. */
  skills: SkillUsage[];
}

/**
 * Skill usage from the `skill.load` events of recent traces. Only traces
 * written to in the window are read, so old history costs nothing. A CLI
 * agent that reads a SKILL.md with its own tools (no tool bridge) is not seen.
 */
export async function skillUsage(paths: WorkspacePaths, opts: { days?: number; now?: Date } = {}): Promise<SkillUsageReport> {
  const days = opts.days ?? 30;
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - days * 86_400_000);
  const recent = (await listTraces(paths)).filter((t) => Date.parse(t.modifiedAt) >= since.getTime());
  const bySkill = new Map<string, SkillUsage & { traceIds: Set<string> }>();
  for (const t of recent) {
    for (const e of await readTrace(paths, t.traceId)) {
      if (e.type !== "skill.load" || Date.parse(e.ts) < since.getTime()) continue;
      let u = bySkill.get(e.skill);
      if (!u) {
        u = { skill: e.skill, loads: 0, resourceReads: 0, tokens: 0, traces: 0, lastUsed: e.ts, traceIds: new Set() };
        bySkill.set(e.skill, u);
      }
      if (e.level === 3) u.resourceReads++;
      else u.loads++;
      u.tokens += e.estTokens;
      u.traceIds.add(t.traceId);
      if (e.ts > u.lastUsed) u.lastUsed = e.ts;
    }
  }
  const skills = [...bySkill.values()]
    .map(({ traceIds, ...u }) => ({ ...u, traces: traceIds.size }))
    .sort((a, b) => b.loads + b.resourceReads - (a.loads + a.resourceReads) || a.skill.localeCompare(b.skill));
  return { days, since: since.toISOString(), traces: recent.length, skills };
}
