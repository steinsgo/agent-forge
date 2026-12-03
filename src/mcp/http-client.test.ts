import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { describeMcpServers } from "../cli/session.js";
import { defineTool } from "../core/tool.js";
import { parseMcpConfig } from "./config.js";
import { McpConnectionError, McpRpcError, McpTimeoutError } from "./errors.js";
import { McpHttpClient } from "./http-client.js";
import { McpManager } from "./plugin.js";
import { startMcpToolServer, type McpToolServer } from "./server.js";
import type { McpNotification } from "./types.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function forgeServer(): Promise<McpToolServer> {
  const echo = defineTool({ name: "echo", description: "Echo the text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }, (input) => `echo: ${String(input["text"])}`);
  const server = await startMcpToolServer({ tools: [echo.spec], call: async (name, input) => ({ content: name === "echo" ? `echo: ${String(input["text"])}` : "?", isError: false }) });
  cleanup.push(() => server.close());
  return server;
}

interface Seen {
  method: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown> | undefined;
}

/** A scripted Streamable HTTP server: replies over SSE, with a session id, a notification and a server request on the way. */
async function sseServer(reply: (msg: Record<string, unknown>, res: ServerResponse, seen: Seen[]) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      seen.push({ method: req.method ?? "", headers: req.headers, body });
      if (req.method === "DELETE") return res.writeHead(204).end();
      if (!body) return res.writeHead(400).end();
      if (body["method"] === "initialize") {
        return res
          .writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: body["id"], result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "scripted", version: "1" } } }));
      }
      if (body["id"] === undefined) return res.writeHead(202).end(); // notifications and our replies to its requests
      reply(body, res, seen);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanup.push(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  );
  const addr = server.address();
  return { url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/mcp`, seen };
}

const event = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

describe("McpHttpClient", () => {
  it("talks to forge's own MCP server: initialize, tools/list, tools/call, with the configured headers", async () => {
    const server = await forgeServer();
    const client = new McpHttpClient({ name: "remote", transport: "http", url: server.url, headers: { Authorization: `Bearer ${server.token}` } });
    cleanup.push(() => client.close());
    await client.connect();
    expect(client.state).toBe("connected");
    expect(client.serverInfo?.name).toBe("agent-forge");
    expect((await client.listTools()).map((t) => t.name)).toEqual(["echo"]);
    expect(await client.callTool("echo", { text: "hi" })).toEqual({ content: [{ type: "text", text: "echo: hi" }], isError: false });
    await expect(client.callTool("nope", {})).rejects.toBeInstanceOf(McpRpcError);
    await client.close();
    expect(client.state).toBe("closed");
    await expect(client.listTools()).rejects.toThrow(/not connected/);
  });

  it("explains a refused connection: wrong token, unreachable server", async () => {
    const server = await forgeServer();
    const bad = new McpHttpClient({ name: "remote", transport: "http", url: server.url, headers: { Authorization: "Bearer wrong" } });
    const err = (await bad.connect().catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(McpConnectionError);
    expect(err.message).toMatch(/answered HTTP 401: .*check the headers \(e\.g\. Authorization\) in the MCP config/);
    const gone = new McpHttpClient({ name: "gone", transport: "http", url: "http://127.0.0.1:9/mcp" });
    await expect(gone.connect()).rejects.toThrow(/MCP server "gone" \(http:\/\/127\.0\.0\.1:9\/mcp\) is unreachable/);
  });

  it("reads SSE replies: session id, protocol version, notifications and declined server requests on the way", async () => {
    const { url, seen } = await sseServer((msg, res) => {
      if (msg["method"] === "tools/list") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
        res.write(event({ jsonrpc: "2.0", id: 99, method: "sampling/createMessage", params: {} }));
        res.end(event({ jsonrpc: "2.0", id: msg["id"], result: { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] } }));
        return;
      }
      res.writeHead(500).end();
    });
    const notes: McpNotification[] = [];
    const client = new McpHttpClient({ name: "s", transport: "http", url });
    client.onNotification((n) => notes.push(n));
    await client.connect();
    expect((await client.listTools()).map((t) => t.name)).toEqual(["search"]);
    expect(notes).toEqual([{ method: "notifications/tools/list_changed" }]);
    await new Promise((r) => setTimeout(r, 50));
    const listCall = seen.find((x) => x.body?.["method"] === "tools/list");
    expect(listCall?.headers["mcp-session-id"]).toBe("sess-1");
    expect(listCall?.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(listCall?.headers["accept"]).toBe("application/json, text/event-stream");
    // The server's sampling request was answered with "not supported".
    expect(seen.find((x) => x.body?.["id"] === 99)?.body).toMatchObject({ error: { code: -32601 } });
    await client.close();
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "sess-1" } });
  });

  it("times out, tells the server to cancel, and reports an ended session", async () => {
    let expire = false;
    const { url, seen } = await sseServer((msg, res) => {
      if (expire) return res.writeHead(404).end();
      if (msg["method"] === "tools/call") return; // never answers
      res.writeHead(500).end();
    });
    const client = new McpHttpClient({ name: "s", transport: "http", url }, { requestTimeoutMs: 200 });
    await client.connect();
    await expect(client.callTool("slow", {})).rejects.toBeInstanceOf(McpTimeoutError);
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.find((x) => x.body?.["method"] === "notifications/cancelled")?.body).toMatchObject({ params: { requestId: expect.any(Number) } });
    expire = true;
    await expect(client.callTool("x", {})).rejects.toThrow(/ended the session \(HTTP 404\)/);
    expect(client.state).toBe("closed");
  });

  it("serves remote tools to agents through McpManager", async () => {
    const server = await forgeServer();
    const manager = new McpManager([{ name: "remote", transport: "http", url: server.url, headers: { Authorization: `Bearer ${server.token}` } }]);
    cleanup.push(() => manager.close());
    await manager.start();
    expect(manager.failures).toEqual([]);
    const tool = manager.tools().find((t) => t.spec.name === "remote__echo");
    expect(tool).toBeDefined();
  });
});

describe("http servers in .mcp.json", () => {
  it("parses url and headers, expanding ${VAR} only when asked", () => {
    const raw = { mcpServers: { gh: { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ${GH_TOKEN}" }, timeout: 5 } } };
    const cfg = parseMcpConfig(raw, { env: { GH_TOKEN: "ghp_secret" } });
    expect(cfg.servers).toEqual([{ name: "gh", transport: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ghp_secret" } }]);
    expect(cfg.warnings).toEqual(['mcpServers.gh: ignoring unsupported key "timeout" (http server)']);
    expect(parseMcpConfig(raw, { expand: false }).servers[0]).toMatchObject({ headers: { Authorization: "Bearer ${GH_TOKEN}" } });
  });

  it("refuses unusable urls and headers", () => {
    const bad = (entry: Record<string, unknown>) => () => parseMcpConfig({ mcpServers: { s: { type: "http", ...entry } } }, { env: { NL: "a\nb" } });
    expect(bad({})).toThrow(/url is required/);
    expect(bad({ url: "ftp://x/mcp" })).toThrow(/url must be http\(s\)/);
    expect(bad({ url: "https://user:pw@x/mcp" })).toThrow(/must not contain credentials/);
    expect(bad({ url: "not a url" })).toThrow(/not a valid URL/);
    expect(bad({ url: "https://x/mcp", headers: { "Bad Header": "v" } })).toThrow(/not a valid header name/);
    expect(bad({ url: "https://x/mcp", headers: { "X-Key": "${NL}" } })).toThrow(/must not contain line breaks/);
    expect(bad({ url: "https://x/mcp", headers: { "X-Key": 3 } })).toThrow(/must be a string/);
  });

  it("shows the URL and headers (as written) in the trust prompt, flagging credentials sent there", () => {
    const text = describeMcpServers([{ name: "gh", transport: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ${GITHUB_TOKEN}", "X-Team": "core" } }]);
    expect(text).toContain('url:     "https://api.example.com/mcp"   (remote server: tool calls and their arguments are sent there)');
    expect(text).toMatch(/header: {2}"Authorization": "Bearer \$\{GITHUB_TOKEN\}" {3}⚠/);
    expect(text).toContain('header:  "X-Team": "core"');
  });
});
