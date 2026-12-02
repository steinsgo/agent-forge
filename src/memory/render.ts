import { estimateTokens } from "../tokens/estimate.js";
import { clip, oneLine } from "./normalize.js";
import type { MemoryHit, MemoryRecord } from "./types.js";

export const DEFAULT_MEMORY_TOKENS = 800;

export interface RenderMemoriesOptions {
  /** Estimated-token budget for the whole block, tags included. Default 800. */
  maxTokens?: number;
}

export interface RenderedMemories {
  /** The `<memory>` block; "" when there is nothing to render or nothing fits. */
  text: string;
  included: number;
  omitted: number;
  /** Estimated tokens of `text`. */
  estTokens: number;
}

const OPEN = "<memory>\n";
const CLOSE = "</memory>";

/** `- [kind|scope|id] text`, flattened to a single line. */
export function formatMemoryLine(record: MemoryRecord): string {
  // Defuse tags inside stored text so a memory cannot close (or fake) the block.
  const text = oneLine(record.text).replace(/<(\/?memory)\b/gi, "‹$1");
  return `- [${record.kind}|${record.scope}|${record.id}] ${text}`;
}

/**
 * Render memories (in the given order) as a `<memory>` block that fits
 * `maxTokens` (estimated): stops at the first memory that would exceed the
 * budget and notes how many were omitted. A first memory too long for the
 * whole budget is clipped (marked "…") rather than dropped.
 */
export function renderMemoryBlock(
  items: readonly (MemoryHit | MemoryRecord)[],
  opts: RenderMemoriesOptions = {},
): RenderedMemories {
  const maxTokens = opts.maxTokens ?? DEFAULT_MEMORY_TOKENS;
  const lines = items.map((item) => formatMemoryLine("record" in item ? item.record : item));
  const cost = (line: string) => estimateTokens(line + "\n");
  const noteCost = (omitted: number) => (omitted > 0 ? cost(omissionNote(omitted)) : 0);

  let used = estimateTokens(OPEN + CLOSE);
  const kept: string[] = [];
  for (const line of lines) {
    if (used + cost(line) > maxTokens) break;
    kept.push(line);
    used += cost(line);
  }
  while (kept.length > 0 && kept.length < lines.length && used + noteCost(lines.length - kept.length) > maxTokens) {
    used -= cost(kept.pop() ?? "");
  }
  const first = lines[0];
  if (kept.length === 0 && first !== undefined) {
    const clipped = clipToTokens(first, maxTokens - used - noteCost(lines.length - 1));
    if (clipped !== undefined) kept.push(clipped);
  }
  if (kept.length === 0) return { text: "", included: 0, omitted: lines.length, estTokens: 0 };

  const omitted = lines.length - kept.length;
  if (omitted > 0) kept.push(omissionNote(omitted));
  const text = OPEN + kept.map((l) => l + "\n").join("") + CLOSE;
  return { text, included: lines.length - omitted, omitted, estTokens: estimateTokens(text) };
}

/** `renderMemoryBlock(...).text`. */
export function renderMemories(items: readonly (MemoryHit | MemoryRecord)[], opts: RenderMemoriesOptions = {}): string {
  return renderMemoryBlock(items, opts).text;
}

function omissionNote(omitted: number): string {
  return `(${omitted} more ${omitted === 1 ? "memory" : "memories"} omitted: token budget)`;
}

/** Longest clip of `line` (header plus at least a few characters) whose cost fits `budget`. */
function clipToTokens(line: string, budget: number): string | undefined {
  const fits = (len: number) => estimateTokens(clip(line, len) + "\n") <= budget;
  let lo = Math.min(line.length, line.indexOf("] ") + 2 + 16);
  if (!fits(lo)) return undefined;
  let hi = line.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return clip(line, lo);
}
