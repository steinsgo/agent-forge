import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ToolSpec } from "../core/types.js";
import { errorMessage } from "../core/errors.js";
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_PROTOCOL_VERSIONS } from "./jsonrpc.js";

/** Result of one tool call served over MCP. */
export interface McpServedResult {
  content: string;
  isError: boolean;
}

/** An MCP prompt (clients such as Claude Code and Claude Desktop show prompts as slash commands). */
export interface McpServedPrompt {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface McpServedPrompts {
  list(): McpServedPrompt[];
  /** The prompt's messages; throw ValidationError for an unknown name or bad arguments. */
  get(name: string, args: Record<string, string>): Promise<{ description?: string; messages: { role: "user" | "assistant"; content: { type: "text"; text: string } }[] }>;
}

/** What a tool-serving MCP server offers, whatever its transport. */
export interface McpServedTools {
  /** Tools to list (name, description, JSON schema). */
  tools: readonly ToolSpec[];
  /**
   * Runs one call; failures should come back as `isError` results, but a throw is reported too.
   * `signal` aborts when the client cancels the request (stdio) or goes away.
   */
  call(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<McpServedResult>;
  /** `serverInfo.name` (default "agent-forge"). */
  name?: string;
  /** `serverInfo.version` (default "0.1.0"). */
  version?: string;
  /** Optional `instructions` returned from initialize. */
  instructions?: string;
  /** Prompts as well as tools (`prompts/list`, `prompts/get`). */
  prompts?: McpServedPrompts;
}

export interface McpToolServerOptions extends McpServedTools {
  /** Largest request body accepted (default 4 MB). */
  maxBodyBytes?: number;
}

export interface McpToolServer {
  /** Streamable HTTP endpoint, e.g. http://127.0.0.1:41234/mcp */
  readonly url: string;
  /** Bearer token every request must carry. */
  readonly token: string;
  /** Tool calls served so far. */
  readonly calls: number;
  /**
   * Stop serving. Calls still running are awaited for up to `graceMs`
   * (default 5 s; abort them first through your `call` implementation).
   */
  close(graceMs?: number): Promise<void>;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A minimal MCP server (Streamable HTTP transport, JSON responses) that serves
 * a fixed set of tools. It listens on 127.0.0.1 only, answers only requests
 * that carry its random bearer token and name it as Host (no DNS rebinding),
 * and refuses browser requests (any Origin header). One server per run: start
 * it, hand its URL and token to the client, close it afterwards.
 */
export async function startMcpToolServer(opts: McpToolServerOptions): Promise<McpToolServer> {
  const token = randomBytes(24).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const maxBody = opts.maxBodyBytes ?? 4 * 1024 * 1024;
  const allowedHosts = new Set<string>();
  let calls = 0;
  const inflight = new Set<Promise<unknown>>();

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      if (body === undefined) {
        res.writeHead(status, headers).end();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    };
    if (!allowedHosts.has((req.headers.host ?? "").toLowerCase())) return send(421, { error: "unexpected Host header" });
    if (req.headers.origin !== undefined) return send(403, { error: "browser requests are not accepted" });
    const auth = Buffer.from(String(req.headers.authorization ?? ""));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { error: "missing or invalid bearer token" });
    if ((req.url ?? "").split("?")[0] !== "/mcp") return send(404, { error: "not found" });
    // No server-initiated stream and no sessions: only POST is meaningful.
    if (req.method !== "POST") return send(405, undefined, { allow: "POST" });

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, maxBody));
    } catch (err) {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${errorMessage(err)}` } });
    }
    const messages = Array.isArray(body) ? body : [body];
    const replies: Json[] = [];
    for (const m of messages) {
      const reply = await answer(m);
      if (reply) replies.push(reply);
    }
    if (replies.length === 0) return send(202);
    return send(200, Array.isArray(body) ? replies : replies[0]);
  };

  const answer = mcpToolAnswerer({
    ...opts,
    call: (name, input, signal) => {
      calls++;
      const running = opts.call(name, input, signal);
      inflight.add(running);
      return running.finally(() => inflight.delete(running));
    },
  });

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: errorMessage(err) }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  allowedHosts.add(`127.0.0.1:${port}`).add(`localhost:${port}`);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    get calls() {
      return calls;
    },
    close: async (graceMs = 5_000) => {
      if (inflight.size > 0) {
        await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, graceMs).unref())]);
      }
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

/**
 * The JSON-RPC side of a tool-serving MCP server, shared by the HTTP bridge and
 * `forge mcp serve` (stdio): answers initialize, ping, tools/list and
 * tools/call. Resolves to the reply, or undefined when nothing is to be sent
 * (notifications, and responses to requests the server never made).
 */
export function mcpToolAnswerer(opts: McpServedTools): (message: unknown, signal?: AbortSignal) => Promise<Json | undefined> {
  return async (m, signal) => {
    if (!isObj(m) || m["jsonrpc"] !== "2.0") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    const id = m["id"];
    // Notifications (no id) and responses to anything we might have asked need no reply.
    if (id === undefined || id === null || typeof m["method"] !== "string") return undefined;
    if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: id must be a string or a number" } };
    const ok = (result: unknown): Json => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string): Json => ({ jsonrpc: "2.0", id, error: { code, message } });
    const params = isObj(m["params"]) ? m["params"] : {};
    switch (m["method"]) {
      case "initialize": {
        const asked = params["protocolVersion"];
        const protocolVersion = typeof asked === "string" && MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSION;
        return ok({
          protocolVersion,
          capabilities: { tools: { listChanged: false }, ...(opts.prompts ? { prompts: { listChanged: false } } : {}) },
          serverInfo: { name: opts.name ?? "agent-forge", version: opts.version ?? "0.1.0" },
          ...(opts.instructions ? { instructions: opts.instructions } : {}),
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: opts.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      case "prompts/list":
        if (!opts.prompts) return fail(-32601, "method not found: prompts/list");
        return ok({ prompts: opts.prompts.list() });
      case "prompts/get": {
        if (!opts.prompts) return fail(-32601, "method not found: prompts/get");
        const name = params["name"];
        const args = params["arguments"] ?? {};
        if (typeof name !== "string") return fail(-32602, "prompts/get needs a name");
        if (!isObj(args) || !Object.values(args).every((v) => typeof v === "string")) return fail(-32602, "prompt arguments must be strings");
        try {
          return ok(await opts.prompts.get(name, args as Record<string, string>));
        } catch (err) {
          return fail(-32602, errorMessage(err));
        }
      }
      case "tools/call": {
        const name = params["name"];
        const args = params["arguments"] ?? {};
        if (typeof name !== "string" || !opts.tools.some((t) => t.name === name)) return fail(-32602, `unknown tool: ${String(name)}`);
        if (!isObj(args)) return fail(-32602, "arguments must be an object");
        try {
          const r = await opts.call(name, args, signal);
          return ok({ content: [{ type: "text", text: r.content }], isError: r.isError });
        } catch (err) {
          return ok({ content: [{ type: "text", text: `Error: ${errorMessage(err)}` }], isError: true });
        }
      }
      default:
        return fail(-32601, `method not found: ${String(m["method"])}`);
    }
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error(`request body over ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
