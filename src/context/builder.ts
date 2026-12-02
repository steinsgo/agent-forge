import { ValidationError } from "../core/errors.js";
import type { SystemBlock } from "../core/types.js";
import { estimateTokens } from "../tokens/estimate.js";

export interface ContextSegment {
  /** Unique label; becomes the SystemBlock label (feeds context accounting). */
  label: string;
  text: string;
  /** Higher priority survives longer when over budget. Default 50. */
  priority?: number;
  /** Never dropped or truncated, even if that exceeds the budget. Default false. */
  required?: boolean;
  /** Same text on every call; stable segments are placed first so the prefix caches. Default true. */
  stable?: boolean;
}

export interface ContextBuildOptions {
  /** Token budget for the assembled system prompt (estimated). */
  maxTokens: number;
  /** A segment is truncated only if at least this many of its tokens fit; otherwise it is dropped. Default 32. */
  minPartialTokens?: number;
}

export interface ContextBuildResult {
  /** Stable segments first, then volatile ones; each group in insertion order. */
  blocks: SystemBlock[];
  /** Estimated tokens per included label (after truncation). */
  included: Record<string, number>;
  /** Labels left out entirely, in insertion order. */
  dropped: string[];
  /** Labels included only partially, in insertion order. */
  truncated: string[];
  totalTokens: number;
  /** Labels of included non-stable segments (pass to `planPromptCache` as `volatileLabels`). */
  volatileLabels: string[];
}

const TRUNCATED_NOTE = "\n…[truncated]";

type Segment = Required<ContextSegment>;

/**
 * Token-budgeted system-prompt assembly. Required segments always go in;
 * the rest are admitted by priority (then insertion order). When the budget
 * runs out, the first segment that does not fit is truncated to the space
 * left (if at least `minPartialTokens`) and lower-priority ones are dropped.
 */
export class ContextBuilder {
  private readonly segments: Segment[] = [];

  /** Add a segment; re-adding a label replaces it in place. */
  add(segment: ContextSegment): this {
    if (!segment.label) throw new ValidationError("context segment needs a non-empty label");
    const s: Segment = {
      label: segment.label,
      text: segment.text,
      priority: segment.priority ?? 50,
      required: segment.required ?? false,
      stable: segment.stable ?? true,
    };
    const i = this.segments.findIndex((x) => x.label === s.label);
    if (i >= 0) this.segments[i] = s;
    else this.segments.push(s);
    return this;
  }

  remove(label: string): boolean {
    const i = this.segments.findIndex((x) => x.label === label);
    if (i >= 0) this.segments.splice(i, 1);
    return i >= 0;
  }

  get labels(): string[] {
    return this.segments.map((s) => s.label);
  }

  build(opts: ContextBuildOptions): ContextBuildResult {
    const minPartial = opts.minPartialTokens ?? 32;
    // Empty segments would become empty text blocks, which the API rejects.
    const items = this.segments
      .filter((s) => s.text.trim() !== "")
      .map((s, index) => ({ s, index, tokens: estimateTokens(s.text) }));
    const order = [...items].sort((a, b) => {
      if (a.s.required !== b.s.required) return a.s.required ? -1 : 1;
      if (!a.s.required && a.s.priority !== b.s.priority) return b.s.priority - a.s.priority;
      return a.index - b.index;
    });

    let remaining = Math.max(0, opts.maxTokens);
    const chosen = new Map<number, { text: string; tokens: number; truncated: boolean }>();
    for (const it of order) {
      if (it.s.required || it.tokens <= remaining) {
        chosen.set(it.index, { text: it.s.text, tokens: it.tokens, truncated: false });
        remaining -= it.tokens;
      } else if (remaining >= minPartial) {
        const cut = truncateToTokens(it.s.text, remaining);
        if (cut) {
          chosen.set(it.index, { ...cut, truncated: true });
          remaining -= cut.tokens;
        }
      }
    }

    const result: ContextBuildResult = { blocks: [], included: {}, dropped: [], truncated: [], totalTokens: 0, volatileLabels: [] };
    for (const it of items) {
      const c = chosen.get(it.index);
      if (!c) result.dropped.push(it.s.label);
      else if (c.truncated) result.truncated.push(it.s.label);
    }
    for (const it of [...items.filter((i) => i.s.stable), ...items.filter((i) => !i.s.stable)]) {
      const c = chosen.get(it.index);
      if (!c) continue;
      result.blocks.push({ text: c.text, label: it.s.label });
      result.included[it.s.label] = c.tokens;
      result.totalTokens += c.tokens;
      if (!it.s.stable) result.volatileLabels.push(it.s.label);
    }
    return result;
  }
}

/** Cut `text` (at a line/word boundary when close) so text + note fits in `maxTokens`. */
function truncateToTokens(text: string, maxTokens: number): { text: string; tokens: number } | undefined {
  const budget = maxTokens - estimateTokens(TRUNCATED_NOTE);
  if (budget <= 0) return undefined;
  let len = Math.floor((text.length * budget) / Math.max(1, estimateTokens(text)));
  while (len > 0 && estimateTokens(text.slice(0, len)) > budget) len = Math.floor(len * 0.9);
  const nl = text.lastIndexOf("\n", len - 1);
  const sp = text.lastIndexOf(" ", len - 1);
  let end = nl >= len * 0.8 ? nl : sp >= len * 0.8 ? sp : len;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end--;
  const head = text.slice(0, end).trimEnd();
  if (!head) return undefined;
  const out = head + TRUNCATED_NOTE;
  return { text: out, tokens: estimateTokens(out) };
}

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}
