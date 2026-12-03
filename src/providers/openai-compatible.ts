import { ForgeError, ValidationError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import type { ContentBlock, Message, ModelRequest, ModelResponse, StopReason, Usage } from "../core/types.js";
import { getPricing } from "../pricing/models.js";
import { estimateBlockTokens, estimatePrompt } from "../tokens/estimate.js";
import type { CompleteOptions, ModelProvider } from "./provider.js";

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
   * Default: the former for api.openai.com, the latter elsewhere.
   */
  maxTokensParam?: "max_completion_tokens" | "max_tokens";
  /** Per-request timeout (default 10 minutes). */
  timeoutMs?: number;
  /** Retries for 408/409/429/5xx and network errors (default 2). */
  maxRetries?: number;
  /** Extra headers (e.g. OpenRouter's `HTTP-Referer`). */
  headers?: Record<string, string>;
  /** Injected for tests. */
  fetch?: typeof fetch;
  /** Told once per model that has no price (its calls are recorded as $0). */
  onNotice?: (message: string) => void;
}

/** Model ids routed here: `openai:<model>` (the prefix is stripped before sending). */
export const OPENAI_PREFIX = "openai:";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Options from the standard environment variables: `OPENAI_BASE_URL`, `OPENAI_API_KEY`. */
export function openAIOptionsFromEnv(env: NodeJS.ProcessEnv): OpenAICompatibleOptions {
  const o: OpenAICompatibleOptions = {};
  const base = env["OPENAI_BASE_URL"]?.trim();
  if (base) o.baseUrl = base;
  const key = env["OPENAI_API_KEY"]?.trim();
  if (key) o.apiKey = key;
  return o;
}

/** The model id the server expects: `openai:gpt-5.4` → `gpt-5.4`. */
export function stripOpenAIPrefix(model: string): string {
  return model.startsWith(OPENAI_PREFIX) ? model.slice(OPENAI_PREFIX.length) : model;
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
    const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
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
  if (hasToolCalls || finish === "tool_calls" || finish === "function_call") return "tool_use";
  if (finish === "length") return "max_tokens";
  if (finish === "content_filter") return "refusal";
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

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;
  readonly baseUrl: string;
  private readonly opts: OpenAICompatibleOptions;
  private readonly noticed = new Set<string>();

  constructor(opts: OpenAICompatibleOptions = {}) {
    const base = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    let url: URL;
    try {
      url = new URL(base);
    } catch {
      throw new ValidationError(`invalid OpenAI-compatible base URL: ${base}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError(`OpenAI-compatible base URL must be http(s): ${base}`);
    if (url.username || url.password) throw new ValidationError("put the API key in OPENAI_API_KEY, not in the base URL");
    this.baseUrl = base;
    this.name = opts.name ?? "openai";
    this.opts = opts;
  }

  private get isOpenAI(): boolean {
    return new URL(this.baseUrl).hostname === "api.openai.com";
  }

  /** The JSON body for one request (exported for tests through `requestBody`). */
  requestBody(req: ModelRequest, stream: boolean): Json {
    const maxParam = this.opts.maxTokensParam ?? (this.isOpenAI ? "max_completion_tokens" : "max_tokens");
    const body: Json = { model: stripOpenAIPrefix(req.model), messages: toChatMessages(req), [maxParam]: req.maxTokens };
    if (req.tools?.length) {
      body["tools"] = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (req.stopSequences?.length) body["stop"] = req.stopSequences.slice(0, 4);
    // Only OpenAI's reasoning models are known to take it; other servers may reject unknown fields.
    if (req.effort && this.isOpenAI) body["reasoning_effort"] = req.effort === "xhigh" || req.effort === "max" ? "high" : req.effort;
    if (stream) {
      body["stream"] = true;
      body["stream_options"] = { include_usage: true };
    }
    return body;
  }

  async complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    if (this.isOpenAI && !this.opts.apiKey) {
      throw new ValidationError("OPENAI_API_KEY is not set (for a local OpenAI-compatible server set OPENAI_BASE_URL, e.g. http://localhost:11434/v1 for Ollama)");
    }
    const stream = Boolean(opts?.onText);
    const started = Date.now();
    const res = await this.post(req, this.requestBody(req, stream));
    let out: Omit<ModelResponse, "latencyMs">;
    if (stream) out = await this.readStream(res, req, opts?.onText);
    else {
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ForgeError("provider_error", `${this.name}: response is not JSON: ${text.slice(0, 200)}`);
      }
      out = this.readJson(json, req);
    }
    if (!getPricing(out.model) && !this.noticed.has(out.model)) {
      this.noticed.add(out.model);
      this.opts.onNotice?.(
        `${this.name}: "${out.model}" has no price in forge's table or .forge/pricing.json, so its calls are recorded as $0 ` +
          `and USD budgets do not limit them. Add its price to .forge/pricing.json (0 for a free local model) or use token budgets.`,
      );
    }
    return { ...out, latencyMs: Date.now() - started };
  }

  private async post(req: ModelRequest, body: Json): Promise<Response> {
    const doFetch = this.opts.fetch ?? fetch;
    const headers: Record<string, string> = { "content-type": "application/json", ...this.opts.headers };
    if (this.opts.apiKey) headers["authorization"] = `Bearer ${this.opts.apiKey}`;
    const retries = this.opts.maxRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 600_000);
      const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await doFetch(`${this.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal });
      } catch (err) {
        if (req.signal?.aborted) throw err;
        if (attempt < retries && !timeout.aborted) {
          await this.backoff(attempt, undefined, req.signal);
          continue;
        }
        throw new ForgeError("provider_error", `${this.name}: request to ${this.baseUrl} failed: ${timeout.aborted ? "timed out" : (err as Error).message}`);
      }
      if (res.ok) return res;
      const text = await res.text().catch(() => "");
      if (RETRY_STATUS.has(res.status) && attempt < retries) {
        await this.backoff(attempt, res.headers.get("retry-after"), req.signal);
        continue;
      }
      let message = text.slice(0, 500);
      try {
        const j: unknown = JSON.parse(text);
        if (isObj(j) && isObj(j["error"]) && typeof j["error"]["message"] === "string") message = j["error"]["message"];
        else if (isObj(j) && typeof j["error"] === "string") message = j["error"];
      } catch {
        // not JSON: keep the text
      }
      throw new ForgeError("provider_error", `${this.name}: HTTP ${res.status}${message ? `: ${message}` : ""}`);
    }
  }

  private async backoff(attempt: number, retryAfter: string | null | undefined, signal?: AbortSignal): Promise<void> {
    const header = retryAfter ? Number(retryAfter) : NaN;
    const ms = Number.isFinite(header) && header >= 0 ? Math.min(header * 1000, 20_000) : Math.min(500 * 2 ** attempt, 8_000);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        },
        { once: true },
      );
    });
  }

  private readJson(json: unknown, req: ModelRequest): Omit<ModelResponse, "latencyMs"> {
    if (!isObj(json)) throw new ForgeError("provider_error", `${this.name}: response is not a JSON object`);
    const choice = Array.isArray(json["choices"]) && isObj(json["choices"][0]) ? json["choices"][0] : undefined;
    if (!choice) throw new ForgeError("provider_error", `${this.name}: response has no choices`);
    const msg = isObj(choice["message"]) ? choice["message"] : {};
    const content: ContentBlock[] = [];
    const text = str(msg["content"]);
    if (text) content.push({ type: "text", text });
    const calls = Array.isArray(msg["tool_calls"]) ? msg["tool_calls"].filter(isObj) : [];
    for (const c of calls) {
      const fn = isObj(c["function"]) ? c["function"] : {};
      const name = str(fn["name"]);
      if (name) content.push(toolUse(str(c["id"]), name, str(fn["arguments"]) ?? ""));
    }
    const hasCalls = content.some((b) => b.type === "tool_use");
    return {
      id: str(json["id"]) ?? newId("msg"),
      model: str(json["model"]) ?? stripOpenAIPrefix(req.model),
      content,
      stopReason: stopReasonOf(str(choice["finish_reason"]), hasCalls),
      usage: usageOf(json["usage"]) ?? estimatedUsage(req, content),
    };
  }

  private async readStream(res: Response, req: ModelRequest, onText?: (d: string) => void): Promise<Omit<ModelResponse, "latencyMs">> {
    if (!res.body) throw new ForgeError("provider_error", `${this.name}: empty streaming response`);
    let text = "";
    let id: string | undefined;
    let model: string | undefined;
    let finish: string | undefined;
    let usage: Usage | undefined;
    const calls = new Map<number, { id?: string; name: string; args: string }>();
    const decoder = new TextDecoder();
    let buf = "";
    const handle = (data: string) => {
      if (data === "[DONE]") return;
      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      if (!isObj(chunk)) return;
      if (isObj(chunk["error"])) throw new ForgeError("provider_error", `${this.name}: ${str(chunk["error"]["message"]) ?? "stream error"}`);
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
      for (const tc of Array.isArray(delta["tool_calls"]) ? delta["tool_calls"].filter(isObj) : []) {
        const index = typeof tc["index"] === "number" ? tc["index"] : calls.size;
        const fn = isObj(tc["function"]) ? tc["function"] : {};
        const cur = calls.get(index) ?? { name: "", args: "" };
        const callId = str(tc["id"]);
        if (callId) cur.id = callId;
        cur.name += str(fn["name"]) ?? "";
        cur.args += str(fn["arguments"]) ?? "";
        calls.set(index, cur);
      }
    };
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) handle(line.slice(5).trim());
      }
    }
    if (buf.startsWith("data:")) handle(buf.slice(5).trim());
    const content: ContentBlock[] = [];
    if (text) content.push({ type: "text", text });
    for (const [, c] of [...calls].sort((a, b) => a[0] - b[0])) if (c.name) content.push(toolUse(c.id, c.name, c.args));
    const hasCalls = content.some((b) => b.type === "tool_use");
    return {
      id: id ?? newId("msg"),
      model: model ?? stripOpenAIPrefix(req.model),
      content,
      stopReason: stopReasonOf(finish, hasCalls),
      usage: usage ?? estimatedUsage(req, content),
    };
  }
}
