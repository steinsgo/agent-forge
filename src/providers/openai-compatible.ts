import { ForgeError, ValidationError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import type { ContentBlock, Effort, Message, ModelRequest, ModelResponse, StopReason, Usage } from "../core/types.js";
import { getPricing } from "../pricing/models.js";
import { estimateBlockTokens, estimatePrompt } from "../tokens/estimate.js";
import { effortTable, type CompleteOptions, type ModelProvider, type ModelRoute } from "./provider.js";

/**
 * Any server that speaks the OpenAI Chat Completions API: OpenAI itself,
 * Ollama (`http://localhost:11434/v1`), vLLM, LM Studio, llama.cpp's server,
 * OpenRouter, Together, Groq … forge runs its own tool loop on top, so skills,
 * memory, delegation, MCP tools, budgets, traces and evals work as with Claude.
 */
export interface OpenAICompatibleOptions {
  /** API root, e.g. `https://api.openai.com/v1` (default) or `http://localhost:11434/v1`. */
  baseUrl?: string;
  /** Sent as `Authorization: Bearer …`; local servers usually need none. */
  apiKey?: string;
  /** Provider name in traces (default "openai"). */
  name?: string;
  /**
   * Request parameter for the output limit. OpenAI's current models take
   * `max_completion_tokens`; many compatible servers only know `max_tokens`.
   * Default: the former for OpenAI's own hosts (api.openai.com, its regional
   * hosts, Azure OpenAI), the latter elsewhere.
   */
  maxTokensParam?: "max_completion_tokens" | "max_tokens";
  /**
   * Upper bound for the output limit sent with each request. Servers such as
   * vLLM reject a request whose prompt plus output limit exceeds the model's
   * context; agents ask for up to 16,000 output tokens by default.
   */
  maxOutputTokens?: number;
  /** Per-request timeout (default 10 minutes). */
  timeoutMs?: number;
  /** Retries for 408/409/429/5xx and network errors (default 2). */
  maxRetries?: number;
  /** Extra headers (e.g. OpenRouter's `HTTP-Referer`). */
  headers?: Record<string, string>;
  /** Injected for tests. */
  fetch?: typeof fetch;
  /** One-off warnings worth showing the user. (A model without a price is reported by the runtime.) */
  onNotice?: (message: string) => void;
}

/** Model ids routed here: `openai:<model>` (the prefix is stripped before sending). */
export const OPENAI_PREFIX = "openai:";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/** Token counts from the server: finite and not negative (a negative count would book negative spend). */
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Options from the environment. `FORGE_OPENAI_BASE_URL` / `FORGE_OPENAI_API_KEY`
 * win over the standard `OPENAI_BASE_URL` / `OPENAI_API_KEY`: the Codex CLI
 * reads the standard names too, so pointing forge at a local server through
 * them would also send Codex agents there. `FORGE_OPENAI_MAX_TOKENS_PARAM`
 * and `FORGE_OPENAI_MAX_OUTPUT_TOKENS` set the matching options.
 */
export function openAIOptionsFromEnv(env: NodeJS.ProcessEnv): OpenAICompatibleOptions {
  const o: OpenAICompatibleOptions = {};
  const pick = (...names: string[]) => names.map((n) => env[n]?.trim()).find((v) => v);
  const base = pick("FORGE_OPENAI_BASE_URL", "OPENAI_BASE_URL");
  if (base) o.baseUrl = base;
  const key = pick("FORGE_OPENAI_API_KEY", "OPENAI_API_KEY");
  if (key) o.apiKey = key;
  const param = pick("FORGE_OPENAI_MAX_TOKENS_PARAM");
  if (param === "max_tokens" || param === "max_completion_tokens") o.maxTokensParam = param;
  const cap = Number(pick("FORGE_OPENAI_MAX_OUTPUT_TOKENS"));
  if (Number.isInteger(cap) && cap > 0) o.maxOutputTokens = cap;
  return o;
}

/**
 * Check an API root and return it without trailing slashes. Messages never
 * repeat credentials a URL might carry.
 */
export function validateOpenAIBaseUrl(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ValidationError(`invalid OpenAI-compatible base URL "${trimmed.replace(/\/\/[^/@]*@/, "//…@")}" (expected e.g. http://localhost:11434/v1)`);
  }
  if (url.username || url.password) throw new ValidationError("the OpenAI-compatible base URL contains credentials: put the key in FORGE_OPENAI_API_KEY / OPENAI_API_KEY instead");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError(`OpenAI-compatible base URL must start with http:// or https:// (got ${url.protocol})`);
  return trimmed;
}

/** api.openai.com, its regional hosts (eu.api.openai.com) and Azure OpenAI. */
export function isOpenAIHost(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname;
  return host === "api.openai.com" || host.endsWith(".api.openai.com") || host.endsWith(".openai.azure.com");
}

/** OpenAI models that take `reasoning_effort` (GPT-5 family, o-series), not chat-tuned ones. */
const REASONING_MODEL = /^(?:gpt-5|o\d)(?![\w.-]*chat)/i;

/** The model id the server expects: `openai:gpt-5.4` → `gpt-5.4`. */
export function stripOpenAIPrefix(model: string): string {
  return (model.startsWith(OPENAI_PREFIX) ? model.slice(OPENAI_PREFIX.length) : model).trim();
}

/** Chat Completions messages for a forge conversation (thinking and provider-specific blocks are dropped). */
export function toChatMessages(req: Pick<ModelRequest, "system" | "messages">): Json[] {
  const out: Json[] = [];
  const system = req.system.map((b) => b.text).join("\n\n").trim();
  if (system) out.push({ role: "system", content: system });
  for (const m of req.messages) out.push(...convert(m));
  return out;
}

function convert(m: Message): Json[] {
  if (m.role === "assistant") {
    const text = m.content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n");
    const calls = m.content.flatMap((b) =>
      b.type === "tool_use" ? [{ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }] : [],
    );
    if (!text && calls.length === 0) return [];
    return [{ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }];
  }
  // A user turn: tool results first (they must follow the assistant's tool calls), then any text.
  const out: Json[] = [];
  for (const b of m.content) {
    if (b.type === "tool_result") {
      const content = b.isError && !/^error/i.test(b.content) ? `Error: ${b.content}` : b.content;
      out.push({ role: "tool", tool_call_id: b.toolUseId, content });
    }
  }
  const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  if (text) out.push({ role: "user", content: text });
  return out;
}

function toolUse(id: string | undefined, name: string, args: string): ContentBlock {
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = args.trim() ? JSON.parse(args) : {};
    input = isObj(parsed) ? parsed : { _invalidArguments: args.slice(0, 2000) };
  } catch {
    // Handed to the tool as-is: its input validation reports the problem to the model.
    input = { _invalidArguments: args.slice(0, 2000) };
  }
  return { type: "tool_use", id: id || newId("call"), name, input };
}

function stopReasonOf(finish: string | undefined, hasToolCalls: boolean): StopReason {
  // Cut off by the output limit: tool calls in the reply may be incomplete, and the
  // runtime only refuses to run them when it sees max_tokens.
  if (finish === "length") return "max_tokens";
  if (finish === "content_filter") return "refusal";
  if (hasToolCalls || finish === "tool_calls" || finish === "function_call") return "tool_use";
  return "end_turn";
}

function usageOf(u: unknown): Usage | undefined {
  if (!isObj(u)) return undefined;
  const prompt = num(u["prompt_tokens"]);
  const details = isObj(u["prompt_tokens_details"]) ? u["prompt_tokens_details"] : {};
  const cached = Math.min(prompt, num(details["cached_tokens"]));
  return { inputTokens: prompt - cached, outputTokens: num(u["completion_tokens"]), cacheReadTokens: cached, cacheWriteTokens: 0 };
}

/** Usage when the server reports none (some local servers): estimated like the offline provider does. */
function estimatedUsage(req: ModelRequest, content: ContentBlock[]): Usage {
  return { inputTokens: estimatePrompt(req).total, outputTokens: content.reduce((n, b) => n + estimateBlockTokens(b), 0), cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/** 408, 409, 429 and server errors, except "not implemented" ones a retry cannot fix. */
const retryable = (status: number) => status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599 && status !== 501 && status !== 505);

/** An error message from an API error body: OpenAI's `{error: {message}}`, or `{error: "…"}`. */
function apiErrorMessage(j: unknown): string | undefined {
  if (!isObj(j)) return undefined;
  const e = j["error"];
  if (isObj(e)) return str(e["message"]) ?? JSON.stringify(e).slice(0, 300);
  return str(e) ?? str(j["message"]);
}

/** Streamed tool-call fragments, assembled into calls. */
class ToolCallAssembler {
  private readonly calls: { id?: string; name: string; args: string }[] = [];
  private readonly slotOf = new Map<number, number>();

  add(fragment: Json): void {
    const fn = isObj(fragment["function"]) ? fragment["function"] : {};
    const id = str(fragment["id"]);
    const index = typeof fragment["index"] === "number" ? fragment["index"] : undefined;
    let slot = index !== undefined ? this.slotOf.get(index) : this.calls.length > 0 ? this.calls.length - 1 : undefined;
    // A different id at a known position starts a new call (some servers send every call at index 0).
    const current = slot !== undefined ? this.calls[slot] : undefined;
    if (current && id && current.id && id !== current.id) slot = undefined;
    if (slot === undefined) {
      this.calls.push({ name: "", args: "" });
      slot = this.calls.length - 1;
    }
    if (index !== undefined) this.slotOf.set(index, slot);
    const call = this.calls[slot] as { id?: string; name: string; args: string };
    if (id) call.id = id;
    call.name += str(fn["name"]) ?? "";
    call.args += str(fn["arguments"]) ?? "";
  }

  blocks(): ContentBlock[] {
    return this.calls.filter((c) => c.name).map((c) => toolUse(c.id, c.name, c.args));
  }
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;
  readonly baseUrl: string;
  private readonly opts: OpenAICompatibleOptions;
  constructor(opts: OpenAICompatibleOptions = {}) {
    this.baseUrl = validateOpenAIBaseUrl(opts.baseUrl ?? "https://api.openai.com/v1");
    // A key with whitespace inside cannot be a header value; fetch's error would quote it.
    if (opts.apiKey !== undefined && /[\s\u0000-\u001f\u007f]/.test(opts.apiKey)) {
      throw new ValidationError("the OpenAI API key contains spaces or line breaks: check FORGE_OPENAI_API_KEY / OPENAI_API_KEY");
    }
    this.name = opts.name ?? "openai";
    this.opts = opts;
  }

  private get isOpenAI(): boolean {
    return isOpenAIHost(this.baseUrl);
  }

  /** Never let the key into an error message (some servers echo it back). */
  private redact(text: string): string {
    const key = this.opts.apiKey;
    return key && key.length >= 8 ? text.split(key).join("[redacted]") : text;
  }

  private fail(message: string): never {
    throw new ForgeError("provider_error", this.redact(`${this.name}: ${message}`));
  }

  /** The JSON body for one request. */
  requestBody(req: ModelRequest, stream: boolean): Json {
    const model = stripOpenAIPrefix(req.model);
    const maxParam = this.opts.maxTokensParam ?? (this.isOpenAI ? "max_completion_tokens" : "max_tokens");
    const limit = this.opts.maxOutputTokens ? Math.min(req.maxTokens, this.opts.maxOutputTokens) : req.maxTokens;
    const body: Json = { model, messages: toChatMessages(req), [maxParam]: limit };
    if (req.tools?.length) {
      body["tools"] = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.stopSequences?.length) body["stop"] = req.stopSequences.slice(0, 4);
    // Only OpenAI's reasoning models take it; others (and other servers) may reject the field.
    const effort = req.effort ? this.effortFor(model, req.effort) : null;
    if (effort) body["reasoning_effort"] = effort;
    if (stream) {
      body["stream"] = true;
      body["stream_options"] = { include_usage: true };
    }
    return body;
  }

  async complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    if (this.isOpenAI && !this.opts.apiKey) {
      throw new ValidationError("OPENAI_API_KEY is not set (for a local OpenAI-compatible server set FORGE_OPENAI_BASE_URL, e.g. http://localhost:11434/v1 for Ollama)");
    }
    const stream = Boolean(opts?.onText);
    const started = Date.now();
    const timeoutMs = this.opts.timeoutMs ?? 600_000;
    const { res, timeout } = await this.post(req, this.requestBody(req, stream), timeoutMs);
    let out: Omit<ModelResponse, "latencyMs">;
    try {
      // A server that ignores stream: true answers with one JSON body.
      const json = !stream || /application\/json/i.test(res.headers.get("content-type") ?? "");
      out = json ? this.readJson(await this.parseBody(res), req) : await this.readStream(res, req, opts?.onText);
      if (json && stream) {
        // Asked to stream but answered in one piece: hand the text over in one piece.
        const whole = out.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        if (whole) opts?.onText?.(whole);
      }
    } catch (err) {
      if (req.signal?.aborted) throw err;
      if (timeout.aborted) this.fail(`no complete reply from ${this.baseUrl} within ${Math.round(timeoutMs / 1000)}s`);
      throw err;
    }
    // A model without a price is reported by the runtime (once per model, for every provider).
    return {
      ...out,
      latencyMs: Date.now() - started,
      ...(req.effort ? { effortSent: this.effortFor(stripOpenAIPrefix(req.model), req.effort) } : {}),
    };
  }

  /**
   * The `reasoning_effort` OpenAI gets for a level: OpenAI's reasoning models take low, medium and
   * high (forge's xhigh and max are sent as high); other models and other servers get none.
   */
  effortFor(model: string, effort: Effort): string | null {
    if (!this.isOpenAI || !REASONING_MODEL.test(model)) return null;
    return effort === "xhigh" || effort === "max" ? "high" : effort;
  }

  describeModel(model: string): ModelRoute {
    const id = stripOpenAIPrefix(model);
    const reasoning = this.isOpenAI && REASONING_MODEL.test(id);
    return {
      backend: "openai",
      label: this.isOpenAI ? "OpenAI API" : `OpenAI-compatible server (${this.name})`,
      model: id,
      known: getPricing(id)?.vendor === "openai",
      efforts: effortTable((e) => this.effortFor(id, e)),
      effortNote: reasoning
        ? "OpenAI reasoning models take low, medium and high: xhigh and max are sent as high"
        : this.isOpenAI
          ? `${id} is not one of OpenAI's reasoning models: no effort is sent`
          : "an OpenAI-compatible server other than OpenAI: no effort is sent",
    };
  }

  private async parseBody(res: Response): Promise<unknown> {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return this.fail(`response is not JSON: ${text.slice(0, 200)}`);
    }
  }

  private async post(req: ModelRequest, body: Json, timeoutMs: number): Promise<{ res: Response; timeout: AbortSignal }> {
    const doFetch = this.opts.fetch ?? fetch;
    const headers: Record<string, string> = { "content-type": "application/json", ...this.opts.headers };
    if (this.opts.apiKey) headers["authorization"] = `Bearer ${this.opts.apiKey}`;
    const retries = this.opts.maxRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await doFetch(`${this.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal });
      } catch (err) {
        if (req.signal?.aborted) throw err;
        // Only connection-level failures are worth another try; anything else (a bad header) will fail again.
        const network = err instanceof TypeError && /fetch failed/i.test(err.message);
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        const why = timeout.aborted ? "timed out" : `${(err as Error).message}${cause?.code ? ` (${cause.code})` : cause?.message ? ` (${cause.message})` : ""}`;
        if (network && !timeout.aborted && attempt < retries) {
          await this.backoff(attempt, undefined, req.signal);
          continue;
        }
        this.fail(`request to ${this.baseUrl} failed: ${why}`);
      }
      if (res.ok) return { res, timeout };
      const text = await res.text().catch(() => "");
      if (retryable(res.status) && attempt < retries) {
        await this.backoff(attempt, res.headers.get("retry-after"), req.signal);
        continue;
      }
      let message = text.slice(0, 500);
      try {
        message = apiErrorMessage(JSON.parse(text)) ?? message;
      } catch {
        // not JSON: keep the text
      }
      this.fail(`HTTP ${res.status}${message ? `: ${message}` : ""}`);
    }
  }

  private async backoff(attempt: number, retryAfter: string | null | undefined, signal?: AbortSignal): Promise<void> {
    const abortError = () => (signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    if (signal?.aborted) throw abortError();
    const header = retryAfter ? Number(retryAfter) : NaN;
    const ms = Number.isFinite(header) && header >= 0 ? Math.min(header * 1000, 20_000) : Math.min(500 * 2 ** attempt, 8_000);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(abortError());
      };
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private readJson(json: unknown, req: ModelRequest): Omit<ModelResponse, "latencyMs"> {
    if (!isObj(json)) this.fail("response is not a JSON object");
    const choice = Array.isArray(json["choices"]) && isObj(json["choices"][0]) ? json["choices"][0] : undefined;
    if (!choice) this.fail(apiErrorMessage(json) ? `error: ${apiErrorMessage(json)}` : "response has no choices");
    const msg = isObj(choice["message"]) ? choice["message"] : {};
    const content: ContentBlock[] = [];
    const text = str(msg["content"]);
    if (text) content.push({ type: "text", text });
    const calls = new ToolCallAssembler();
    for (const c of Array.isArray(msg["tool_calls"]) ? msg["tool_calls"].filter(isObj) : []) calls.add(c);
    content.push(...calls.blocks());
    const hasCalls = content.some((b) => b.type === "tool_use");
    const reported = str(json["model"]);
    return {
      id: str(json["id"]) ?? newId("msg"),
      model: reported ?? stripOpenAIPrefix(req.model),
      ...(reported ? { reportedModel: reported } : {}),
      content,
      stopReason: stopReasonOf(str(choice["finish_reason"]), hasCalls),
      usage: usageOf(json["usage"]) ?? estimatedUsage(req, content),
    };
  }

  private async readStream(res: Response, req: ModelRequest, onText?: (d: string) => void): Promise<Omit<ModelResponse, "latencyMs">> {
    if (!res.body) this.fail("empty streaming response");
    let text = "";
    let id: string | undefined;
    let model: string | undefined;
    let finish: string | undefined;
    let done = false;
    let usage: Usage | undefined;
    const calls = new ToolCallAssembler();

    const handle = (data: string, event: string | undefined) => {
      if (data === "[DONE]") {
        done = true;
        return;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        if (event === "error") this.fail(`stream error: ${data.slice(0, 300)}`);
        return;
      }
      if (event === "error" || (isObj(chunk) && chunk["error"] !== undefined)) this.fail(`stream error: ${apiErrorMessage(chunk) ?? data.slice(0, 300)}`);
      if (!isObj(chunk)) return;
      id ??= str(chunk["id"]);
      model ??= str(chunk["model"]);
      usage = usageOf(chunk["usage"]) ?? usage;
      const choice = Array.isArray(chunk["choices"]) && isObj(chunk["choices"][0]) ? chunk["choices"][0] : undefined;
      if (!choice) return;
      finish = str(choice["finish_reason"]) ?? finish;
      const delta = isObj(choice["delta"]) ? choice["delta"] : {};
      const piece = str(delta["content"]);
      if (piece) {
        text += piece;
        onText?.(piece);
      }
      for (const tc of Array.isArray(delta["tool_calls"]) ? delta["tool_calls"].filter(isObj) : []) calls.add(tc);
    };

    // Server-sent events: `data:` lines (several make one event), a blank line
    // ends the event. llama.cpp's server reports failures as an `error:` line.
    const decoder = new TextDecoder();
    let buf = "";
    let data: string[] = [];
    let event: string | undefined;
    const dispatch = () => {
      if (data.length) handle(data.join("\n"), event);
      data = [];
      event = undefined;
    };
    const line = (raw: string) => {
      const l = raw.replace(/\r$/, "");
      if (l === "") return dispatch();
      if (l.startsWith(":")) return; // comment / keep-alive
      const colon = l.indexOf(":");
      const field = colon < 0 ? l : l.slice(0, colon);
      const value = colon < 0 ? "" : l.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "error") handle(value, "error");
    };
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    buf += decoder.decode();
    if (buf) line(buf);
    dispatch();
    // A stream that stops without a finish reason or [DONE] was cut off: not a complete reply.
    if (!finish && !done) this.fail("the stream ended before the reply was complete");

    const content: ContentBlock[] = [];
    if (text) content.push({ type: "text", text });
    content.push(...calls.blocks());
    const hasCalls = content.some((b) => b.type === "tool_use");
    return {
      id: id ?? newId("msg"),
      model: model ?? stripOpenAIPrefix(req.model),
      ...(model ? { reportedModel: model } : {}),
      content,
      stopReason: stopReasonOf(finish, hasCalls),
      usage: usage ?? estimatedUsage(req, content),
    };
  }
}
