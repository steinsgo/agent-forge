import type { ContentBlock, Message, SystemBlock, ToolSpec } from "../core/types.js";

/**
 * Offline token estimation.
 *
 * These are *estimates* (roughly ±15% on English prose and code versus the
 * Claude tokenizer); use `AnthropicTokenCounter` (count_tokens API) when exact
 * numbers matter. The estimator is deterministic, so it is well suited to
 * relative comparisons (benchmarks, budgets, compaction thresholds).
 *
 * Heuristic: printable ASCII ≈ 3.6 chars/token, whitespace mostly merges into
 * neighbouring tokens, CJK ideographs/kana/hangul ≈ 1 token per character,
 * other non-ASCII scripts ≈ 2 chars/token.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let space = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) {
      if (cp === 0x20 || cp === 0x0a || cp === 0x09 || cp === 0x0d) space++;
      else ascii++;
    } else if (isCjk(cp)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(ascii / 3.6 + space / 8 + cjk * 1.05 + other / 2);
}

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x30ff) || // CJK punctuation, hiragana, katakana
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility
    (cp >= 0xff00 && cp <= 0xffef) || // half/full width forms
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK ext B+
  );
}

/** Fixed framing overheads (approximate, documented so they can be tuned). */
export const TOKEN_OVERHEAD = {
  perMessage: 3,
  perToolUse: 12,
  perToolResult: 6,
  perToolSpec: 10,
  /** Hidden tool-use system prompt the API adds when any tools are present. */
  toolUseSystem: 350,
} as const;

export function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTokens(block.text);
    case "thinking":
      return estimateTokens(block.thinking);
    case "tool_use":
      return TOKEN_OVERHEAD.perToolUse + estimateTokens(block.name) + estimateTokens(JSON.stringify(block.input));
    case "tool_result":
      return TOKEN_OVERHEAD.perToolResult + estimateTokens(block.content);
    case "opaque":
      return estimateTokens(JSON.stringify(block.data));
  }
}

export function estimateMessageTokens(message: Message): number {
  let n = TOKEN_OVERHEAD.perMessage;
  for (const b of message.content) n += estimateBlockTokens(b);
  return n;
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) n += estimateMessageTokens(m);
  return n;
}

export function estimateToolSpecTokens(tool: ToolSpec): number {
  return (
    TOKEN_OVERHEAD.perToolSpec +
    estimateTokens(tool.name) +
    estimateTokens(tool.description) +
    estimateTokens(JSON.stringify(tool.inputSchema))
  );
}

export function estimateToolsTokens(tools: readonly ToolSpec[] | undefined): number {
  if (!tools || tools.length === 0) return 0;
  let n = TOKEN_OVERHEAD.toolUseSystem;
  for (const t of tools) n += estimateToolSpecTokens(t);
  return n;
}

export interface PromptLike {
  system?: readonly SystemBlock[];
  messages: readonly Message[];
  tools?: readonly ToolSpec[];
}

export interface PromptEstimate {
  total: number;
  /**
   * Tokens per segment: `system:<label>` for each system block (label defaults
   * to "base"), `tools`, and `history:<block type>` for the conversation.
   */
  segments: Record<string, number>;
}

/** Estimate a full prompt and break it down into labelled segments. */
export function estimatePrompt(prompt: PromptLike): PromptEstimate {
  const segments: Record<string, number> = {};
  const add = (key: string, n: number) => {
    if (n > 0) segments[key] = (segments[key] ?? 0) + n;
  };
  for (const s of prompt.system ?? []) add(`system:${s.label ?? "base"}`, estimateTokens(s.text));
  add("tools", estimateToolsTokens(prompt.tools));
  for (const m of prompt.messages) {
    add("history:framing", TOKEN_OVERHEAD.perMessage);
    for (const b of m.content) add(`history:${b.type}`, estimateBlockTokens(b));
  }
  let total = 0;
  for (const v of Object.values(segments)) total += v;
  return { total, segments };
}
