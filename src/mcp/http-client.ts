import { errorMessage } from "../core/errors.js";
import type { McpClientOptions, McpClientState } from "./client.js";
import { DEFAULT_MCP_REQUEST_TIMEOUT_MS } from "./client.js";
import { parseMcpContent } from "./content.js";
import { McpConnectionError, McpError, McpRpcError, McpTimeoutError } from "./errors.js";
import { isRecord, MCP_PROTOCOL_VERSION, MCP_SUPPORTED_PROTOCOL_VERSIONS } from "./jsonrpc.js";
import type { McpCallToolResult, McpHttpServerConfig, McpImplementation, McpNotification, McpRequestOptions, McpTool } from "./types.js";

/** JSON-RPC "method not found". */
const METHOD_NOT_FOUND = -32601;
const MAX_LIST_PAGES = 1_000;

export interface McpHttpClientOptions extends McpClientOptions {
  /** Injected for tests. */
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;

/**
 * MCP client for the Streamable HTTP transport (protocol 2025-03-26 and
 * later): every message is a POST to the server's URL; a response comes back
 * as JSON or as a short server-sent-event stream (with any notifications the
 * server sends along the way). The session id from `initialize` is sent on
 * every later request and the session is ended with DELETE on close. When the
 * server answers HTTP 404 for the session (it restarted, or expired it), a new
 * session is started and the request is sent once more, as the spec requires
 * (the server did not run it). The older HTTP+SSE transport (2024-11-05) and
 * server-initiated streams (GET) are not used: forge only needs tools/list and
 * tools/call.
 */
export class McpHttpClient {
  readonly config: McpHttpServerConfig;
  private readonly opts: McpHttpClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly handlers = new Set<(n: McpNotification) => void>();
  private stateValue: McpClientState = "idle";
  private connectPromise: Promise<void> | undefined;
  private sessionId: string | undefined;
  private nextId = 1;
  private serverInfoValue: McpImplementation | undefined;
  private capabilitiesValue: Record<string, unknown> | undefined;
  private protocolVersionValue: string | undefined;
  private instructionsValue: string | undefined;
  private readonly inflight = new Set<AbortController>();
  /** A new session being started after the server ended ours (shared by every request that saw it end). */
  private renewing: Promise<void> | undefined;

  constructor(config: McpHttpServerConfig, opts: McpHttpClientOptions = {}) {
    this.config = { ...config, ...(config.headers ? { headers: { ...config.headers } } : {}) };
    this.opts = opts;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
    if (opts.onNotification) this.handlers.add(opts.onNotification);
  }

  get name(): string {
    return this.config.name;
  }
  get state(): McpClientState {
    return this.stateValue;
  }
  get serverInfo(): McpImplementation | undefined {
    return this.serverInfoValue;
  }
  get capabilities(): Record<string, unknown> | undefined {
    return this.capabilitiesValue;
  }
  get protocolVersion(): string | undefined {
    return this.protocolVersionValue;
  }
  get instructions(): string | undefined {
    return this.instructionsValue;
  }

  onNotification(handler: (notification: McpNotification) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  connect(): Promise<void> {
    if (this.stateValue === "closed") return Promise.reject(this.closedError("connect"));
    this.connectPromise ??= this.doConnect();
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.stateValue = "connecting";
    try {
      const clientInfo = { name: this.opts.clientName ?? "agent-forge", version: this.opts.clientVersion ?? "0.1.0" };
      const result = await this.exchange("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo }, {});
      if (!isRecord(result)) throw this.protocolError("sent an invalid initialize result (not an object)");
      const version = result["protocolVersion"];
      if (typeof version !== "string" || !MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        throw this.protocolError(`requires unsupported protocol version ${JSON.stringify(version)} (supported: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`);
      }
      this.protocolVersionValue = version;
      this.capabilitiesValue = isRecord(result["capabilities"]) ? result["capabilities"] : {};
      const info = result["serverInfo"];
      this.serverInfoValue = isRecord(info) && typeof info["name"] === "string" ? { name: info["name"], version: typeof info["version"] === "string" ? info["version"] : "" } : { name: this.name, version: "" };
      if (typeof result["instructions"] === "string") this.instructionsValue = result["instructions"];
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, AbortSignal.timeout(this.timeoutOf({})));
      // close() while the handshake finished: stay closed (read through the getter: an await
      // above may have changed the state, which TypeScript's narrowing does not see).
      if (this.state === "closed") throw this.closedError("connect");
      this.stateValue = "connected";
    } catch (err) {
      this.stateValue = "closed";
      throw err instanceof McpError ? err : new McpConnectionError(this.name, `could not connect to MCP server "${this.name}" at ${this.config.url}: ${errorMessage(err)}`, "", { cause: err });
    }
  }

  /** List every tool, following `nextCursor` pagination. */
  async listTools(opts: McpRequestOptions = {}): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      let result: unknown;
      try {
        result = await this.request("tools/list", cursor === undefined ? undefined : { cursor }, opts);
      } catch (err) {
        if (page === 0 && err instanceof McpRpcError && err.rpcCode === METHOD_NOT_FOUND) return [];
        throw err;
      }
      if (!isRecord(result) || !Array.isArray(result["tools"])) throw this.protocolError("sent an invalid tools/list result");
      for (const raw of result["tools"]) {
        if (!isRecord(raw) || typeof raw["name"] !== "string" || !raw["name"].trim()) continue;
        const tool: McpTool = { name: raw["name"], inputSchema: isRecord(raw["inputSchema"]) ? raw["inputSchema"] : { type: "object", properties: {} } };
        if (typeof raw["title"] === "string") tool.title = raw["title"];
        if (typeof raw["description"] === "string") tool.description = raw["description"];
        if (isRecord(raw["outputSchema"])) tool.outputSchema = raw["outputSchema"];
        if (isRecord(raw["annotations"])) tool.annotations = raw["annotations"];
        tools.push(tool);
      }
      const next = result["nextCursor"];
      if (typeof next !== "string" || next === "" || seen.has(next)) return tools;
      seen.add(next);
      cursor = next;
    }
    return tools;
  }

  /** Call a tool. Tool-level failures come back as `isError: true`; protocol errors throw. */
  async callTool(name: string, args: Record<string, unknown> = {}, opts: McpRequestOptions = {}): Promise<McpCallToolResult> {
    const result = await this.request("tools/call", { name, arguments: args }, opts);
    if (!isRecord(result)) throw this.protocolError(`sent an invalid tools/call result for "${name}"`);
    const raw = result["content"];
    const out: McpCallToolResult = { content: Array.isArray(raw) ? raw.map(parseMcpContent) : [], isError: result["isError"] === true };
    if (result["structuredContent"] !== undefined) out.structuredContent = result["structuredContent"];
    return out;
  }

  /** Send a request once connected; resolves with its raw `result`. */
  async request(method: string, params?: Record<string, unknown>, opts: McpRequestOptions = {}): Promise<unknown> {
    if (this.stateValue === "connecting") await this.untilAborted(this.renewing ?? this.connectPromise, method, opts.signal);
    if (this.stateValue !== "connected") throw this.closedError(method);
    try {
      return await this.exchange(method, params, opts);
    } catch (err) {
      if (!(err instanceof SessionEndedError)) throw err;
      await this.untilAborted(this.renewSession(err.session), method, opts.signal);
      if (this.stateValue !== "connected") throw this.closedError(method);
      return this.exchange(method, params, opts);
    }
  }

  /** Wait for a step other requests share (a new session), but not past the caller's abort. */
  private untilAborted(step: Promise<void> | undefined, method: string, signal: AbortSignal | undefined): Promise<void> {
    if (!step) return Promise.resolve();
    if (!signal) return step;
    if (signal.aborted) return Promise.reject(this.abortError(method));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(this.abortError(method));
      signal.addEventListener("abort", onAbort, { once: true });
      step.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  /** The server ended session `ended`: start a new one (once, however many requests saw it end). */
  private renewSession(ended: string): Promise<void> {
    if (this.renewing) return this.renewing;
    if (this.sessionId !== ended || this.stateValue !== "connected") return Promise.resolve(); // renewed already, or closed
    this.sessionId = undefined;
    this.protocolVersionValue = undefined;
    this.opts.onLog?.("info", "the server ended the session (HTTP 404); starting a new one");
    const renewing = this.doConnect().finally(() => {
      if (this.renewing === renewing) this.renewing = undefined;
    });
    // Shared by every request that saw the session end; if all of them stopped waiting (aborted),
    // a failure must not go unhandled (it would end the process). Waiters still get it.
    renewing.catch(() => undefined);
    this.renewing = renewing;
    return renewing;
  }

  /** End the session (DELETE, best effort) and refuse further requests. */
  async close(): Promise<void> {
    if (this.stateValue === "closed" && !this.sessionId) return;
    this.stateValue = "closed";
    for (const c of this.inflight) c.abort(new Error("client closed"));
    const session = this.sessionId;
    this.sessionId = undefined;
    if (!session) return;
    try {
      const res = await (this.opts.fetch ?? fetch)(this.config.url, { method: "DELETE", headers: this.headers(session), signal: AbortSignal.timeout(2_000) });
      await res.body?.cancel().catch(() => undefined);
    } catch {
      // the server may already be gone; the session ends on its side eventually
    }
  }

  private timeoutOf(opts: McpRequestOptions): number {
    return opts.timeoutMs ?? this.requestTimeoutMs;
  }

  private headers(session = this.sessionId): Record<string, string> {
    return {
      ...this.config.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.protocolVersionValue ? { "mcp-protocol-version": this.protocolVersionValue } : {}),
      ...(session ? { "mcp-session-id": session } : {}),
    };
  }

  /** POST one request and wait for its response (JSON or SSE). */
  private async exchange(method: string, params: Record<string, unknown> | undefined, opts: McpRequestOptions): Promise<unknown> {
    if (opts.signal?.aborted) throw this.abortError(method);
    const id = this.nextId++;
    const timeoutMs = this.timeoutOf(opts);
    const ctrl = new AbortController();
    this.inflight.add(ctrl);
    const timer = timeoutMs > 0 && Number.isFinite(timeoutMs) ? setTimeout(() => ctrl.abort(new McpTimeoutError(this.name, method, timeoutMs)), timeoutMs) : undefined;
    const onAbort = () => ctrl.abort(this.abortError(method));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await this.post(params ? { jsonrpc: "2.0", id, method, params } : { jsonrpc: "2.0", id, method }, ctrl.signal, method === "initialize");
      return await this.responseFor(res, id, method, ctrl.signal);
    } catch (err) {
      const reason: unknown = ctrl.signal.reason;
      if (ctrl.signal.aborted && reason instanceof McpError) {
        // Tell the server to stop working on it (never for initialize).
        if (method !== "initialize" && this.stateValue === "connected") {
          this.post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: reason.message } }, AbortSignal.timeout(2_000)).catch(() => undefined);
        }
        throw reason;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      this.inflight.delete(ctrl);
    }
  }

  private async post(message: Json, signal: AbortSignal, initializing = false): Promise<Response> {
    // The session this message belongs to (another request may start a new one meanwhile).
    const session = this.sessionId;
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(this.config.url, { method: "POST", headers: this.headers(session), body: JSON.stringify(message), signal });
    } catch (err) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : err;
      const cause = (err as { cause?: { code?: string } }).cause;
      throw new McpConnectionError(this.name, `MCP server "${this.name}" (${this.config.url}) is unreachable: ${errorMessage(err)}${cause?.code ? ` (${cause.code})` : ""}`, "", { cause: err });
    }
    if (initializing) {
      const assigned = res.headers.get("mcp-session-id");
      if (assigned && /^[\x21-\x7e]{1,256}$/.test(assigned)) this.sessionId = assigned;
    }
    if (res.status === 202 || res.status === 204) {
      await res.body?.cancel().catch(() => undefined);
      return res;
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      if (res.status === 404 && !initializing && session) {
        throw new SessionEndedError(this.name, session);
      }
      const hint = res.status === 401 || res.status === 403 ? " — check the headers (e.g. Authorization) in the MCP config" : "";
      throw new McpConnectionError(this.name, `MCP server "${this.name}" answered HTTP ${res.status}${text ? `: ${text}` : ""}${hint}`);
    }
    return res;
  }

  /** Read the response to request `id` from a JSON body or an SSE stream; notifications on the way are dispatched. */
  private async responseFor(res: Response, id: number, method: string, signal: AbortSignal): Promise<unknown> {
    const type = res.headers.get("content-type") ?? "";
    if (/text\/event-stream/i.test(type)) {
      if (!res.body) throw this.protocolError(`sent an empty event stream for ${method}`);
      const decoder = new TextDecoder();
      let buf = "";
      let data: string[] = [];
      const reader = res.body.getReader();
      const onAbort = () => void reader.cancel().catch(() => undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            if (line === "") {
              const payload = data.join("\n");
              data = [];
              if (!payload) continue;
              const found = this.handleMessage(payload, id, method);
              if (found !== NOT_YET) {
                await reader.cancel().catch(() => undefined);
                return found.value;
              }
            } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (data.length) {
          const found = this.handleMessage(data.join("\n"), id, method);
          if (found !== NOT_YET) return found.value;
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      throw this.protocolError(`closed the event stream without answering ${method}`);
    }
    const text = await res.text();
    if (!text.trim()) throw this.protocolError(`sent an empty response to ${method}`);
    const found = this.handleMessage(text, id, method);
    if (found === NOT_YET) throw this.protocolError(`answered ${method} with something else`);
    return found.value;
  }

  /** One JSON-RPC message (or batch): our response, a notification, or a server request we decline. */
  private handleMessage(payload: string, id: number, method: string): { value: unknown } | typeof NOT_YET {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw this.protocolError(`sent invalid JSON for ${method}`);
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!isRecord(m)) continue;
      if (m["id"] === id && ("result" in m || "error" in m)) {
        const e = m["error"];
        if (isRecord(e)) throw new McpRpcError(this.name, method, typeof e["code"] === "number" ? e["code"] : -32603, typeof e["message"] === "string" ? e["message"] : "error", e["data"]);
        return { value: m["result"] };
      }
      if (typeof m["method"] === "string" && m["id"] === undefined) {
        const n: McpNotification = { method: m["method"], ...(isRecord(m["params"]) ? { params: m["params"] } : {}) };
        for (const h of this.handlers) {
          try {
            h(n);
          } catch (err) {
            this.opts.onLog?.("warn", `notification handler failed: ${errorMessage(err)}`);
          }
        }
      } else if (typeof m["method"] === "string" && m["id"] !== undefined) {
        // Server-to-client requests (sampling, elicitation, roots) are not offered by this client.
        this.post({ jsonrpc: "2.0", id: m["id"], error: { code: METHOD_NOT_FOUND, message: `agent-forge does not support ${m["method"]}` } }, AbortSignal.timeout(5_000)).catch(() => undefined);
      }
    }
    return NOT_YET;
  }

  private protocolError(message: string): McpError {
    return new McpError("mcp_protocol", this.name, `MCP server "${this.name}" ${message}`);
  }
  private closedError(method: string): McpError {
    return new McpConnectionError(this.name, `MCP client for "${this.name}" is not connected (${method})`);
  }
  private abortError(method: string): McpError {
    return new McpError("mcp_aborted", this.name, `MCP request ${method} to server "${this.name}" was aborted`);
  }
}

const NOT_YET = Symbol("not yet");

/** HTTP 404 for our session id: the server no longer knows the session (request() starts a new one). */
class SessionEndedError extends McpConnectionError {
  readonly session: string;
  constructor(server: string, session: string) {
    super(server, `MCP server "${server}" ended the session (HTTP 404)`);
    this.session = session;
  }
}
