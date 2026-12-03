import { ValidationError, errorMessage } from "../core/errors.js";
import type { ContextPolicy, ContextPrepareInfo } from "../core/plugin.js";
import type { Message } from "../core/types.js";
import { estimateMessagesTokens, estimatePrompt } from "../tokens/estimate.js";
import type { CompactionResult, TranscriptSummarizer } from "./strategies.js";
import {
  clearOldToolResults,
  dedupeToolResults,
  extractiveSummary,
  summarizeOldTurns,
  truncateToolResults,
} from "./strategies.js";

export type CompactionStrategy = "truncate" | "dedupe" | "clear" | "summarize";

export interface CompactionStats {
  /** Times the strategy changed the history. */
  runs: number;
  /** Estimated tokens removed by the strategy in total. */
  tokensSaved: number;
}

export type ContextManagerStats = Record<CompactionStrategy, CompactionStats>;

export interface ContextManagerOptions {
  /** Compaction trigger: estimated prompt tokens (system + tools + history). Default 100 000. */
  maxContextTokens?: number;
  /** Goal after compaction; summarization only runs while above it. Default 0.6 × maxContextTokens. */
  targetTokens?: number;
  /** Head/tail-truncate tool results above this many tokens; 0 disables. Default 4000. */
  truncateToolResultTokens?: number;
  /** Replace earlier identical tool results with a pointer. Default true. */
  dedupe?: boolean;
  /** Tool results kept verbatim when old ones are cleared. Default 3. */
  keepLastToolResults?: number;
  /** Tool results smaller than this are never cleared. Default 100. */
  clearMinTokens?: number;
  /** Skip a clearing pass that would save fewer tokens than this (cache-friendly batches). Default 0. */
  clearAtLeastTokens?: number;
  /** Tools whose results are never cleared (e.g. memory or skill loaders). */
  excludeTools?: readonly string[];
  /** Summarizer for old turns (e.g. `llmSummarizer(...)`); without one, summarization is skipped. */
  summarizer?: TranscriptSummarizer;
  /** Most recent assistant turns kept verbatim when summarizing. Default 4. */
  keepLastTurns?: number;
}

export type ResolvedContextManagerOptions = Required<Omit<ContextManagerOptions, "summarizer">> &
  Pick<ContextManagerOptions, "summarizer">;

/**
 * Default `ContextPolicy`. Before every model call it applies the cheap,
 * idempotent strategies (truncate oversized tool results, dedupe repeated
 * ones); only when the estimated prompt crosses `maxContextTokens` does it
 * clear old tool results, and if that is not enough to get under
 * `targetTokens`, summarize old turns. Rewrites happen in batches at a
 * threshold, so the prompt prefix stays cache-stable between compactions.
 * Each strategy that changed something emits one `context.compact` event.
 */
export class ContextManager implements ContextPolicy {
  readonly options: Readonly<ResolvedContextManagerOptions>;
  private readonly counters: ContextManagerStats = emptyStats();

  constructor(opts: ContextManagerOptions = {}) {
    const max = opts.maxContextTokens ?? 100_000;
    if (!Number.isFinite(max) || max <= 0) throw new ValidationError("maxContextTokens must be a positive number");
    this.options = {
      maxContextTokens: max,
      targetTokens: Math.min(max, Math.max(0, opts.targetTokens ?? Math.floor(max * 0.6))),
      truncateToolResultTokens: Math.max(0, opts.truncateToolResultTokens ?? 4000),
      dedupe: opts.dedupe ?? true,
      keepLastToolResults: Math.max(0, opts.keepLastToolResults ?? 3),
      clearMinTokens: Math.max(0, opts.clearMinTokens ?? 100),
      clearAtLeastTokens: Math.max(0, opts.clearAtLeastTokens ?? 0),
      excludeTools: [...(opts.excludeTools ?? [])],
      keepLastTurns: Math.max(1, opts.keepLastTurns ?? 4),
      ...(opts.summarizer ? { summarizer: opts.summarizer } : {}),
    };
  }

  /** Snapshot of per-strategy counters. */
  get stats(): ContextManagerStats {
    const s = this.counters;
    return { truncate: { ...s.truncate }, dedupe: { ...s.dedupe }, clear: { ...s.clear }, summarize: { ...s.summarize } };
  }

  resetStats(): void {
    for (const k of Object.keys(this.counters) as CompactionStrategy[]) this.counters[k] = { runs: 0, tokensSaved: 0 };
  }

  async prepare(messages: Message[], info: ContextPrepareInfo): Promise<Message[]> {
    const o = this.options;
    const events = info.run.events;
    let current: Message[] = messages;
    let total = estimatePrompt({ system: info.system, tools: info.tools, messages: [] }).total + estimateMessagesTokens(messages);

    const apply = (strategy: CompactionStrategy, r: CompactionResult, detail: string) => {
      if (r.changed === 0) return;
      const beforeTokens = total;
      total -= r.saved;
      current = r.messages;
      this.counters[strategy].runs++;
      this.counters[strategy].tokensSaved += r.saved;
      events.emit({ type: "context.compact", strategy, beforeTokens, afterTokens: total, detail });
    };

    if (o.truncateToolResultTokens > 0) {
      const r = truncateToolResults(current, { maxTokens: o.truncateToolResultTokens });
      apply("truncate", r, `truncated ${r.changed} tool result(s) to ~${o.truncateToolResultTokens} tokens`);
    }
    if (o.dedupe) {
      const r = dedupeToolResults(current);
      apply("dedupe", r, `replaced ${r.changed} duplicate tool result(s)`);
    }
    if (total > o.maxContextTokens) {
      const r = clearOldToolResults(current, {
        keepLast: o.keepLastToolResults,
        minTokens: o.clearMinTokens,
        clearAtLeast: o.clearAtLeastTokens,
        excludeTools: o.excludeTools,
      });
      apply("clear", r, `cleared ${r.changed} block(s), kept the last ${o.keepLastToolResults} tool result(s)`);
      if (total > o.targetTokens && o.summarizer) {
        try {
          const r2 = await summarizeOldTurns(current, {
            summarize: o.summarizer,
            keepLastTurns: o.keepLastTurns,
            context: {
              events,
              ...(info.run.signal ? { signal: info.run.signal } : {}),
              ...(info.run.budget
                ? { checkBudget: (est: number, model: string) => info.run.budget?.check({ traceId: info.run.traceId, runId: info.run.runId, agent: info.run.agent }, est, model) }
                : {}),
            },
          });
          apply("summarize", r2, `summarized ${r2.changed} block(s), kept the last ${o.keepLastTurns} turn(s)`);
        } catch (err) {
          events.emit({ type: "log", level: "warn", message: `context summarization failed: ${errorMessage(err)}` });
        }
      }
    }
    if (current === messages) return [...messages];
    return stripThinkingAfterEdit(messages, current);
  }
}

/**
 * Keep a rewritten history valid under the Claude API's history-editing check
 * ("preserved thinking"): a thinking block is bound to the exact conversation
 * prefix that produced it, so once an earlier message changes, every later
 * thinking block would be rejected (HTTP 400 on enforced accounts). Removing a
 * trailing run of thinking blocks is allowed, so strip thinking from every
 * message after the first one that differs. Edits confined to the newest,
 * not-yet-sent message (e.g. truncating a fresh tool result) strip nothing.
 */
export function stripThinkingAfterEdit(before: readonly Message[], after: Message[]): Message[] {
  let first = -1;
  const n = Math.min(before.length, after.length);
  for (let i = 0; i < n; i++) {
    if (before[i] !== after[i] && JSON.stringify(before[i]) !== JSON.stringify(after[i])) {
      first = i;
      break;
    }
  }
  if (first === -1) {
    if (before.length === after.length) return after;
    first = n; // pure truncation/extension: nothing after the common prefix is affected
  }
  let changed = false;
  const out = after.map((m, i) => {
    if (i <= first || m.role !== "assistant" || !m.content.some((b) => b.type === "thinking")) return m;
    changed = true;
    const content = m.content.filter((b) => b.type !== "thinking");
    return { ...m, content: content.length > 0 ? content : [{ type: "text" as const, text: "(reasoning omitted)" }] };
  });
  return changed ? out : after;
}

function emptyStats(): ContextManagerStats {
  const zero = (): CompactionStats => ({ runs: 0, tokensSaved: 0 });
  return { truncate: zero(), dedupe: zero(), clear: zero(), summarize: zero() };
}

export type ContextPresetName = "off" | "light" | "balanced" | "aggressive" | "server";

/** Option sets behind `presetContextPolicy` (merged under caller options). */
export const CONTEXT_PRESETS: Readonly<Record<Exclude<ContextPresetName, "off">, Readonly<ContextManagerOptions>>> = {
  /** Only trims what is clearly wasteful; never summarizes unless given a summarizer. */
  light: { maxContextTokens: 150_000, truncateToolResultTokens: 8_000, dedupe: true, keepLastToolResults: 6 },
  /** The defaults: truncate at 4k, clear at 100k down to 60k, summarize with a summarizer if given. */
  balanced: { maxContextTokens: 100_000, truncateToolResultTokens: 4_000, dedupe: true, keepLastToolResults: 3, keepLastTurns: 4 },
  /**
   * For providers that clear old tool results server-side (Anthropic context
   * editing): only tail-safe edits here (truncate new oversized results, mark
   * later duplicates); never rewrites earlier history.
   */
  server: { maxContextTokens: Number.MAX_SAFE_INTEGER, truncateToolResultTokens: 8_000, dedupe: true },
  /** Small working set; falls back to the free extractive summarizer. */
  aggressive: {
    maxContextTokens: 40_000,
    truncateToolResultTokens: 2_000,
    dedupe: true,
    keepLastToolResults: 2,
    clearMinTokens: 50,
    keepLastTurns: 2,
    summarizer: extractiveSummary,
  },
};

const noopPolicy: ContextPolicy = { prepare: async (messages) => [...messages] };

/** Named context policies; `opts` override the preset. "off" is a no-op. */
export function presetContextPolicy(name: "off", opts?: ContextManagerOptions): ContextPolicy;
export function presetContextPolicy(name: Exclude<ContextPresetName, "off">, opts?: ContextManagerOptions): ContextManager;
export function presetContextPolicy(name: ContextPresetName, opts?: ContextManagerOptions): ContextPolicy;
export function presetContextPolicy(name: ContextPresetName, opts: ContextManagerOptions = {}): ContextPolicy {
  if (name === "off") return noopPolicy;
  const preset = CONTEXT_PRESETS[name];
  if (!preset) throw new ValidationError(`unknown context preset "${String(name)}" (expected off, light, balanced, aggressive or server)`);
  return new ContextManager({ ...preset, ...opts });
}
