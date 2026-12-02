/**
 * JSON-RPC 2.0 framing for the MCP stdio transport: one JSON object per line
 * (UTF-8, `\n`-delimited, no embedded newlines).
 */

/** Protocol version this client requests in `initialize`. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** Versions the client accepts in the server's `initialize` answer (tools are wire-compatible across them). */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: JsonRpcErrorObject };

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** A decoded incoming message, classified by shape. */
export type IncomingJsonRpc =
  | { kind: "request"; id: JsonRpcId; method: string; params?: Record<string, unknown> }
  | { kind: "notification"; method: string; params?: Record<string, unknown> }
  | { kind: "result"; id: JsonRpcId; result: unknown }
  | { kind: "error"; id: JsonRpcId | null; error: JsonRpcErrorObject }
  | { kind: "invalid"; reason: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Serialize one message as a single line (JSON.stringify never emits raw newlines). */
export function encodeJsonRpc(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

/** Classify a parsed JSON value as request / notification / response (lenient about `jsonrpc`). */
export function classifyJsonRpc(value: unknown): IncomingJsonRpc {
  if (!isRecord(value)) return { kind: "invalid", reason: "message is not a JSON object" };
  const { id, method } = value;
  const validId = typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  const params = isRecord(value["params"]) ? value["params"] : undefined;
  if (typeof method === "string") {
    if (validId) return params ? { kind: "request", id, method, params } : { kind: "request", id, method };
    if (id === undefined) return params ? { kind: "notification", method, params } : { kind: "notification", method };
    return { kind: "invalid", reason: `request "${method}" has an invalid id` };
  }
  if ("error" in value) {
    const err = value["error"];
    if (!(validId || id === null)) return { kind: "invalid", reason: "error response has an invalid id" };
    if (!isRecord(err) || typeof err["code"] !== "number" || typeof err["message"] !== "string") {
      return { kind: "invalid", reason: "error response has a malformed error object" };
    }
    const error: JsonRpcErrorObject = { code: err["code"], message: err["message"] };
    if (err["data"] !== undefined) error.data = err["data"];
    return { kind: "error", id, error };
  }
  if ("result" in value) {
    if (!validId) return { kind: "invalid", reason: "response has an invalid id" };
    return { kind: "result", id, result: value["result"] };
  }
  return { kind: "invalid", reason: "message is neither a request, a notification nor a response" };
}

/** Default cap on one incoming line (base64 images can be large). */
export const DEFAULT_MAX_LINE_CHARS = 32 * 1024 * 1024;

/**
 * Splits a stream of text chunks into lines. Handles lines spread over many
 * chunks and many lines per chunk in linear time; strips a trailing `\r`.
 * A line longer than `maxLineChars` is dropped (reported via `onOverflow`)
 * up to its terminating newline.
 */
export class LineDecoder {
  private parts: string[] = [];
  private size = 0;
  private skipping = false;

  constructor(
    private readonly maxLineChars: number = DEFAULT_MAX_LINE_CHARS,
    private readonly onOverflow?: (droppedChars: number) => void,
  ) {}

  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
      const piece = chunk.slice(start, nl);
      start = nl + 1;
      if (this.skipping) {
        this.onOverflow?.(this.size + piece.length);
        this.skipping = false;
        this.reset();
        continue;
      }
      const line = this.parts.length > 0 ? this.parts.join("") + piece : piece;
      this.reset();
      if (line.length > this.maxLineChars) {
        this.onOverflow?.(line.length);
        continue;
      }
      lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    const rest = chunk.slice(start);
    if (rest.length > 0) {
      this.size += rest.length;
      if (this.skipping) return lines;
      if (this.size > this.maxLineChars) {
        // Stop buffering; keep counting until the newline so the drop is reported once.
        this.skipping = true;
        this.parts = [];
      } else {
        this.parts.push(rest);
      }
    }
    return lines;
  }

  /** The buffered partial line at end of stream (if any), clearing it. */
  flush(): string | undefined {
    if (this.skipping || this.parts.length === 0) {
      this.reset();
      this.skipping = false;
      return undefined;
    }
    const line = this.parts.join("");
    this.reset();
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }

  /** Characters currently buffered for an incomplete line. */
  get pending(): number {
    return this.size;
  }

  private reset(): void {
    this.parts = [];
    this.size = 0;
  }
}
