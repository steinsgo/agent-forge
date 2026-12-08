/**
 * Provider-neutral data model shared by every agent-forge module.
 *
 * The shapes deliberately mirror the Anthropic Messages API content-block model
 * (text / tool_use / tool_result / thinking) so the Anthropic adapter is a thin
 * mapping, while staying independent of any SDK so other providers (and the
 * offline ScriptedProvider) can implement the same contract.
 */

export type Role = "user" | "assistant";

/** Prompt-cache marker; maps to Anthropic `cache_control: {type: "ephemeral"}`. */
export interface CacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
}

export interface TextBlock {
  type: "text";
  text: string;
  cacheControl?: CacheControl;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
  cacheControl?: CacheControl;
}

/** Model reasoning. Must be passed back unchanged on the same model. */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
  /** Opaque payload of a redacted thinking block (passed back verbatim). */
  redactedData?: string;
}

/**
 * Provider-specific block that must be echoed back verbatim (e.g. Anthropic's
 * `fallback` marker after a server-side refusal fallback). Other providers and
 * modules ignore it.
 */
export interface OpaqueBlock {
  type: "opaque";
  provider: string;
  data: Record<string, unknown>;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ThinkingBlock | OpaqueBlock;

/** Internally a message's content is always an array of blocks. */
export interface Message {
  role: Role;
  content: ContentBlock[];
}

/** A labelled slice of the system prompt (labels feed context accounting). */
export interface SystemBlock {
  text: string;
  /** Segment label, e.g. "base", "skills-index", "memory". */
  label?: string;
  cacheControl?: CacheControl;
}

/** JSON Schema object used for tool inputs (kept intentionally loose). */
export interface JsonSchema {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

/** What the model sees about a tool. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
/** forge's reasoning-effort levels, lowest first. */
export const EFFORT_LEVELS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export function isEffort(v: unknown): v is Effort {
  return typeof v === "string" && (EFFORT_LEVELS as readonly string[]).includes(v);
}

export interface ModelRequest {
  model: string;
  system: SystemBlock[];
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens: number;
  effort?: Effort;
  stopSequences?: string[];
  /** Ask the provider to cache the growing conversation tail (Anthropic auto-caching). */
  cacheTail?: boolean;
  /** TTL for the tail cache entry (must match or be shorter than earlier markers). */
  cacheTtl?: "5m" | "1h";
  signal?: AbortSignal;
  /** Free-form tags for tracing (run id, agent name...). Never sent to the model. */
  metadata?: Record<string, string>;
}

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "pause_turn"
  | "refusal"
  /**
   * Generation stopped because the conversation filled the model's context
   * window (Claude 4.5+). Cut off like `max_tokens`, but a larger `maxTokens`
   * does not help: the conversation must get shorter.
   */
  | "model_context_window_exceeded"
  /** The call failed after spending tokens; recorded so ledgers and budgets count it (see ModelCallError). */
  | "error";

/** Token usage of one model call. `inputTokens` excludes cache reads/writes. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Part of cacheWriteTokens written with the 1-hour TTL (priced at 2x input). */
  cacheWrite1hTokens?: number;
}

export interface ModelResponse {
  id: string;
  model: string;
  content: ContentBlock[];
  stopReason: StopReason;
  usage: Usage;
  /** Wall-clock latency measured by the provider adapter. */
  latencyMs?: number;
  /**
   * Exact cost when the provider knows better than a single (model, usage)
   * pair — e.g. a refusal fallback billed per attempt at each model's price.
   */
  costUsd?: number;
  /**
   * An offline provider made the reply up (scripted, echo): its usage and cost
   * are simulated at list prices, nothing was spent.
   */
  simulated?: boolean;
  /**
   * The reasoning-effort value the provider sent for the request's `effort` (mapped to the
   * backend's own levels), or null when it sent none (the backend or the model has no effort
   * setting). Absent when the request asked for no effort, or the provider does not say.
   */
  effortSent?: string | null;
  /** The model the backend reports having used, when it reports one (an alias resolved, a dated id). */
  reportedModel?: string;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  const sum: Usage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
  if (a.cacheWrite1hTokens !== undefined || b.cacheWrite1hTokens !== undefined) {
    sum.cacheWrite1hTokens = (a.cacheWrite1hTokens ?? 0) + (b.cacheWrite1hTokens ?? 0);
  }
  return sum;
}

/** Total prompt-side tokens (uncached + cache read + cache write). */
export function totalInputTokens(u: Usage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

// ---------------------------------------------------------------------------
// Small constructors used throughout the codebase and tests.
// ---------------------------------------------------------------------------

export function text(t: string): TextBlock {
  return { type: "text", text: t };
}

export function userMessage(content: string | ContentBlock[]): Message {
  return { role: "user", content: typeof content === "string" ? [text(content)] : content };
}

export function assistantMessage(content: string | ContentBlock[]): Message {
  return { role: "assistant", content: typeof content === "string" ? [text(content)] : content };
}

export function toolResult(toolUseId: string, content: string, isError = false): ToolResultBlock {
  return isError
    ? { type: "tool_result", toolUseId, content, isError: true }
    : { type: "tool_result", toolUseId, content };
}

/** Concatenate the text blocks of a message or block list. */
export function textOf(content: Message | ContentBlock[]): string {
  const blocks = Array.isArray(content) ? content : content.content;
  return blocks
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function toolUsesOf(content: Message | ContentBlock[]): ToolUseBlock[] {
  const blocks = Array.isArray(content) ? content : content.content;
  return blocks.filter((b): b is ToolUseBlock => b.type === "tool_use");
}
