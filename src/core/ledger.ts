import type { Budget, Usage } from './types.ts';
import { totalInputTokens } from './types.ts';
import type { LedgerEntry } from './store.ts';

/** USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  /** Defaults to 10% of `input` when omitted. */
  cacheRead?: number;
  /** Defaults to 125% of `input` when omitted. */
  cacheWrite?: number;
}

/**
 * Built-in prices for Claude models (Anthropic first-party API list prices as of
 * 2026-11). Other vendors' prices are deliberately not hard-coded: add them under
 * `prices` in `forge.config.yaml`. Unknown models are reported as unpriced, never
 * silently treated as free.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/** Short names accepted in configs and CLI flags. */
export const MODEL_ALIASES: Record<string, string> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
};

export function resolveModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  return MODEL_ALIASES[model] ?? model;
}

export class PriceTable {
  private readonly prices: Record<string, ModelPrice>;

  constructor(overrides: Record<string, ModelPrice> = {}) {
    this.prices = { ...DEFAULT_PRICES, ...overrides };
  }

  lookup(model: string | undefined): ModelPrice | undefined {
    const id = resolveModel(model);
    if (!id) return undefined;
    if (this.prices[id]) return this.prices[id];
    // Tolerate provider prefixes / suffixes such as "anthropic.claude-opus-5-5" or "claude-opus-5-5[1m]".
    const key = Object.keys(this.prices)
      .sort((a, b) => b.length - a.length)
      .find((k) => id.includes(k));
    return key ? this.prices[key] : undefined;
  }

  /** Cost in USD, or undefined when the model has no known price. */
  cost(model: string | undefined, usage: Usage): number | undefined {
    const p = this.lookup(model);
    if (!p) return undefined;
    const read = p.cacheRead ?? p.input * 0.1;
    const write = p.cacheWrite ?? p.input * 1.25;
    return (
      (usage.inputTokens * p.input +
        usage.outputTokens * p.output +
        usage.cacheReadTokens * read +
        usage.cacheWriteTokens * write) /
      1_000_000
    );
  }
}

export type BudgetState = 'ok' | 'warn' | 'exceeded';

/** Tracks spend against a budget; the orchestrator consults it between tasks. */
export class BudgetGuard {
  readonly budget: Budget;
  private tokens = 0;
  private cost = 0;
  private warned = false;

  constructor(budget: Budget = {}) {
    this.budget = budget;
  }

  add(usage: Usage): void {
    this.tokens += totalInputTokens(usage) + usage.outputTokens;
    this.cost += usage.costUsd;
  }

  get spentTokens(): number {
    return this.tokens;
  }

  get spentUsd(): number {
    return this.cost;
  }

  /** Fraction of the tightest limit consumed (0 when unlimited). */
  fraction(): number {
    const parts: number[] = [];
    if (this.budget.maxTokens) parts.push(this.tokens / this.budget.maxTokens);
    if (this.budget.maxCostUsd) parts.push(this.cost / this.budget.maxCostUsd);
    return parts.length ? Math.max(...parts) : 0;
  }

  state(): BudgetState {
    const f = this.fraction();
    if (f >= 1) return 'exceeded';
    if (f >= 0.8) return 'warn';
    return 'ok';
  }

  /** True the first time the budget crosses the warning threshold. */
  shouldWarn(): boolean {
    if (this.warned || this.state() === 'ok') return false;
    this.warned = true;
    return true;
  }

  describe(): string {
    const bits: string[] = [];
    if (this.budget.maxTokens) bits.push(`${this.tokens.toLocaleString('en-US')}/${this.budget.maxTokens.toLocaleString('en-US')} tokens`);
    if (this.budget.maxCostUsd) bits.push(`$${this.cost.toFixed(4)}/$${this.budget.maxCostUsd.toFixed(2)}`);
    return bits.join(', ') || 'no budget set';
  }
}

export interface LedgerRollup {
  key: string;
  tasks: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** Portion of costUsd that was estimated from the price table. */
  estimatedCostUsd: number;
  tokensSaved: number;
  /** cacheRead / all input tokens. */
  cacheHitRate: number;
}

export type LedgerDimension = 'day' | 'model' | 'agent' | 'runtime' | 'run';

/** Aggregate ledger entries along one dimension, biggest spender first. */
export function rollup(entries: LedgerEntry[], by: LedgerDimension): LedgerRollup[] {
  const groups = new Map<string, LedgerRollup>();
  for (const e of entries) {
    const key =
      by === 'day'
        ? e.ts.slice(0, 10)
        : by === 'model'
          ? (e.model ?? '(unknown)')
          : by === 'agent'
            ? e.agent
            : by === 'runtime'
              ? e.runtime
              : e.runId;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        tasks: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        estimatedCostUsd: 0,
        tokensSaved: 0,
        cacheHitRate: 0,
      };
      groups.set(key, g);
    }
    g.tasks += 1;
    if (!e.ok) g.failed += 1;
    g.inputTokens += e.usage.inputTokens;
    g.outputTokens += e.usage.outputTokens;
    g.cacheReadTokens += e.usage.cacheReadTokens;
    g.cacheWriteTokens += e.usage.cacheWriteTokens;
    g.costUsd += e.usage.costUsd;
    if (!e.costReported) g.estimatedCostUsd += e.usage.costUsd;
    g.tokensSaved += e.tokensSaved;
  }
  const out = [...groups.values()];
  for (const g of out) {
    const allIn = g.inputTokens + g.cacheReadTokens + g.cacheWriteTokens;
    g.cacheHitRate = allIn ? g.cacheReadTokens / allIn : 0;
  }
  if (by === 'day') out.sort((a, b) => b.key.localeCompare(a.key));
  else out.sort((a, b) => b.costUsd - a.costUsd || b.outputTokens - a.outputTokens);
  return out;
}
