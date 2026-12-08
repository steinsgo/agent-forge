import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  Effort,
  Message,
  ModelRequest,
  ModelResponse,
  StopReason,
  SystemBlock,
  ToolSpec,
  Usage,
} from "../core/types.js";
import { userMessage } from "../core/types.js";
import { ForgeError } from "../core/errors.js";
import { validateConversation } from "../core/validate.js";
import { acceptsEffort, costOf, DEFAULT_MODEL, getPricing } from "../pricing/models.js";
import type { CountableRequest, TokenCounter } from "../tokens/counter.js";
import { effortTable, NO_EFFORT, type CompleteOptions, type ModelProvider, type ModelRoute } from "./provider.js";

export interface AnthropicProviderOptions {
  /** Pre-built client (tests inject a fake). Otherwise one is created from env. */
  client?: Anthropic;
  apiKey?: string;
  baseURL?: string;
  maxRetries?: number;
  /** Stream responses (default true — avoids HTTP timeouts on long outputs). */
  stream?: boolean;
  /**
   * Server-side refusal fallback (beta `server-side-fallback-2026-07-01`,
   * `fallbacks: "default"`): when the model declines for policy reasons the API
   * re-runs the request on the model's default fallback in the same call.
   * On models without fallbacks the request simply runs alone. Default true;
   * the actual serving model is reported in the response and used for pricing.
   */
  refusalFallback?: boolean;
  /**
   * Server-side context editing (beta `context-management-2025-06-27`): the API
   * clears old tool results itself once the prompt exceeds `triggerTokens`.
   * Unlike client-side clearing this does not count as a history edit, so
   * thinking blocks stay valid. Pair with the "server" context preset.
   */
  contextEditing?: {
    triggerTokens?: number;
    keepToolUses?: number;
    clearAtLeastTokens?: number;
    excludeTools?: string[];
  };
}

export const FALLBACK_BETA: Anthropic.Beta.AnthropicBeta = "server-side-fallback-2026-07-01";
export const CONTEXT_EDITING_BETA: Anthropic.Beta.AnthropicBeta = "context-management-2025-06-27";

/** Beta-only request fields agent-forge may send (typed by the SDK). */
type BetaExtras = Pick<Anthropic.Beta.Messages.MessageCreateParamsNonStreaming, "fallbacks" | "context_management">;

/**
 * Claude Messages API adapter built on the official SDK. Credentials resolve
 * the SDK's usual way (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, `ant` profile).
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  readonly client: Anthropic;
  private readonly stream: boolean;

  constructor(opts: AnthropicProviderOptions = {}) {
    this.client =
      opts.client ??
      new Anthropic({
        ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
        ...(opts.baseURL !== undefined ? { baseURL: opts.baseURL } : {}),
        // Agent runs make many calls; ride out transient 429/5xx a bit longer than the SDK default (2).
        maxRetries: opts.maxRetries ?? 4,
      });
    this.stream = opts.stream ?? true;
    this.refusalFallback = opts.refusalFallback ?? true;
    this.contextEditing = opts.contextEditing;
  }

  private readonly refusalFallback: boolean;
  private readonly contextEditing: AnthropicProviderOptions["contextEditing"];

  /**
   * Beta flags and extra body fields for this provider's configuration. Typed
   * against the SDK's beta request params so field names and shapes are
   * checked at compile time (these features are not exercised in CI).
   */
  betaExtras(): { betas: Anthropic.Beta.AnthropicBeta[]; extra: BetaExtras } {
    const betas: Anthropic.Beta.AnthropicBeta[] = [];
    const extra: BetaExtras = {};
    if (this.refusalFallback) {
      betas.push(FALLBACK_BETA);
      extra.fallbacks = "default";
    }
    if (this.contextEditing) {
      const c = this.contextEditing;
      betas.push(CONTEXT_EDITING_BETA);
      const edit: Anthropic.Beta.Messages.BetaClearToolUses20250919Edit = {
        type: "clear_tool_uses_20250919",
        trigger: { type: "input_tokens", value: c.triggerTokens ?? 100_000 },
        keep: { type: "tool_uses", value: c.keepToolUses ?? 3 },
      };
      if (c.clearAtLeastTokens) edit.clear_at_least = { type: "input_tokens", value: c.clearAtLeastTokens };
      if (c.excludeTools?.length) edit.exclude_tools = c.excludeTools;
      extra.context_management = { edits: [edit] };
    }
    return { betas, extra };
  }

  async complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    // Fail fast with a readable error instead of an opaque 400 from the API.
    const issues = validateConversation(req.messages);
    if (issues.length) {
      throw new ForgeError("invalid_conversation", `invalid conversation: ${issues.map((i) => `messages[${i.index}]: ${i.message}`).join("; ")}`);
    }
    const params = toAnthropicParams(req);
    const started = Date.now();
    const requestOptions = req.signal ? { signal: req.signal } : undefined;
    let message: Anthropic.Message;
    const { betas, extra } = this.betaExtras();
    if (betas.length > 0) {
      const betaParams: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = { ...params, ...extra, betas };
      if (this.stream) {
        const stream = this.client.beta.messages.stream(betaParams, requestOptions);
        if (opts?.onText) {
          const onText = opts.onText;
          stream.on("text", (delta) => onText(delta));
        }
        message = (await stream.finalMessage()) as unknown as Anthropic.Message;
      } else {
        message = (await this.client.beta.messages.create({ ...betaParams, stream: false }, requestOptions)) as unknown as Anthropic.Message;
        if (opts?.onText) {
          for (const b of message.content) if (b.type === "text") opts.onText(b.text);
        }
      }
    } else if (this.stream) {
      const stream = this.client.messages.stream(params, requestOptions);
      if (opts?.onText) {
        const onText = opts.onText;
        stream.on("text", (delta) => onText(delta));
      }
      message = await stream.finalMessage();
    } else {
      message = await this.client.messages.create({ ...params, stream: false }, requestOptions);
      if (opts?.onText) {
        for (const b of message.content) if (b.type === "text") opts.onText(b.text);
      }
    }
    const res = fromAnthropicMessage(message, Date.now() - started);
    return { ...res, reportedModel: message.model, ...(req.effort ? { effortSent: anthropicEffort(req.model, req.effort) } : {}) };
  }

  describeModel(model: string): ModelRoute {
    const takes = acceptsEffort(model);
    return {
      backend: "anthropic",
      label: "Anthropic API",
      model,
      known: /^claude-/.test(model) && getPricing(model) !== undefined,
      ...(/^claude-/.test(model) ? {} : { rejects: `${model} is not a Claude model: write codex:${model}, gemini:${model} or openai:${model} to run it elsewhere` }),
      efforts: takes ? effortTable((e) => anthropicEffort(model, e)) : NO_EFFORT,
      ...(takes ? {} : { effortNote: `${model} takes no effort setting: none is sent` }),
    };
  }

  async countTokens(req: Omit<ModelRequest, "maxTokens">): Promise<number> {
    const params = toAnthropicParams({ ...req, maxTokens: 1 });
    const result = await this.client.messages.countTokens({
      model: params.model,
      messages: params.messages,
      ...(params.system !== undefined ? { system: params.system } : {}),
      ...(params.tools !== undefined ? { tools: params.tools } : {}),
    });
    return result.input_tokens;
  }
}

/** Exact token counts through the count_tokens endpoint. */
export class AnthropicTokenCounter implements TokenCounter {
  readonly exact = true;
  constructor(
    private readonly provider: AnthropicProvider,
    private readonly defaultModel: string = DEFAULT_MODEL,
  ) {}

  countText(text: string, model?: string): Promise<number> {
    return this.provider.countTokens({ model: model ?? this.defaultModel, system: [], messages: [userMessage(text)] });
  }

  countRequest(req: CountableRequest): Promise<number> {
    return this.provider.countTokens({
      model: req.model,
      system: req.system ?? [],
      messages: req.messages,
      ...(req.tools ? { tools: req.tools } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
/** The `output_config.effort` the API gets for a level: the level itself, or null for a model without the parameter. */
export function anthropicEffort(model: string, effort: Effort): string | null {
  return acceptsEffort(model) ? effort : null;
}

// Mapping between agent-forge's neutral model and the SDK types.
// ---------------------------------------------------------------------------

export function toAnthropicParams(req: ModelRequest): Anthropic.MessageCreateParamsNonStreaming {
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: req.messages.map(toMessageParam),
  };
  if (req.system.length > 0) params.system = req.system.map(toSystemParam);
  if (req.tools && req.tools.length > 0) params.tools = req.tools.map(toToolParam);
  // Models without the parameter (Claude Haiku 4.5) reject requests that carry it.
  const effort = req.effort ? anthropicEffort(req.model, req.effort) : null;
  if (effort) params.output_config = { effort: effort as Effort };
  if (req.stopSequences && req.stopSequences.length > 0) params.stop_sequences = req.stopSequences;
  if (req.cacheTail) params.cache_control = req.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  return params;
}

function toSystemParam(s: SystemBlock): Anthropic.TextBlockParam {
  return s.cacheControl ? { type: "text", text: s.text, cache_control: { ...s.cacheControl } } : { type: "text", text: s.text };
}

function toToolParam(t: ToolSpec): Anthropic.Tool {
  return { name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema };
}

function toMessageParam(m: Message): Anthropic.MessageParam {
  return { role: m.role, content: m.content.map(toBlockParam) };
}

function toBlockParam(b: ContentBlock): Anthropic.ContentBlockParam {
  switch (b.type) {
    case "text":
      return b.cacheControl ? { type: "text", text: b.text, cache_control: { ...b.cacheControl } } : { type: "text", text: b.text };
    case "tool_use":
      return { type: "tool_use", id: b.id, name: b.name, input: b.input };
    case "tool_result": {
      const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: b.toolUseId, content: b.content };
      if (b.isError) block.is_error = true;
      if (b.cacheControl) block.cache_control = { ...b.cacheControl };
      return block;
    }
    case "thinking":
      if (b.redactedData !== undefined) return { type: "redacted_thinking", data: b.redactedData };
      return { type: "thinking", thinking: b.thinking, signature: b.signature ?? "" };
    case "opaque":
      // Echo provider-specific blocks (e.g. `fallback`) exactly as received.
      return b.data as unknown as Anthropic.ContentBlockParam;
  }
}

interface IterationUsage {
  type?: string;
  model?: string | null;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_1h_input_tokens?: number | null; ephemeral_5m_input_tokens?: number | null } | null;
}

export function fromAnthropicMessage(msg: Anthropic.Message, latencyMs?: number): ModelResponse {
  // After a server-side refusal fallback the content holds the declined
  // attempt, a `fallback` marker, then the fallback model's output. Only the
  // part after the LAST marker is real: earlier thinking/tool_use must not be
  // executed or echoed, and the marker itself must be echoed back in place.
  const raw = msg.content as unknown as { type: string }[];
  let lastFallback = -1;
  raw.forEach((b, i) => {
    if (b.type === "fallback") lastFallback = i;
  });
  const content: ContentBlock[] = [];
  if (lastFallback >= 0) {
    content.push({ type: "opaque", provider: "anthropic", data: raw[lastFallback] as unknown as Record<string, unknown> });
  }
  for (const b of msg.content.slice(lastFallback + 1)) {
    if (b.type === "text") content.push({ type: "text", text: b.text });
    else if (b.type === "tool_use") content.push({ type: "tool_use", id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> });
    else if (b.type === "thinking") content.push({ type: "thinking", thinking: b.thinking, signature: b.signature });
    else if (b.type === "redacted_thinking") content.push({ type: "thinking", thinking: "", redactedData: b.data });
    // Server-tool blocks are not modelled yet; they are dropped from history.
  }
  const u = msg.usage;
  const response: ModelResponse = {
    id: msg.id,
    model: msg.model,
    content,
    stopReason: mapStopReason(msg.stop_reason),
    usage: {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      ...(u.cache_creation?.ephemeral_1h_input_tokens ? { cacheWrite1hTokens: u.cache_creation.ephemeral_1h_input_tokens } : {}),
    },
  };
  // Per-attempt usage: the top-level figures cover only the final attempt.
  const iterations = (u as unknown as { iterations?: IterationUsage[] | null }).iterations;
  if (Array.isArray(iterations) && iterations.some((it) => it.type === "fallback_message")) {
    let cost = 0;
    const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let write1h = 0;
    for (const it of iterations) {
      const oneHour = it.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const usage: Usage = {
        inputTokens: it.input_tokens ?? 0,
        outputTokens: it.output_tokens ?? 0,
        cacheReadTokens: it.cache_read_input_tokens ?? 0,
        cacheWriteTokens: it.cache_creation_input_tokens ?? 0,
        // 1h cache writes cost more than 5m ones: keep each attempt's split.
        ...(oneHour > 0 ? { cacheWrite1hTokens: oneHour } : {}),
      };
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.cacheReadTokens += usage.cacheReadTokens;
      total.cacheWriteTokens += usage.cacheWriteTokens;
      write1h += oneHour;
      cost += costOf(it.model ?? msg.model, usage);
    }
    if (write1h > 0) total.cacheWrite1hTokens = write1h;
    response.usage = total;
    response.costUsd = cost;
  }
  if (latencyMs !== undefined) response.latencyMs = latencyMs;
  return response;
}

function mapStopReason(r: Anthropic.Message["stop_reason"]): StopReason {
  switch (r) {
    case "tool_use":
    case "max_tokens":
    case "stop_sequence":
    case "pause_turn":
    case "refusal":
    case "model_context_window_exceeded":
    case "end_turn":
      return r;
    default:
      return "end_turn";
  }
}

/** True when the environment looks like it has Anthropic credentials. */
export function hasAnthropicCredentials(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env["ANTHROPIC_API_KEY"] || env["ANTHROPIC_AUTH_TOKEN"]);
}
