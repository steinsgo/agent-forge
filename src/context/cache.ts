import type { CacheControl, Message, SystemBlock, ToolSpec } from "../core/types.js";
import { estimateTokens, estimateToolsTokens } from "../tokens/estimate.js";

/** Anthropic allows at most this many cache breakpoints per request. */
export const MAX_CACHE_BREAKPOINTS = 4;

export interface PromptCacheInput {
  system: readonly SystemBlock[];
  /** Counted for existing `cacheControl` markers. */
  messages?: readonly Message[];
  /** Tool definitions render before the system prompt, so they are part of the cached prefix. */
  tools?: readonly ToolSpec[];
}

export interface PromptCacheOptions {
  /** TTL of the system-prefix breakpoint (omitted = provider default, 5 minutes). */
  ttl?: "5m" | "1h";
  /** Only mark the stable prefix when it is at least this many estimated tokens. Default 512. */
  minTokens?: number;
  /** System block labels that change between calls; moved after the stable blocks, never cached. Default ["memory"]. */
  volatileLabels?: readonly string[];
  /** Ask the provider to cache the growing conversation tail. Default true. */
  cacheTail?: boolean;
}

export interface PromptCachePlan {
  /** Stable blocks (original order) followed by volatile blocks; new objects. */
  system: SystemBlock[];
  /** Value for `ModelRequest.cacheTail`. */
  cacheTail: boolean;
  /** Breakpoints the request will use: existing markers + the ones added here (tail included). */
  breakpoints: number;
  /** Estimated tokens of tools + stable system blocks. */
  stablePrefixTokens: number;
}

/**
 * Plan prompt-cache breakpoints for a request. Volatile system blocks (e.g.
 * recalled memory) move behind the stable ones so a change to them does not
 * invalidate the cached prefix; one `cacheControl` goes on the last stable
 * block when that prefix is large enough to be cacheable, and `cacheTail`
 * caches the growing conversation. Existing markers are kept and counted, and
 * the total never exceeds `MAX_CACHE_BREAKPOINTS` (the system marker wins a
 * last free slot over the tail). Pure and deterministic.
 */
export function planPromptCache(req: PromptCacheInput, opts: PromptCacheOptions = {}): PromptCachePlan {
  const minTokens = opts.minTokens ?? 512;
  const volatile = new Set(opts.volatileLabels ?? ["memory"]);
  const stable: SystemBlock[] = [];
  const moved: SystemBlock[] = [];
  for (const b of req.system) (b.label !== undefined && volatile.has(b.label) ? moved : stable).push({ ...b });

  let used = req.system.filter((b) => b.cacheControl !== undefined).length;
  for (const m of req.messages ?? []) {
    for (const b of m.content) if ((b.type === "text" || b.type === "tool_result") && b.cacheControl) used++;
  }

  const stablePrefixTokens = estimateToolsTokens(req.tools) + stable.reduce((n, b) => n + estimateTokens(b.text), 0);
  const lastIndex = stable.length - 1;
  const last = stable[lastIndex];
  if (last && !last.cacheControl && stablePrefixTokens >= minTokens && used < MAX_CACHE_BREAKPOINTS) {
    const cacheControl: CacheControl = opts.ttl ? { type: "ephemeral", ttl: opts.ttl } : { type: "ephemeral" };
    stable[lastIndex] = { ...last, cacheControl };
    used++;
  }
  const cacheTail = (opts.cacheTail ?? true) && used < MAX_CACHE_BREAKPOINTS;
  if (cacheTail) used++;
  return { system: [...stable, ...moved], cacheTail, breakpoints: used, stablePrefixTokens };
}
