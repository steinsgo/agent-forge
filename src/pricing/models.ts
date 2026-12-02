import type { Usage } from "../core/types.js";

/**
 * Per-model list prices in USD per million tokens (Anthropic first-party API).
 * Source: Claude API reference, prices cached 2026-11-03. Cache writes are
 * 1.25x base input for the 5-minute TTL and 2x for the 1-hour TTL; cache reads
 * are model-specific (0.025x–0.1x). Update here only — nothing else in the
 * codebase hard-codes prices.
 */
export interface ModelPricing {
  id: string;
  label: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWrite5mPerMTok: number;
  cacheWrite1hPerMTok: number;
  contextWindow: number;
  maxOutputTokens: number;
  /** Price tier applied when a request's total input exceeds the threshold. */
  longContext?: {
    thresholdTokens: number;
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok: number;
  };
}

function model(
  id: string,
  label: string,
  input: number,
  output: number,
  cacheRead: number,
  contextWindow = 1_000_000,
  maxOutputTokens = 128_000,
): ModelPricing {
  return {
    id,
    label,
    inputPerMTok: input,
    outputPerMTok: output,
    cacheReadPerMTok: cacheRead,
    cacheWrite5mPerMTok: round6(input * 1.25),
    cacheWrite1hPerMTok: round6(input * 2),
    contextWindow,
    maxOutputTokens,
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

const BUILTIN: ModelPricing[] = [
  model("claude-fable-5-2", "Claude Fable 5.2", 8, 40, 0.2),
  model("claude-mythos-5-2", "Claude Mythos 5.2", 8, 40, 0.2),
  model("claude-fable-5-1", "Claude Fable 5.1", 10, 50, 0.25),
  model("claude-mythos-5-1", "Claude Mythos 5.1", 10, 50, 0.25),
  model("claude-fable-5", "Claude Fable 5", 10, 50, 1.0),
  model("claude-opus-5-5", "Claude Opus 5.5", 4, 20, 0.2),
  model("claude-opus-5", "Claude Opus 5", 5, 25, 0.5),
  model("claude-opus-4-8", "Claude Opus 4.8", 5, 25, 0.5),
  model("claude-opus-4-7", "Claude Opus 4.7", 5, 25, 0.5),
  model("claude-opus-4-6", "Claude Opus 4.6", 5, 25, 0.5),
  model("claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10, 0.1),
  model("claude-sonnet-5", "Claude Sonnet 5", 2, 10, 0.2),
  model("claude-sonnet-4-6", "Claude Sonnet 4.6", 3, 15, 0.3),
  {
    ...model("claude-haiku-5-5", "Claude Haiku 5.5", 0.1, 0.5, 0.01),
    longContext: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05 },
  },
  model("claude-haiku-4-5", "Claude Haiku 4.5", 1, 5, 0.1, 200_000, 64_000),
];

export const DEFAULT_MODEL = "claude-opus-5-5";

const registry = new Map<string, ModelPricing>(BUILTIN.map((p) => [p.id, p]));

/** Register or override pricing (custom / fine-tuned / proxy model ids). */
export function registerPricing(p: ModelPricing): void {
  registry.set(p.id, p);
}

export function listPricing(): ModelPricing[] {
  return [...registry.values()];
}

/**
 * Resolve pricing for a model id. Accepts platform prefixes and suffixes such
 * as `anthropic.claude-opus-5-5`, `us.anthropic.claude-opus-5-5` or
 * `claude-opus-5-5@20260101` / `claude-opus-5-5-fast` by longest-id match.
 */
export function getPricing(modelId: string): ModelPricing | undefined {
  const exact = registry.get(modelId);
  if (exact) return exact;
  let best: ModelPricing | undefined;
  for (const p of registry.values()) {
    if (modelId.includes(p.id) && (!best || p.id.length > best.id.length)) best = p;
  }
  return best;
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  /** False when the model has no known price (cost reported as 0). */
  priced: boolean;
}

export interface CostOptions {
  cacheTtl?: "5m" | "1h";
}

export function costBreakdown(modelId: string, usage: Usage, opts: CostOptions = {}): CostBreakdown {
  const p = getPricing(modelId);
  if (!p) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, priced: false };
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const long = p.longContext && promptTokens > p.longContext.thresholdTokens ? p.longContext : undefined;
  const inRate = long?.inputPerMTok ?? p.inputPerMTok;
  const outRate = long?.outputPerMTok ?? p.outputPerMTok;
  const readRate = long?.cacheReadPerMTok ?? p.cacheReadPerMTok;
  // 1h writes cost 2x input, 5m writes 1.25x. Use the provider's split when present.
  const writes1h = opts.cacheTtl === "1h" ? usage.cacheWriteTokens : Math.min(usage.cacheWriteTokens, usage.cacheWrite1hTokens ?? 0);
  const writes5m = usage.cacheWriteTokens - writes1h;
  const input = (usage.inputTokens * inRate) / 1e6;
  const output = (usage.outputTokens * outRate) / 1e6;
  const cacheRead = (usage.cacheReadTokens * readRate) / 1e6;
  const cacheWrite = (writes5m * inRate * 1.25 + writes1h * inRate * 2) / 1e6;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite, priced: true };
}

/** USD cost of one call's usage at list price. Unknown models cost 0. */
export function costOf(modelId: string, usage: Usage, opts: CostOptions = {}): number {
  return costBreakdown(modelId, usage, opts).total;
}

/** Format USD with adaptive precision ($0.0012, $1.23). */
export function formatUsd(n: number): string {
  if (n === 0) return "$0";
  if (Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  if (Math.abs(n) < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}
