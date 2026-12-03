import type { EventOf, ForgeEvent } from "../core/events.js";
import { totalInputTokens } from "../core/types.js";

export interface ContextTurnRow {
  runId: string;
  agent: string;
  turn: number;
  estInputTokens: number;
  segments: Record<string, number>;
  /** Exact/provider-reported prompt tokens for the matching response, if any. */
  promptTokens?: number;
  cacheReadTokens?: number;
}

export interface ContextTraceReport {
  traceId: string;
  calls: number;
  rows: ContextTurnRow[];
  peakEstTokens: number;
  /** Average share of each segment group across calls (0..1). */
  shares: Record<string, number>;
  cacheHitRate: number;
  compactions: { strategy: string; count: number; tokensRemoved: number }[];
  skillLoads: number;
  suggestions: string[];
}

/** Collapse detailed segment keys into groups users recognise. */
export function segmentGroup(key: string): string {
  if (key === "tools") return "tool definitions";
  if (key === "system:skills-eager") return "skills (inlined)";
  // preloadSkills: chosen bodies, on purpose — not the index.
  if (key === "system:skills-preload") return "skills (preloaded)";
  if (key.startsWith("system:skills")) return "skills index";
  if (key === "system:memory") return "memory";
  if (key.startsWith("system:")) return "system prompt";
  if (key === "history:tool_result") return "tool results";
  if (key === "history:tool_use") return "tool calls";
  if (key === "history:thinking") return "thinking";
  return "conversation";
}

/** Analyze where a trace's prompt tokens went and suggest concrete savings. */
export function contextTraceReport(traceId: string, events: readonly ForgeEvent[]): ContextTraceReport {
  const rows: ContextTurnRow[] = [];
  const responses = new Map<string, EventOf<"model.response">>();
  for (const e of events) if (e.type === "model.response") responses.set(`${e.runId}:${e.turn}`, e);
  for (const e of events) {
    if (e.type !== "model.request") continue;
    const res = responses.get(`${e.runId}:${e.turn}`);
    const row: ContextTurnRow = { runId: e.runId ?? "", agent: e.agent ?? "", turn: e.turn, estInputTokens: e.estInputTokens, segments: e.segments };
    if (res) {
      row.promptTokens = totalInputTokens(res.usage);
      row.cacheReadTokens = res.usage.cacheReadTokens;
    }
    rows.push(row);
  }

  const groupTotals: Record<string, number> = {};
  let allTokens = 0;
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.segments)) {
      const g = segmentGroup(k);
      groupTotals[g] = (groupTotals[g] ?? 0) + v;
      allTokens += v;
    }
  }
  const shares: Record<string, number> = {};
  for (const [g, v] of Object.entries(groupTotals)) shares[g] = allTokens ? v / allTokens : 0;

  let prompt = 0;
  let cacheRead = 0;
  for (const r of rows) {
    prompt += r.promptTokens ?? 0;
    cacheRead += r.cacheReadTokens ?? 0;
  }
  const cacheHitRate = prompt ? cacheRead / prompt : 0;

  const compMap = new Map<string, { count: number; tokensRemoved: number }>();
  let skillLoads = 0;
  for (const e of events) {
    if (e.type === "context.compact") {
      const c = compMap.get(e.strategy) ?? { count: 0, tokensRemoved: 0 };
      c.count++;
      c.tokensRemoved += Math.max(0, e.beforeTokens - e.afterTokens);
      compMap.set(e.strategy, c);
    } else if (e.type === "skill.load") skillLoads++;
  }
  const compactions = [...compMap.entries()].map(([strategy, v]) => ({ strategy, ...v }));
  const peakEstTokens = rows.reduce((m, r) => Math.max(m, r.estInputTokens), 0);

  const suggestions: string[] = [];
  const share = (g: string) => shares[g] ?? 0;
  if (share("tool results") > 0.5 && !compMap.has("clear") && peakEstTokens > 20_000) {
    suggestions.push(`Tool results are ${(share("tool results") * 100).toFixed(0)}% of prompt tokens: run with --context balanced (or aggressive for long sessions) to clear old results.`);
  }
  if (share("skills (inlined)") > 0.15) {
    suggestions.push("Skill bodies are inlined in every call: use progressive skills (the default skillsPlugin mode) so only an index line per skill is sent.");
  }
  if (share("tool definitions") > 0.3 && rows.length > 3) {
    suggestions.push(`Tool definitions are ${(share("tool definitions") * 100).toFixed(0)}% of the prompt: give agents only the tools they need (agent definition "tools:" list).`);
  }
  if (rows.length >= 4 && prompt > 0 && cacheHitRate < 0.5) {
    suggestions.push(`Cache hit rate is only ${(cacheHitRate * 100).toFixed(0)}%: keep the system prompt and tool list identical between calls and avoid timestamps or ids in instructions.`);
  }
  if (peakEstTokens > 120_000) {
    suggestions.push(`Peak prompt reached ~${Math.round(peakEstTokens / 1000)}k tokens: delegate exploration to a worker agent (delegates: [...]) so raw file contents stay out of the lead's context.`);
  }
  if (suggestions.length === 0) suggestions.push("No obvious waste found for this trace.");

  return { traceId, calls: rows.length, rows, peakEstTokens, shares, cacheHitRate, compactions, skillLoads, suggestions };
}
