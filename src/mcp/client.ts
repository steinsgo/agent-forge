import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mcpServerEnv } from "../core/env.js";
import { errorMessage } from "../core/errors.js";
import { parseMcpContent } from "./content.js";
import { McpConnectionError, McpError, McpRpcError, McpTimeoutError } from "./errors.js";
import {
  DEFAULT_MAX_LINE_CHARS,
  JSON_RPC_METHOD_NOT_FOUND,
  LineDecoder,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  classifyJsonRpc,
  encodeJsonRpc,
  isRecord,
  type JsonRpcId,
  type JsonRpcMessage,
} from "./jsonrpc.js";
import type {
  McpCallToolResult,
  McpImplementation,
  McpLogLevel,
  McpNotification,
  McpRequestOptions,
  McpStdioServerConfig,
  McpTool,
} from "./types.js";

export interface McpClientOptions {
  /** `clientInfo.name` sent in `initialize`. Default "agent-forge". */
  clientName?: string;
  /** `clientInfo.version` sent in `initialize`. Default "0.1.0". */
  clientVersion?: string;
  /** Timeout of every request, `initialize` included. Default 30000 ms; 0 disables. */
  requestTimeoutMs?: number;
  /** close(): wait this long for exit after closing stdin, and again after SIGTERM. Default 2000 ms. */
  closeTimeoutMs?: number;
  /** Characters of stderr kept (ring buffer) for error messages. Default 8192. */
  stderrLimit?: number;
  /** Longest accepted incoming message line. Default 32 Mi characters. */
  maxMessageChars?: number;
  /** Diagnostics: non-JSON stdout lines, unexpected messages, unexpected exits. */
  onLog?: (level: McpLogLevel, message: string) => void;
  /** Called for every notification the server sends (see also `onNotification()`). */
  onNotification?: (notification: McpNotification) => void;
}

export type McpClientState = "idle" | "connecting" | "connected" | "closed";

export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_STDERR_LIMIT = 8_192;
/** After `exit`, how long to wait for stdio to drain (`close`) before failing pending requests. */
const EXIT_DRAIN_MS = 250;
/** Guard against servers that return the same cursor forever. */
const MAX_LIST_PAGES = 1_000;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** Why the connection ended: closed by us, or the process exited / failed to start. */
interface EndReason {
  byClose: boolean;
  /** e.g. "exited with code 3", "failed to start (spawn x ENOENT)". */
  detail: string;
}

/**
 * MCP client over the stdio transport: spawns the server, speaks
 * newline-delimited JSON-RPC 2.0 on its stdin/stdout, and keeps a tail of its
 * stderr for error messages. One instance = one server process; after the
 * process exits (or `close()`), the client stays closed — create a new one to
 * reconnect.
 */
export class McpStdioClient {
  readonly config: McpStdioServerConfig;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly requestTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly stderrLimit: number;
  private readonly onLog: ((level: McpLogLevel, message: string) => void) | undefined;
  private readonly decoder: LineDecoder;
  private readonly notificationHandlers = new Set<(n: McpNotification) => void>();
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stateValue: McpClientState = "idle";
  private child: ChildProcessWithoutNullStreams | undefined;
  private connectPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private endReason: EndReason | undefined;
  private exitValue: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private exited: Promise<void> = Promise.resolve();
  private markExited: () => void = () => {};
  private drainTimer: NodeJS.Timeout | undefined;
  private stderrText = "";
  private serverInfoValue: McpImplementation | undefined;
  private capabilitiesValue: Record<string, unknown> | undefined;
  private protocolVersionValue: string | undefined;
  private instructionsValue: string | undefined;

  constructor(config: McpStdioServerConfig, opts: McpClientOptions = {}) {
    this.config = { ...config };
    this.clientName = opts.clientName ?? "agent-forge";
    this.clientVersion = opts.clientVersion ?? "0.1.0";
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
    this.closeTimeoutMs = opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.stderrLimit = opts.stderrLimit ?? DEFAULT_STDERR_LIMIT;
    this.onLog = opts.onLog;
    if (opts.onNotification) this.notificationHandlers.add(opts.onNotification);
    this.decoder = new LineDecoder(opts.maxMessageChars ?? DEFAULT_MAX_LINE_CHARS, (chars) =>
      this.log("error", `dropped an incoming message of ${chars} characters (over the size limit)`),
    );
  }

  get name(): string {
    return this.config.name;
  }
  get state(): McpClientState {
    return this.stateValue;
  }
  /** From the initialize result (undefined before connect). */
  get serverInfo(): McpImplementation | undefined {
    return this.serverInfoValue;
  }
  get capabilities(): Record<string, unknown> | undefined {
    return this.capabilitiesValue;
  }
  /** The negotiated protocol version. */
  get protocolVersion(): string | undefined {
    return this.protocolVersionValue;
  }
  /** Optional usage hints the server sent for the model. */
  get instructions(): string | undefined {
    return this.instructionsValue;
  }
  /** Tail of the server's stderr (at most `stderrLimit` characters). */
  get stderr(): string {
    return this.stderrText;
  }
  get pid(): number | undefined {
    return this.child?.pid;
  }
  /** Exit code / signal once the server process has exited. */
  get exitInfo(): { code: number | null; signal: NodeJS.Signals | null } | undefined {
    return this.exitValue;
  }

  /** Subscribe to server notifications; returns an unsubscribe function. */
  onNotification(handler: (notification: McpNotification) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  /**
   * Spawn the server and run the initialize handshake. Concurrent calls share
   * one attempt; on failure the process is stopped and the client is closed.
   */
  connect(): Promise<void> {
    if (this.stateValue === "closed") return Promise.reject(this.unusableError("initialize"));
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.doConnect();
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.stateValue = "connecting";
    try {
      this.spawnProcess();
      const result = await this.rawRequest("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: this.clientName, version: this.clientVersion },
      });
      this.applyInitializeResult(result);
      this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.stateValue = "connected";
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private spawnProcess(): void {
    const { command, args = [], env, cwd } = this.config;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd,
        // Allowlisted basics only: keys reach a server just through the config's explicit `env`.
        env: { ...mcpServerEnv(process.env), ...env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      // Invalid arguments throw synchronously; spawn failures (ENOENT…) arrive as "error" events.
      throw new McpConnectionError(this.name, `MCP server "${this.name}" failed to start: ${errorMessage(err)}`, "", { cause: err });
    }
    this.child = child;
    this.exited = new Promise<void>((resolve) => {
      this.markExited = resolve;
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => this.onStderr(chunk));
    // EPIPE & co. surface through exit/close; an unhandled stream error would crash the host.
    child.stdin.on("error", (err) => this.log("debug", `stdin error: ${err.message}`));
    child.stdout.on("error", (err) => this.log("debug", `stdout error: ${err.message}`));
    child.stderr.on("error", (err) => this.log("debug", `stderr error: ${err.message}`));
    child.on("error", (err) => {
      if (child.pid === undefined) {
        this.markExited();
        this.end({ byClose: false, detail: `failed to start (${err.message})` });
      } else {
        this.log("warn", `process error: ${err.message}`);
      }
    });
    child.on("exit", (code, signal) => {
      this.exitValue = { code, signal };
      this.markExited();
      // Let stdout/stderr drain so the stderr tail is complete; don't wait forever
      // (a grandchild may keep the pipes open).
      this.drainTimer = setTimeout(() => this.onStreamsClosed(), EXIT_DRAIN_MS);
    });
    child.on("close", () => this.onStreamsClosed());
  }

  private onStreamsClosed(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    const last = this.decoder.flush();
    if (last !== undefined) this.handleLine(last);
    const exit = this.exitValue;
    const detail = exit?.signal
      ? `was killed by ${exit.signal}`
      : exit && exit.code !== null
        ? `exited with code ${exit.code}`
        : "closed its output";
    this.end({ byClose: false, detail });
  }

  private applyInitializeResult(result: unknown): void {
    if (!isRecord(result)) throw this.protocolError("sent an invalid initialize result (not an object)");
    const version = result["protocolVersion"];
    if (typeof version !== "string") throw this.protocolError("sent an initialize result without protocolVersion");
    if (!MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      throw this.protocolError(
        `requires unsupported protocol version "${version}" (supported: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      );
    }
    this.protocolVersionValue = version;
    this.capabilitiesValue = isRecord(result["capabilities"]) ? result["capabilities"] : {};
    const info = result["serverInfo"];
    if (isRecord(info) && typeof info["name"] === "string") {
      this.serverInfoValue = { name: info["name"], version: typeof info["version"] === "string" ? info["version"] : "" };
      if (typeof info["title"] === "string") this.serverInfoValue.title = info["title"];
    } else {
      this.serverInfoValue = { name: this.name, version: "" };
    }
    if (typeof result["instructions"] === "string") this.instructionsValue = result["instructions"];
  }

  /** List every tool, following `nextCursor` pagination. A server without tools yields []. */
  async listTools(opts: McpRequestOptions = {}): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      let result: unknown;
      try {
        result = await this.request("tools/list", cursor === undefined ? undefined : { cursor }, opts);
      } catch (err) {
        if (page === 0 && err instanceof McpRpcError && err.rpcCode === JSON_RPC_METHOD_NOT_FOUND) return [];
        throw err;
      }
      if (!isRecord(result) || !Array.isArray(result["tools"])) throw this.protocolError("sent an invalid tools/list result");
      for (const raw of result["tools"]) {
        const tool = this.parseTool(raw);
        if (tool) tools.push(tool);
      }
      const next = result["nextCursor"];
      if (typeof next !== "string" || next === "") return tools;
      if (seenCursors.has(next)) {
        this.log("warn", `tools/list returned a repeated cursor ${JSON.stringify(next)}; stopping pagination`);
        return tools;
      }
      seenCursors.add(next);
      cursor = next;
    }
    this.log("warn", `tools/list returned more than ${MAX_LIST_PAGES} pages; stopping pagination`);
    return tools;
  }

  private parseTool(raw: unknown): McpTool | undefined {
    if (!isRecord(raw) || typeof raw["name"] !== "string" || raw["name"].trim() === "") {
      this.log("warn", `ignoring a tools/list entry without a valid name: ${clip(safeStringify(raw), 200)}`);
      return undefined;
    }
    const name = raw["name"];
    let inputSchema = raw["inputSchema"];
    if (!isRecord(inputSchema)) {
      this.log("warn", `tool "${name}" has no valid inputSchema; using an empty object schema`);
      inputSchema = { type: "object", properties: {} };
    }
    const tool: McpTool = { name, inputSchema: inputSchema as Record<string, unknown> };
    if (typeof raw["title"] === "string") tool.title = raw["title"];
    if (typeof raw["description"] === "string") tool.description = raw["description"];
    if (isRecord(raw["outputSchema"])) tool.outputSchema = raw["outputSchema"];
    if (isRecord(raw["annotations"])) tool.annotations = raw["annotations"];
    return tool;
  }

  /** Call a tool. Tool-level failures come back as `isError: true`; protocol errors throw. */
  async callTool(name: string, args: Record<string, unknown> = {}, opts: McpRequestOptions = {}): Promise<McpCallToolResult> {
    const result = await this.request("tools/call", { name, arguments: args }, opts);
    if (!isRecord(result)) throw this.protocolError(`sent an invalid tools/call result for "${name}"`);
    const rawContent = result["content"];
    const content = Array.isArray(rawContent) ? rawContent.map(parseMcpContent) : [];
    const out: McpCallToolResult = { content, isError: result["isError"] === true };
    if (result["structuredContent"] !== undefined) out.structuredContent = result["structuredContent"];
    return out;
  }

  /** Send any request once connected (waits for an in-flight `connect()`). Resolves with the raw `result`. */
  async request(method: string, params?: Record<string, unknown>, opts: McpRequestOptions = {}): Promise<unknown> {
    if (this.stateValue === "connecting" && this.connectPromise) await this.connectPromise;
    if (this.stateValue !== "connected") throw this.unusableError(method);
    return this.rawRequest(method, params, opts);
  }

  /** Send a notification (no response expected). */
  notify(method: string, params?: Record<string, unknown>): void {
    if (this.stateValue !== "connected") throw this.unusableError(method);
    this.send(params ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method });
  }

  private rawRequest(method: string, params: Record<string, unknown> | undefined, opts: McpRequestOptions = {}): Promise<unknown> {
    if (this.endReason || !this.child) return Promise.reject(this.unusableError(method));
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(this.abortError(method));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        this.sendCancel(id, method, "aborted by the client");
        reject(this.abortError(method));
      };
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          cleanup();
          this.sendCancel(id, method, `request timed out after ${timeoutMs}ms`);
          reject(new McpTimeoutError(this.name, method, timeoutMs));
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.send(params ? { jsonrpc: "2.0", id, method, params } : { jsonrpc: "2.0", id, method });
      } catch (err) {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendCancel(id: number, method: string, reason: string): void {
    // The spec forbids cancelling initialize.
    if (method === "initialize" || this.endReason) return;
    this.trySend({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
  }

  private send(message: JsonRpcMessage): void {
    const stdin = this.child?.stdin;
    if (this.endReason || !stdin || !stdin.writable) {
      throw this.unusableError("method" in message ? message.method : "a response");
    }
    stdin.write(encodeJsonRpc(message));
  }

  private trySend(message: JsonRpcMessage): void {
    try {
      this.send(message);
    } catch (err) {
      this.log("debug", `could not send message: ${errorMessage(err)}`);
    }
  }

  private onStdout(chunk: string): void {
    for (const line of this.decoder.push(chunk)) this.handleLine(line);
  }

  private onStderr(chunk: string): void {
    const text = this.stderrText + chunk;
    this.stderrText = text.length > this.stderrLimit ? text.slice(-this.stderrLimit) : text;
  }

  private handleLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.log("warn", `ignoring non-JSON output on stdout: ${clip(text, 300)}`);
      return;
    }
    // JSON-RPC batches (pre-2025-06-18 servers) are handled message by message.
    for (const m of Array.isArray(message) ? message : [message]) this.handleMessage(m);
  }

  private handleMessage(message: unknown): void {
    const msg = classifyJsonRpc(message);
    switch (msg.kind) {
      case "request":
        this.handleServerRequest(msg.id, msg.method);
        return;
      case "notification": {
        const notification: McpNotification = msg.params ? { method: msg.method, params: msg.params } : { method: msg.method };
        for (const handler of [...this.notificationHandlers]) {
          try {
            handler(notification);
          } catch (err) {
            this.log("warn", `notification handler for ${msg.method} threw: ${errorMessage(err)}`);
          }
        }
        return;
      }
      case "result":
      case "error": {
        const pending = msg.id === null ? undefined : this.pending.get(toNumericId(msg.id));
        if (!pending) {
          const what = msg.kind === "error" ? `error response (${msg.error.code}: ${msg.error.message})` : "response";
          this.log(msg.kind === "error" ? "warn" : "debug", `ignoring ${what} for unknown or cancelled request id ${JSON.stringify(msg.id)}`);
          return;
        }
        if (msg.kind === "result") pending.resolve(msg.result);
        else pending.reject(new McpRpcError(this.name, pending.method, msg.error.code, msg.error.message, msg.error.data));
        return;
      }
      case "invalid":
        this.log("warn", `ignoring invalid JSON-RPC message (${msg.reason}): ${clip(safeStringify(message), 300)}`);
    }
  }

  private handleServerRequest(id: JsonRpcId, method: string): void {
    if (method === "ping") {
      this.trySend({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    this.log("debug", `answering unsupported server request ${method} with "method not found"`);
    this.trySend({ jsonrpc: "2.0", id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` } });
  }

  /** Mark the connection as ended (once) and fail every pending request. */
  private end(reason: EndReason): void {
    if (this.endReason) return;
    this.endReason = reason;
    this.stateValue = "closed";
    const pending = [...this.pending.values()];
    for (const p of pending) p.reject(this.endError(reason, p.method, true));
    if (!reason.byClose) this.log("warn", this.endError(reason, undefined, false).message);
  }

  private endError(reason: EndReason, method: string | undefined, wasPending: boolean): McpConnectionError {
    if (reason.byClose) {
      const msg = wasPending
        ? `MCP client for "${this.name}" was closed while ${method} was pending`
        : `MCP client for "${this.name}" is closed${method ? `; cannot send ${method}` : ""}`;
      return new McpConnectionError(this.name, msg);
    }
    const msg = wasPending
      ? `MCP server "${this.name}" ${reason.detail} while ${method} was pending`
      : method
        ? `MCP server "${this.name}" is not running (${reason.detail}); cannot send ${method}`
        : `MCP server "${this.name}" ${reason.detail}`;
    return new McpConnectionError(this.name, msg, this.stderrText);
  }

  private unusableError(method: string): McpConnectionError {
    if (this.endReason) return this.endError(this.endReason, method, false);
    if (this.stateValue === "closed") return this.endError({ byClose: true, detail: "closed" }, method, false);
    return new McpConnectionError(this.name, `MCP client for "${this.name}" is not connected (call connect() first); cannot send ${method}`);
  }

  private protocolError(problem: string): McpError {
    return new McpError("mcp_protocol", this.name, `MCP server "${this.name}" ${problem}`);
  }

  private abortError(method: string): McpError {
    return new McpError("mcp_aborted", this.name, `MCP request ${method} to server "${this.name}" was aborted`);
  }

  private log(level: McpLogLevel, message: string): void {
    this.onLog?.(level, message);
  }

  /**
   * Stop the server: fail pending requests, close its stdin, wait up to
   * `closeTimeoutMs` for it to exit, then SIGTERM, then SIGKILL. Idempotent.
   */
  close(): Promise<void> {
    this.closePromise ??= this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    this.end({ byClose: true, detail: "closed" });
    const child = this.child;
    if (!child || child.pid === undefined || this.exitValue) return;
    try {
      child.stdin.end();
    } catch {
      // already destroyed
    }
    if (await this.waitForExit(this.closeTimeoutMs)) return;
    child.kill("SIGTERM");
    if (await this.waitForExit(this.closeTimeoutMs)) return;
    this.log("warn", `server did not exit after SIGTERM; sending SIGKILL`);
    child.kill("SIGKILL");
    await this.waitForExit(this.closeTimeoutMs);
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.exitValue) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void this.exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/** Our ids are numbers; tolerate servers that echo them back as digit strings. */
function toNumericId(id: JsonRpcId): number {
  return typeof id === "number" ? id : /^\d+$/.test(id) ? Number(id) : Number.NaN;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
