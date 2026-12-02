import { ForgeError } from "../core/errors.js";

/** Max characters of the server's stderr quoted in an error message. */
const STDERR_IN_MESSAGE = 2000;

/** Base class for MCP client errors; `server` is the configured server name. */
export class McpError extends ForgeError {
  readonly server: string;
  constructor(code: string, server: string, message: string, options?: { cause?: unknown }) {
    super(code, message, options);
    this.name = "McpError";
    this.server = server;
  }
}

/** The server answered a request with a JSON-RPC error object. */
export class McpRpcError extends McpError {
  readonly method: string;
  /** JSON-RPC error code (e.g. -32601 method not found, -32602 invalid params). */
  readonly rpcCode: number;
  /** The server's own error message. */
  readonly rpcMessage: string;
  readonly data: unknown;
  constructor(server: string, method: string, rpcCode: number, rpcMessage: string, data?: unknown) {
    super("mcp_rpc", server, `MCP server "${server}" returned error ${rpcCode} for ${method}: ${rpcMessage}`);
    this.name = "McpRpcError";
    this.method = method;
    this.rpcCode = rpcCode;
    this.rpcMessage = rpcMessage;
    this.data = data;
  }
}

/** A request got no response within its timeout (the server was sent `notifications/cancelled`). */
export class McpTimeoutError extends McpError {
  readonly method: string;
  readonly timeoutMs: number;
  constructor(server: string, method: string, timeoutMs: number) {
    super("mcp_timeout", server, `MCP request ${method} to server "${server}" timed out after ${timeoutMs}ms`);
    this.name = "McpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The server process could not be started, exited, or the client was closed.
 * The message ends with the tail of the server's stderr when there is one.
 */
export class McpConnectionError extends McpError {
  /** Captured stderr tail of the server process ("" when none). */
  readonly stderr: string;
  constructor(server: string, message: string, stderr = "", options?: { cause?: unknown }) {
    super("mcp_connection", server, withStderrTail(message, stderr), options);
    this.name = "McpConnectionError";
    this.stderr = stderr;
  }
}

function withStderrTail(message: string, stderr: string): string {
  const tail = stderr.trim();
  if (!tail) return message;
  const clipped = tail.length > STDERR_IN_MESSAGE ? `…${tail.slice(-STDERR_IN_MESSAGE)}` : tail;
  return `${message}\nstderr (tail):\n${clipped}`;
}
