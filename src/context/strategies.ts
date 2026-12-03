import type { ContextEmitter } from "../core/events.js";
import type { ContentBlock, Message, TextBlock, ToolResultBlock } from "../core/types.js";
import { text, textOf, userMessage } from "../core/types.js";
import { BudgetExceededError } from "../core/errors.js";
import { callCost } from "../pricing/models.js";
import type { ModelProvider } from "../providers/provider.js";
import { estimateBlockTokens, estimateMessagesTokens, estimateTokens } from "../tokens/estimate.js";

/**
 * Compaction strategies: pure functions that rewrite a conversation history so
 * it costs fewer tokens. Ideas borrowed from Anthropic context editing (clear
 * old tool results), OpenHands / SWE-agent observation condensers (truncate and
 * mask old observations) and Claude Code compaction (LLM summary of old turns).
 *
 * Every strategy leaves its input untouched and returns a fresh array
 * (unchanged messages are shared, not copied). Token numbers are estimates.
 */
export interface CompactionResult {
  messages: Message[];
  /** Estimated tokens removed from the history. */
  saved: number;
  /** Content blocks edited, replaced or removed; 0 means nothing changed. */
  changed: number;
}

const TRUNCATION_MARK = /\n…\[truncated ~\d+ tokens\]…\n/;
const CLEARED_PREFIX = "[cleared to save context:";
const DUPLICATE_PREFIX = "[duplicate:";
const SUMMARY_OPEN = "<conversation-summary>";
const SUMMARY_CLOSE = "</conversation-summary>";

/** True for tool-result content that a strategy already replaced with a marker. */
export function isCompactionMarker(content: string): boolean {
  return content.startsWith(CLEARED_PREFIX) || content.startsWith(DUPLICATE_PREFIX);
}

export interface ToolUseRef {
  name: string;
  input: Record<string, unknown>;
  /** Index of the assistant message holding the tool_use block. */
  messageIndex: number;
}

/** Map tool_use id → tool name / input / position, for labelling tool results. */
export function indexToolUses(messages: readonly Message[]): Map<string, ToolUseRef> {
  const map = new Map<string, ToolUseRef>();
  messages.forEach((m, messageIndex) => {
    for (const b of m.content) if (b.type === "tool_use") map.set(b.id, { name: b.name, input: b.input, messageIndex });
  });
  return map;
}

// ---------------------------------------------------------------------------
// Truncation (head + tail of oversized observations)
// ---------------------------------------------------------------------------

export interface TruncateToolResultsOptions {
  /** Tool results above this many (estimated) tokens are truncated. Default 4000. */
  maxTokens?: number;
  /** Share of the kept text taken from the head (rest from the tail). Default 0.7. */
  headRatio?: number;
}

/**
 * Keep the head and tail of `content` so it fits in about `maxTokens`, joined
 * by `\n…[truncated ~N tokens]…\n`. Returns the input unchanged when it fits or
 * was already truncated (idempotent). Cuts snap to nearby line breaks.
 */
export function truncateMiddle(content: string, maxTokens: number, headRatio = 0.7): string {
  if (!(maxTokens > 0) || TRUNCATION_MARK.test(content)) return content;
  const tokens = estimateTokens(content);
  if (tokens <= maxTokens) return content;
  const ratio = Math.min(1, Math.max(0, headRatio));
  const budget = Math.max(1, maxTokens - 12); // leave room for the marker
  const keepChars = Math.floor((content.length * budget) / tokens);
  const headChars = Math.floor(keepChars * ratio);
  const headEnd = snapHeadEnd(content, headChars);
  const tailStart = Math.max(headEnd, snapTailStart(content, content.length - (keepChars - headChars)));
  const head = content.slice(0, headEnd);
  const tail = content.slice(tailStart);
  const omitted = Math.max(1, tokens - estimateTokens(head) - estimateTokens(tail));
  return `${head}\n…[truncated ~${omitted} tokens]…\n${tail}`;
}

function snapHeadEnd(s: string, end: number): number {
  const nl = end > 0 ? s.lastIndexOf("\n", end - 1) : -1;
  let e = nl > 0 && nl >= end * 0.8 ? nl : end;
  if (e > 0 && isHighSurrogate(s.charCodeAt(e - 1))) e--;
  return e;
}

function snapTailStart(s: string, start: number): number {
  const nl = s.indexOf("\n", start);
  let st = nl >= 0 && nl - start <= (s.length - start) * 0.2 ? nl + 1 : start;
  if (st < s.length && isLowSurrogate(s.charCodeAt(st))) st++;
  return st;
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Head/tail-truncate every tool result above `maxTokens`. Idempotent. */
export function truncateToolResults(messages: readonly Message[], opts: TruncateToolResultsOptions = {}): CompactionResult {
  const maxTokens = opts.maxTokens ?? 4000;
  const headRatio = opts.headRatio ?? 0.7;
  if (!(maxTokens > 0)) return unchanged(messages);
  return editToolResults(messages, (b) => truncateMiddle(b.content, maxTokens, headRatio));
}

// ---------------------------------------------------------------------------
// Deduplication (re-reads of the same file, repeated listings, ...)
// ---------------------------------------------------------------------------

/**
 * When the same tool call (name + input) produced identical content more than
 * once, keep the first result and replace the later copies with a short
 * pointer to it. Results whose content is shorter than the pointer are left
 * alone.
 */
export function dedupeToolResults(messages: readonly Message[]): CompactionResult {
  const uses = indexToolUses(messages);
  const keys: (string | undefined)[] = [];
  const firstOrdinal = new Map<string, number>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type !== "tool_result") continue;
      const use = uses.get(b.toolUseId);
      const key =
        use && !isCompactionMarker(b.content)
          ? `${use.name}\u0000${stableJson(use.input)}\u0000${b.isError ? 1 : 0}\u0000${b.content}`
          : undefined;
      if (key !== undefined && !firstOrdinal.has(key)) firstOrdinal.set(key, keys.length);
      keys.push(key);
    }
  }
  // Keep the FIRST copy and replace later ones: only the newest part of the
  // history changes, so the cached prompt prefix stays valid (editing an
  // earlier copy would invalidate the cache from that point on).
  return editToolResults(messages, (b, ordinal) => {
    const key = keys[ordinal];
    if (key === undefined || firstOrdinal.get(key) === ordinal) return undefined;
    const marker = `${DUPLICATE_PREFIX} identical to an earlier ${uses.get(b.toolUseId)?.name ?? "tool"} result above — refer to that one]`;
    return estimateTokens(marker) < estimateTokens(b.content) ? marker : undefined;
  });
}

// ---------------------------------------------------------------------------
// Clearing old tool results (Anthropic context editing style)
// ---------------------------------------------------------------------------

export interface ClearToolResultsOptions {
  /** Most recent tool results kept verbatim. Default 3. */
  keepLast?: number;
  /** Results smaller than this many tokens are kept. Default 100. */
  minTokens?: number;
  /**
   * Skip the whole pass when it would save fewer tokens than this, so the
   * cached prompt prefix is only invalidated for a worthwhile batch. Default 0.
   */
  clearAtLeast?: number;
  /** Tools whose results are never cleared (e.g. memory or skill loaders). */
  excludeTools?: readonly string[];
}

/**
 * Replace tool results older than the `keepLast` most recent ones with a short
 * placeholder telling the model how to get the data back. Results the model
 * has not seen yet (after the last assistant message) are never cleared.
 * Thinking blocks are removed from the assistant messages whose tool calls had
 * their results cleared (an edited turn must not keep stale reasoning); the
 * final assistant message is never touched.
 */
export function clearOldToolResults(messages: readonly Message[], opts: ClearToolResultsOptions = {}): CompactionResult {
  const keepLast = Math.max(0, Math.floor(opts.keepLast ?? 3));
  const minTokens = opts.minTokens ?? 100;
  const exclude = new Set(opts.excludeTools ?? []);
  const uses = indexToolUses(messages);
  let resultCount = 0;
  let lastAssistant = -1;
  messages.forEach((m, i) => {
    if (m.role === "assistant") lastAssistant = i;
    for (const b of m.content) if (b.type === "tool_result") resultCount++;
  });
  const clearBefore = resultCount - keepLast;
  const stripThinking = new Set<number>();

  const edited = editToolResults(messages, (b, ordinal, messageIndex) => {
    if (ordinal >= clearBefore || messageIndex >= lastAssistant || isCompactionMarker(b.content)) return undefined;
    const use = uses.get(b.toolUseId);
    if (use && exclude.has(use.name)) return undefined;
    const tokens = estimateTokens(b.content);
    if (tokens < minTokens) return undefined;
    const call = use ? `${use.name}(${clip(safeJson(use.input), 80)})` : "tool";
    const marker = `[cleared to save context: ${call} returned ~${tokens} tokens; call the tool again if you need it]`;
    if (estimateTokens(marker) >= tokens) return undefined;
    if (use && use.messageIndex < lastAssistant) stripThinking.add(use.messageIndex);
    return marker;
  });

  let { saved, changed } = edited;
  const out = edited.messages.map((m, i) => {
    if (!stripThinking.has(i) || m.role !== "assistant") return m;
    const content = m.content.filter((b) => b.type !== "thinking");
    if (content.length === m.content.length || content.length === 0) return m;
    for (const b of m.content) {
      if (b.type !== "thinking") continue;
      saved += estimateBlockTokens(b);
      changed++;
    }
    return { ...m, content };
  });
  if (changed === 0 || saved < (opts.clearAtLeast ?? 0)) return unchanged(messages);
  return { messages: out, saved, changed };
}

// ---------------------------------------------------------------------------
// Summarizing old turns (Claude Code style compaction)
// ---------------------------------------------------------------------------

/** Run context handed to a summarizer (lets LLM summarizers attribute cost). */
export interface SummarizerContext {
  events?: ContextEmitter;
  signal?: AbortSignal;
  /** Budget check for the summary call (throws BudgetExceededError when a limit is reached). */
  checkBudget?: (estInputTokens: number, model: string) => void;
}

/** Turns a plain-text transcript into a summary. */
export type TranscriptSummarizer = (transcript: string, ctx?: SummarizerContext) => string | Promise<string>;

export interface TranscriptOptions {
  /** Tool results are clipped to this many characters. Default 300. */
  maxResultChars?: number;
  /** Text blocks are clipped to this many characters. Default 2000. */
  maxTextChars?: number;
  /** Tool inputs (JSON) are clipped to this many characters. Default 200. */
  maxInputChars?: number;
}

/**
 * Render messages as a compact plain-text transcript: `[user] …`,
 * `[assistant] …`, tool calls as `→ tool(name, {input})`, results as
 * `[result name] …` / `[error name] …` (clipped) and earlier summaries as
 * `[earlier summary]`. Thinking blocks are omitted.
 */
export function renderTranscript(messages: readonly Message[], opts: TranscriptOptions = {}): string {
  const maxResult = opts.maxResultChars ?? 300;
  const maxText = opts.maxTextChars ?? 2000;
  const maxInput = opts.maxInputChars ?? 200;
  const uses = indexToolUses(messages);
  const lines: string[] = [];
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === "text") {
        const t = b.text.trim();
        if (!t) continue;
        const earlier = summaryBody(t);
        lines.push(earlier !== undefined ? `[earlier summary]\n${clip(earlier, maxText)}` : `[${m.role}] ${clip(t, maxText)}`);
      } else if (b.type === "tool_use") {
        lines.push(`→ tool(${b.name}, ${clip(safeJson(b.input), maxInput)})`);
      } else if (b.type === "tool_result") {
        const name = uses.get(b.toolUseId)?.name ?? "unknown";
        lines.push(`[${b.isError ? "error" : "result"} ${name}] ${clip(b.content.trim(), maxResult)}`);
      }
    }
  }
  return lines.join("\n");
}

function summaryBody(t: string): string | undefined {
  if (!t.startsWith(SUMMARY_OPEN)) return undefined;
  const end = t.indexOf(SUMMARY_CLOSE);
  return t.slice(SUMMARY_OPEN.length, end < 0 ? undefined : end).trim();
}

/**
 * Index where the history can be split into "summarize" (before) and "keep"
 * (from the index on), or -1. The kept part holds the last `keepLastTurns`
 * assistant turns plus everything after them, and also the plain user message
 * right before them when there is one. A cut never separates a tool_use from
 * its tool_result and never lands on a user message made of tool results, so
 * it works for chat turns and for long single-task tool loops alike. At least
 * one assistant message must remain before the cut.
 */
export function findSafeCut(messages: readonly Message[], keepLastTurns = 4): number {
  const keep = Math.max(1, Math.floor(keepLastTurns));
  const assistants: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "assistant") assistants.push(i);
  });
  const firstAssistant = assistants[0];
  const start = assistants[assistants.length - keep];
  if (assistants.length <= keep || firstAssistant === undefined || start === undefined) return -1;
  const candidates = [start - 1, start];
  for (let c = start - 2; c > firstAssistant; c--) candidates.push(c);
  for (const c of candidates) {
    const m = messages[c];
    if (c <= firstAssistant || !m) continue;
    const boundary = m.role === "assistant" || !m.content.some((b) => b.type === "tool_result");
    if (boundary && !splitsToolPair(messages, c)) return c;
  }
  return -1;
}

function splitsToolPair(messages: readonly Message[], cut: number): boolean {
  const idOf = (b: ContentBlock) => (b.type === "tool_use" ? b.id : b.type === "tool_result" ? b.toolUseId : undefined);
  const older = new Set<string>();
  messages.forEach((m, i) => {
    if (i >= cut) return;
    for (const b of m.content) {
      const id = idOf(b);
      if (id !== undefined) older.add(id);
    }
  });
  for (let i = cut; i < messages.length; i++) {
    for (const b of messages[i]?.content ?? []) {
      const id = idOf(b);
      if (id !== undefined && older.has(id)) return true;
    }
  }
  return false;
}

export interface SummarizeOldTurnsOptions {
  summarize: TranscriptSummarizer;
  /** Most recent assistant turns kept verbatim (see `findSafeCut`). Default 4. */
  keepLastTurns?: number;
  /** Passed through to the summarizer (run events, abort signal). */
  context?: SummarizerContext;
  transcript?: TranscriptOptions;
}

/**
 * Replace the older part of the history with a `<conversation-summary>` user
 * message (merged into the first kept message when that is a user message),
 * keeping recent turns verbatim. Returns the history unchanged when there is
 * no safe cut, the summary is empty, or it would not save tokens.
 */
export async function summarizeOldTurns(messages: readonly Message[], opts: SummarizeOldTurnsOptions): Promise<CompactionResult> {
  const cut = findSafeCut(messages, opts.keepLastTurns ?? 4);
  if (cut <= 0) return unchanged(messages);
  const older = messages.slice(0, cut);
  const kept = messages.slice(cut);
  const summary = (await opts.summarize(renderTranscript(older, opts.transcript), opts.context)).trim();
  if (!summary) return unchanged(messages);
  const block: TextBlock = text(
    `${SUMMARY_OPEN}\n${summary}\n${SUMMARY_CLOSE}\n(Earlier turns were summarized to save context.)`,
  );
  const [first, ...rest] = kept;
  const out: Message[] =
    first?.role === "user" ? [{ ...first, content: [block, ...first.content] }, ...rest] : [userMessage([block]), ...kept];
  const saved = estimateMessagesTokens(messages) - estimateMessagesTokens(out);
  if (saved <= 0) return unchanged(messages);
  return { messages: out, saved, changed: older.reduce((n, m) => n + m.content.length, 0) };
}

/**
 * Deterministic, free fallback summarizer for transcripts produced by
 * `renderTranscript`: the first line of each turn plus the tools it called and
 * the tools that failed, capped at ~1500 characters (keeps the first entry and
 * the most recent ones). Unrecognised input is simply clipped. Usable directly
 * as a `TranscriptSummarizer`.
 */
export function extractiveSummary(transcript: string): string {
  const maxChars = EXTRACTIVE_SUMMARY_MAX_CHARS;
  interface Entry {
    role: string;
    head: string;
    body: string[];
    tools: Map<string, number>;
    errors: Set<string>;
  }
  const entries: Entry[] = [];
  let current: Entry | undefined;
  const open = (role: string, head: string): Entry => {
    current = { role, head, body: [], tools: new Map(), errors: new Set() };
    entries.push(current);
    return current;
  };
  for (const line of transcript.split("\n")) {
    let m: RegExpExecArray | null;
    if (line.trim() === "[earlier summary]") open("earlier summary", "");
    else if ((m = /^\[(user|assistant)\] ?(.*)$/.exec(line))) open(m[1] ?? "user", m[2] ?? "");
    else if ((m = /^→ tool\(([^,)]+)/.exec(line))) {
      const entry = current?.role === "assistant" ? current : open("assistant", "");
      const name = m[1] ?? "tool";
      entry.tools.set(name, (entry.tools.get(name) ?? 0) + 1);
    } else if ((m = /^\[(result|error) ([^\]]+)\]/.exec(line))) {
      if (m[1] === "error" && current) current.errors.add(m[2] ?? "tool");
    } else if (current?.role === "earlier summary") current.body.push(line);
  }
  if (entries.length === 0) return clip(transcript.trim(), maxChars);

  const lines = entries.map((e) => {
    if (e.role === "earlier summary") return `- earlier summary: ${clip(e.body.join(" ").replace(/\s+/g, " ").trim(), 600)}`;
    const tools = [...e.tools].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
    const parts = [clip(e.head.trim(), 200), tools && `[tools: ${tools}]`, e.errors.size > 0 && `[errors: ${[...e.errors].join(", ")}]`];
    return `- ${e.role}: ${parts.filter(Boolean).join(" ")}`;
  });
  const header = "Earlier conversation (extractive summary; details omitted):";
  const full = [header, ...lines].join("\n");
  if (full.length <= maxChars) return full;
  const first = lines[0] ?? "";
  let budget = maxChars - header.length - first.length - 40;
  const tail: string[] = [];
  for (let i = lines.length - 1; i >= 1; i--) {
    const l = lines[i] ?? "";
    if (l.length + 1 > budget) break;
    tail.unshift(l);
    budget -= l.length + 1;
  }
  const omitted = lines.length - 1 - tail.length;
  return clip([header, first, `- … (${omitted} entries omitted)`, ...tail].join("\n"), maxChars);
}

const EXTRACTIVE_SUMMARY_MAX_CHARS = 1500;

export const SUMMARY_SYSTEM_PROMPT = [
  "You compress the earlier part of an AI agent's conversation so the work can continue with a much smaller context.",
  "Write a concise, factual summary (bullet points, at most ~300 words) that preserves:",
  "- the user's goals, requirements and constraints;",
  "- decisions made and why;",
  "- key facts and results: exact file paths, identifiers, commands, URLs and numbers;",
  "- errors encountered and whether they were resolved;",
  "- open TODOs and the next planned step.",
  "Drop pleasantries, raw tool output and anything superseded. Do not invent details.",
  "Write in the language of the conversation. Output only the summary.",
].join("\n");

export interface LlmSummarizerOptions {
  provider: ModelProvider;
  model: string;
  /** Output cap for the summary. Default 1024. */
  maxTokens?: number;
  /** Fallback emitter when the caller passes no run context. */
  events?: ContextEmitter;
  systemPrompt?: string;
}

/**
 * Summarizer backed by a model call. Emits a `model.response` event (agent
 * `<agent>:compactor`, turn -1, usage and cost) on the run's emitter when one
 * is passed in the summarizer context, else on `opts.events`, so compaction
 * spend lands in ledgers and budgets. An empty reply falls back to
 * `extractiveSummary`.
 */
export function llmSummarizer(opts: LlmSummarizerOptions): TranscriptSummarizer {
  return async (transcript, ctx) => {
    const started = Date.now();
    const system = opts.systemPrompt ?? SUMMARY_SYSTEM_PROMPT;
    try {
      ctx?.checkBudget?.(estimateTokens(system) + estimateTokens(transcript), opts.model);
    } catch (err) {
      // Over budget: no model call; the free extractive summary still shrinks the context.
      if (err instanceof BudgetExceededError) return extractiveSummary(transcript);
      throw err;
    }
    const res = await opts.provider.complete({
      model: opts.model,
      system: [{ text: system, label: "compactor" }],
      messages: [userMessage(`Summarize this transcript of earlier turns:\n\n<transcript>\n${transcript}\n</transcript>`)],
      maxTokens: opts.maxTokens ?? 1024,
      metadata: { purpose: "context-compaction", access: "read-only" },
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    });
    const summary = textOf(res.content).trim();
    const events = ctx?.events ?? opts.events;
    if (events) {
      const priced = callCost(res, opts.model);
      events.child({ agent: `${events.ctx.agent ?? "agent"}:compactor` }).emit({
        type: "model.response",
        model: res.model || opts.model,
        turn: -1,
        usage: res.usage,
        costUsd: priced.costUsd,
        stopReason: res.stopReason,
        latencyMs: res.latencyMs ?? Date.now() - started,
        text: summary,
        ...(priced.unpriced ? { unpriced: true as const } : {}),
        ...(res.simulated ? { simulated: true as const } : {}),
      });
    }
    return summary || extractiveSummary(transcript);
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unchanged(messages: readonly Message[]): CompactionResult {
  return { messages: [...messages], saved: 0, changed: 0 };
}

/**
 * Rewrite tool-result contents immutably. `edit` gets each tool_result with
 * its ordinal (position among all tool results) and message index and returns
 * the new content, or undefined to keep the block.
 */
function editToolResults(
  messages: readonly Message[],
  edit: (block: ToolResultBlock, ordinal: number, messageIndex: number) => string | undefined,
): CompactionResult {
  let ordinal = 0;
  let saved = 0;
  let changed = 0;
  const out = messages.map((m, messageIndex) => {
    let content: ContentBlock[] | undefined;
    m.content.forEach((b, i) => {
      if (b.type !== "tool_result") return;
      const next = edit(b, ordinal++, messageIndex);
      if (next === undefined || next === b.content) return;
      const nb: ToolResultBlock = { ...b, content: next };
      saved += estimateBlockTokens(b) - estimateBlockTokens(nb);
      changed++;
      content ??= [...m.content];
      content[i] = nb;
    });
    return content ? { ...m, content } : m;
  });
  return { messages: out, saved, changed };
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** JSON with object keys sorted, so equal inputs compare equal. */
function stableJson(value: unknown): string {
  try {
    return (
      JSON.stringify(value, (_key, v: unknown) =>
        v !== null && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
          : v,
      ) ?? ""
    );
  } catch {
    return String(value);
  }
}
