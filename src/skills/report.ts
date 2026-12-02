import { SkillRegistry } from "./registry.js";
import { compareSkillNames, type Skill } from "./types.js";

export interface SkillTokenRow {
  name: string;
  source: string;
  enabled: boolean;
  /** Estimated tokens of the L1 index line. */
  l1: number;
  /** Estimated tokens of the SKILL.md body. */
  l2: number;
  /** Estimated tokens of all text resources. */
  l3: number;
}

export interface SkillTokenTotals {
  skills: number;
  enabled: number;
  l1: number;
  l2: number;
  l3: number;
  /** Always-on cost of progressive disclosure: sum of L1 over enabled skills (excludes the fixed preamble and tool definitions). */
  progressiveBaseline: number;
  /** Always-on cost of eager loading: sum of L2 over enabled skills. */
  eagerBaseline: number;
  /** 100 × (1 − progressive / eager), one decimal; 0 when there is nothing to save. */
  savingsPct: number;
}

export interface SkillTokenReport {
  rows: SkillTokenRow[];
  totals: SkillTokenTotals;
}

/**
 * Per-level token estimates for a set of skills. Pass a registry to include
 * disabled skills (marked `enabled: false`, excluded from the totals).
 */
export function skillTokenReport(
  skills: SkillRegistry | readonly Skill[],
  opts: { isEnabled?: (name: string) => boolean } = {},
): SkillTokenReport {
  const list = skills instanceof SkillRegistry ? skills.list({ includeDisabled: true }) : [...skills];
  const isEnabled =
    opts.isEnabled ?? (skills instanceof SkillRegistry ? (name: string) => skills.isEnabled(name) : () => true);
  const rows = list
    .sort((a, b) => compareSkillNames(a.name, b.name))
    .map((s) => ({ name: s.name, source: s.source, enabled: isEnabled(s.name), ...s.tokens }));
  const totals: SkillTokenTotals = {
    skills: rows.length,
    enabled: 0,
    l1: 0,
    l2: 0,
    l3: 0,
    progressiveBaseline: 0,
    eagerBaseline: 0,
    savingsPct: 0,
  };
  for (const row of rows) {
    if (!row.enabled) continue;
    totals.enabled++;
    totals.l1 += row.l1;
    totals.l2 += row.l2;
    totals.l3 += row.l3;
  }
  totals.progressiveBaseline = totals.l1;
  totals.eagerBaseline = totals.l2;
  if (totals.eagerBaseline > 0) {
    totals.savingsPct = Math.round((1 - totals.progressiveBaseline / totals.eagerBaseline) * 1000) / 10;
  }
  return { rows, totals };
}
