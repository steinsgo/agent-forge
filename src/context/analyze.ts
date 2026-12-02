import type { PromptLike } from "../tokens/estimate.js";
import { estimateBlockTokens, estimatePrompt } from "../tokens/estimate.js";
import { dedupeToolResults, indexToolUses } from "./strategies.js";

export interface ContextAnalysisOptions {
  /** Context limit used for "close to the limit" suggestions. */
  maxContextTokens?: number;
  /** Tool results above this many tokens are reported as oversized. Default 4000. */
  largeToolResultTokens?: number;
}

export interface ToolResultSize {
  toolUseId: string;
  tool: string;
  tokens: number;
}

export interface ContextAnalysis {
  /** Estimated prompt tokens. */
  total: number;
  /** Tokens per segment, as produced by `estimatePrompt`. */
  segments: Record<string, number>;
  /** Percentage of `total` per segment (one decimal). */
  shares: Record<string, number>;
  /** The five largest tool results. */
  largestToolResults: ToolResultSize[];
  /** Actionable, deterministic hints for saving tokens. */
  suggestions: string[];
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

/** Break a prompt down by segment and suggest which context strategies would pay off. */
export function analyzeContext(prompt: PromptLike, opts: ContextAnalysisOptions = {}): ContextAnalysis {
  const { total, segments } = estimatePrompt(prompt);
  const shares: Record<string, number> = {};
  for (const [k, v] of Object.entries(segments)) shares[k] = total > 0 ? Math.round((v / total) * 1000) / 10 : 0;

  const uses = indexToolUses(prompt.messages);
  const results: ToolResultSize[] = [];
  for (const m of prompt.messages) {
    for (const b of m.content) {
      if (b.type !== "tool_result") continue;
      results.push({ toolUseId: b.toolUseId, tool: uses.get(b.toolUseId)?.name ?? "unknown", tokens: estimateBlockTokens(b) });
    }
  }
  const bySize = [...results].sort((a, b) => b.tokens - a.tokens);

  const suggestions: string[] = [];
  const pct = (key: string) => shares[key] ?? 0;
  const max = opts.maxContextTokens;
  if (max !== undefined && max > 0) {
    if (total > max) {
      suggestions.push(`context (~${fmt(total)} tokens) exceeds the ${fmt(max)}-token limit — enable a ContextManager with a summarizer (summarizeOldTurns)`);
    } else if (total >= max * 0.8) {
      suggestions.push(`context is at ${Math.round((total / max) * 100)}% of the ${fmt(max)}-token limit — enable compaction (ContextManager) before it overflows`);
    }
  }
  if (pct("history:tool_result") >= 40 && results.length > 3) {
    suggestions.push(`tool results are ${Math.round(pct("history:tool_result"))}% of context — enable clearOldToolResults (ContextManager keepLastToolResults)`);
  }
  const largeLimit = opts.largeToolResultTokens ?? 4000;
  const large = bySize.filter((r) => r.tokens > largeLimit);
  const largest = large[0];
  if (largest) {
    suggestions.push(
      `${large.length} tool result(s) exceed ${fmt(largeLimit)} tokens (largest: ${largest.tool} ~${fmt(largest.tokens)}) — enable truncateToolResults`,
    );
  }
  const dupes = dedupeToolResults(prompt.messages);
  if (dupes.changed > 0) {
    suggestions.push(`${dupes.changed} tool result(s) repeat a later identical call (~${fmt(dupes.saved)} tokens) — enable dedupeToolResults`);
  }
  let skillTokens = 0;
  let systemTokens = 0;
  for (const [k, v] of Object.entries(segments)) {
    if (!k.startsWith("system:")) continue;
    systemTokens += v;
    if (/skill/i.test(k) && !/index/i.test(k)) skillTokens += v;
  }
  if (skillTokens > 2000) {
    suggestions.push(`system prompt has ~${fmt(skillTokens)} tokens of skill bodies — use progressive skills (index in the prompt, bodies on demand)`);
  }
  if (pct("history:thinking") >= 25) {
    suggestions.push(`thinking blocks are ${Math.round(pct("history:thinking"))}% of context — clearOldToolResults drops thinking from cleared turns`);
  }
  const toolDefs = segments["tools"] ?? 0;
  if (toolDefs > 2000 && pct("tools") >= 25) {
    suggestions.push(`tool definitions are ~${fmt(toolDefs)} tokens (${Math.round(pct("tools"))}%) — expose fewer tools or load them on demand`);
  }
  const hasMarker = (prompt.system ?? []).some((s) => s.cacheControl !== undefined);
  if (systemTokens >= 1024 && !hasMarker) {
    suggestions.push(`system prompt (~${fmt(systemTokens)} tokens) has no cache breakpoint — use planPromptCache to cache the stable prefix`);
  }
  return { total, segments, shares, largestToolResults: bySize.slice(0, 5), suggestions };
}
