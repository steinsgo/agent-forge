import { createHash } from "node:crypto";
import type { ModelRequest, Usage } from "../core/types.js";
import { estimateBlockTokens, estimateToolsTokens, estimateTokens, TOKEN_OVERHEAD } from "../tokens/estimate.js";

/**
 * Offline simulation of Anthropic prompt caching, used by ScriptedProvider so
 * benchmarks and demos can show the effect of cache breakpoints without an
 * API key. Model: the prompt is rendered in order tools → system → messages;
 * every `cacheControl` marker (and the conversation tail when `cacheTail` is
 * set) is a breakpoint. A request reads the longest previously-written prefix
 * ending at one of its breakpoints and writes every longer breakpoint prefix.
 * Prefixes shorter than `minCacheableTokens` are never cached. Entries expire
 * after `ttlMs` of inactivity (reads refresh them).
 *
 * This is an approximation for relative comparisons — real billing comes from
 * the API's `usage` fields.
 */
const LOOKBACK = 20;

export class PromptCacheSimulator {
  private readonly entries = new Map<string, number>();

  constructor(
    readonly minCacheableTokens = 512,
    readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  usageFor(req: ModelRequest, outputTokens: number): Usage {
    const units = renderUnits(req);
    const total = units.reduce((n, u) => n + u.tokens, 0);
    const hash = createHash("sha256");
    const prefixes: { key: string; tokens: number }[] = [];
    const breakpointIdx: number[] = [];
    let cum = 0;
    units.forEach((u, i) => {
      hash.update(u.key);
      cum += u.tokens;
      prefixes.push({ key: hash.copy().digest("hex"), tokens: cum });
      const isTail = req.cacheTail === true && i === units.length - 1;
      if (u.breakpoint || isTail) breakpointIdx.push(i);
    });

    const t = this.now();
    const ttl = req.cacheTtl === "1h" ? 60 * 60_000 : this.ttlMs;
    for (const [k, exp] of this.entries) if (exp < t) this.entries.delete(k);

    // Reads: like the API, look back up to LOOKBACK blocks before each breakpoint
    // for the longest previously written prefix.
    let read = 0;
    for (const b of breakpointIdx) {
      for (let j = b; j >= Math.max(0, b - LOOKBACK); j--) {
        const p = prefixes[j];
        if (p && this.entries.has(p.key)) {
          read = Math.max(read, p.tokens);
          this.entries.set(p.key, Math.max(this.entries.get(p.key) ?? 0, t + ttl));
          break;
        }
      }
    }
    let write = 0;
    for (const b of breakpointIdx) {
      const p = prefixes[b];
      if (!p || p.tokens < this.minCacheableTokens) continue;
      this.entries.set(p.key, Math.max(this.entries.get(p.key) ?? 0, t + ttl));
      if (p.tokens > read) write = Math.max(write, p.tokens - read);
    }
    return {
      inputTokens: Math.max(0, total - read - write),
      outputTokens,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      ...(req.cacheTtl === "1h" && write > 0 ? { cacheWrite1hTokens: write } : {}),
    };
  }

  clear(): void {
    this.entries.clear();
  }
}

interface Unit {
  key: string;
  tokens: number;
  breakpoint: boolean;
}

function renderUnits(req: ModelRequest): Unit[] {
  const units: Unit[] = [];
  if (req.tools && req.tools.length > 0) {
    units.push({ key: `tools:${JSON.stringify(req.tools)}`, tokens: estimateToolsTokens(req.tools), breakpoint: false });
  }
  for (const s of req.system) {
    units.push({ key: `system:${s.text}`, tokens: estimateTokens(s.text), breakpoint: s.cacheControl !== undefined });
  }
  for (const m of req.messages) {
    m.content.forEach((b, i) => {
      units.push({
        key: `${m.role}:${JSON.stringify(b)}`,
        tokens: estimateBlockTokens(b) + (i === 0 ? TOKEN_OVERHEAD.perMessage : 0),
        breakpoint: (b.type === "text" || b.type === "tool_result") && b.cacheControl !== undefined,
      });
    });
  }
  return units;
}
