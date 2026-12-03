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
    // A server that answers 404 even for the new session it just started: one new session, then the error.
    await expect(client.callTool("x", {})).rejects.toThrow(/ended the session \(HTTP 404\)/);
    expect(seen.filter((x) => x.body?.["method"] === "initialize")).toHaveLength(2);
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

/** A Streamable HTTP server that keeps sessions: `restart()` forgets them, as a restarted server would. */
async function sessionServer(
  reply: (msg: Record<string, unknown>, res: ServerResponse) => void,
  init: (msg: Record<string, unknown>, res: ServerResponse, session: string) => void = (msg, res, session) =>
    void res
      .writeHead(200, { "content-type": "application/json", "mcp-session-id": session })
      .end(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "kept", version: "2" } } })),
): Promise<{ url: string; seen: Seen[]; restart: () => void }> {
  const seen: Seen[] = [];
  const live = new Set<string>();
  let next = 1;
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      seen.push({ method: req.method ?? "", headers: req.headers, body });
      const session = req.headers["mcp-session-id"];
      if (body?.["method"] === "initialize") {
        const id = `sess-${next++}`;
        live.add(id);
        return init(body, res, id);
      }
      if (typeof session !== "string" || !live.has(session)) return res.writeHead(404).end();
      if (req.method === "DELETE") {
        live.delete(session);
        return res.writeHead(204).end();
      }
      if (!body || body["id"] === undefined) return res.writeHead(202).end();
      reply(body, res);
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
  return { url: `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/mcp`, seen, restart: () => live.clear() };
}

const json = (res: ServerResponse, body: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
const ok = (msg: Record<string, unknown>, result: unknown) => ({ jsonrpc: "2.0", id: msg["id"], result });

describe("McpHttpClient sessions", () => {
  it("starts a new session when the server ends ours (HTTP 404) and sends the request once more", async () => {
    const srv = await sessionServer((msg, res) => json(res, ok(msg, { content: [{ type: "text", text: `ran ${String((msg["params"] as { name?: string }).name)}` }] })));
    const logs: string[] = [];
    const client = new McpHttpClient({ name: "s", transport: "http", url: srv.url }, { onLog: (_level, message) => logs.push(message) });
    cleanup.push(() => client.close());
    await client.connect();
    expect((await client.callTool("a")).content).toEqual([{ type: "text", text: "ran a" }]);
    srv.restart();
    // Two calls in flight when the session ends: one new session serves both.
    const [b, c] = await Promise.all([client.callTool("b"), client.callTool("c")]);
    expect([b.content, c.content]).toEqual([[{ type: "text", text: "ran b" }], [{ type: "text", text: "ran c" }]]);
    expect(client.state).toBe("connected");
    const inits = srv.seen.filter((x) => x.body?.["method"] === "initialize");
    expect(inits).toHaveLength(2);
    expect(inits[1]?.headers["mcp-session-id"]).toBeUndefined();
    const calls = srv.seen.filter((x) => x.body?.["method"] === "tools/call").map((x) => x.headers["mcp-session-id"]);
    expect(calls).toEqual(["sess-1", "sess-1", "sess-1", "sess-2", "sess-2"]);
    expect(logs.some((m) => m.includes("starting a new one"))).toBe(true);
    await client.close();
    expect(srv.seen.at(-1)).toMatchObject({ method: "DELETE", headers: { "mcp-session-id": "sess-2" } });
  });

  it("a caller that aborts while a new session is being started stops waiting at once", async () => {
    let hang = false;
    const srv = await sessionServer(
      (msg, res) => json(res, ok(msg, { content: [] })),
      (msg, res, session) => {
        if (hang) return; // the restarted server never answers initialize
        json(res.setHeader("mcp-session-id", session), ok(msg, { protocolVersion: "2025-06-18", capabilities: {} }));
      },
    );
    const client = new McpHttpClient({ name: "s", transport: "http", url: srv.url }, { requestTimeoutMs: 5000 });
    cleanup.push(() => client.close());
    await client.connect();
    srv.restart();
    hang = true;
    const ac = new AbortController();
    const started = Date.now();
    const pending = client.callTool("a", {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(pending).rejects.toThrow(/was aborted/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("a server that cannot start a new session fails the request and closes the client", async () => {
    let down = false;
    const srv = await sessionServer(
      (msg, res) => json(res, ok(msg, { content: [] })),
      (msg, res, session) => {
        if (down) return void res.writeHead(503).end("restarting");
        json(res.setHeader("mcp-session-id", session), ok(msg, { protocolVersion: "2025-06-18", capabilities: {} }));
      },
    );
    const client = new McpHttpClient({ name: "s", transport: "http", url: srv.url });
    await client.connect();
    srv.restart();
    down = true;
    await expect(client.callTool("a")).rejects.toThrow(/HTTP 503: restarting/);
    expect(client.state).toBe("closed");
    await expect(client.callTool("a")).rejects.toThrow(/not connected/);
  });
});

describe("McpHttpClient protocol edge cases", () => {
  it("checks the handshake and keeps what the server says about itself", async () => {
    const init = (result: unknown) => async () => {
      const srv = await sessionServer(
        (msg, res) => json(res, ok(msg, {})),
        (msg, res, session) => json(res.setHeader("mcp-session-id", session), ok(msg, result)),
      );
      return new McpHttpClient({ name: "h", transport: "http", url: srv.url });
    };
    const notObject = await init("hello")();
    await expect(notObject.connect()).rejects.toThrow(/sent an invalid initialize result/);
    expect(notObject.state).toBe("closed");
    await expect(notObject.connect()).rejects.toThrow(/not connected \(connect\)/);
    await expect((await init({ protocolVersion: "1999-01-01" })()).connect()).rejects.toThrow(/unsupported protocol version "1999-01-01"/);
    const good = await init({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, instructions: "Use search first.", serverInfo: { version: 3 } })();
    cleanup.push(() => good.close());
    await good.connect();
    expect(good.protocolVersion).toBe("2025-06-18");
    expect(good.capabilities).toEqual({ tools: { listChanged: true } });
    expect(good.instructions).toBe("Use search first.");
    expect(good.serverInfo).toEqual({ name: "h", version: "" }); // no usable name: the configured one
  });

  it("lists tools across pages, skips unusable entries, and treats a server without tools as having none", async () => {
    const srv = await sessionServer((msg, res) => {
      const cursor = (msg["params"] as { cursor?: string } | undefined)?.cursor;
      if (msg["method"] !== "tools/list") return json(res, ok(msg, "not an object"));
      if (cursor === undefined) return json(res, ok(msg, { tools: [{ name: "a", inputSchema: { type: "object" } }], nextCursor: "p2" }));
      json(res, ok(msg, { tools: [{ name: "b" }, { name: " " }, 42, { name: "c", title: "C", description: "d", outputSchema: { type: "object" }, annotations: { readOnlyHint: true } }], nextCursor: "p2" }));
    });
    const client = new McpHttpClient({ name: "l", transport: "http", url: srv.url });
    cleanup.push(() => client.close());
    await client.connect();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["a", "b", "c"]);
    expect(tools[1]?.inputSchema).toEqual({ type: "object", properties: {} });
    expect(tools[2]).toMatchObject({ title: "C", description: "d", outputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
    // A repeated cursor ends the listing instead of looping.
    expect(srv.seen.filter((x) => x.body?.["method"] === "tools/list").map((x) => (x.body?.["params"] as { cursor?: string } | undefined)?.cursor)).toEqual([undefined, "p2"]);
    await expect(client.callTool("x")).rejects.toThrow(/sent an invalid tools\/call result for "x"/);

    const none = await sessionServer((msg, res) => json(res, { jsonrpc: "2.0", id: msg["id"], error: { code: -32601, message: "no tools here" } }));
    const empty = new McpHttpClient({ name: "n", transport: "http", url: none.url });
    cleanup.push(() => empty.close());
    await empty.connect();
    expect(await empty.listTools()).toEqual([]);

    const broken = await sessionServer((msg, res) => json(res, ok(msg, { tools: "nope" })));
    const bad = new McpHttpClient({ name: "b", transport: "http", url: broken.url });
    cleanup.push(() => bad.close());
    await bad.connect();
    await expect(bad.listTools()).rejects.toThrow(/sent an invalid tools\/list result/);
  });

  it("keeps structured results and reads batches, unterminated events and handler failures", async () => {
    const srv = await sessionServer((msg, res) => {
      const name = (msg["params"] as { name?: string }).name;
      if (name === "structured") return json(res, ok(msg, { content: "not a list", structuredContent: { n: 1 } }));
      if (name === "batch") return json(res, [{ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }, "noise", ok(msg, { content: [{ type: "text", text: "batched" }] })]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: message\nid: 1\n${event({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}`);
      res.end(`data: ${JSON.stringify(ok(msg, { content: [{ type: "text", text: "no blank line" }] }))}\n`);
    });
    const logs: string[] = [];
    const client = new McpHttpClient({ name: "e", transport: "http", url: srv.url }, { onLog: (level, message) => logs.push(`${level}: ${message}`) });
    cleanup.push(() => client.close());
    const notes: string[] = [];
    const off = client.onNotification((n) => notes.push(n.method));
    client.onNotification(() => {
      throw new Error("handler bug");
    });
    await client.connect();
    expect(await client.callTool("structured")).toEqual({ content: [], isError: false, structuredContent: { n: 1 } });
    expect((await client.callTool("batch")).content).toEqual([{ type: "text", text: "batched" }]);
    expect((await client.callTool("sse")).content).toEqual([{ type: "text", text: "no blank line" }]);
    expect(notes).toEqual(["notifications/progress", "notifications/message"]);
    expect(logs).toContain("warn: notification handler failed: handler bug");
    off();
    await client.callTool("batch");
    expect(notes).toHaveLength(2);
  });

  it("names a broken reply instead of hanging: empty, invalid JSON, another id, a stream that ends unanswered", async () => {
    const srv = await sessionServer((msg, res) => {
      const name = (msg["params"] as { name?: string }).name;
      if (name === "empty") return void res.writeHead(200, { "content-type": "application/json" }).end("  ");
      if (name === "garbled") return void res.writeHead(200, { "content-type": "application/json" }).end("{nope");
      if (name === "other") return json(res, { jsonrpc: "2.0", id: 9999, result: {} });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(event({ jsonrpc: "2.0", method: "notifications/message" }));
    });
    const client = new McpHttpClient({ name: "r", transport: "http", url: srv.url });
    cleanup.push(() => client.close());
    await client.connect();
    await expect(client.callTool("empty")).rejects.toThrow(/sent an empty response to tools\/call/);
    await expect(client.callTool("garbled")).rejects.toThrow(/sent invalid JSON for tools\/call/);
    await expect(client.callTool("other")).rejects.toThrow(/answered tools\/call with something else/);
    await expect(client.callTool("unanswered")).rejects.toThrow(/closed the event stream without answering tools\/call/);
    expect(client.state).toBe("connected");
  });

  it("stops on the caller's abort (and tells the server), and close() ends requests in flight", async () => {
    const srv = await sessionServer((msg, res) => {
      if ((msg["params"] as { name?: string }).name === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keep-alive\n\n");
      }
      // otherwise: never answers
    });
    const client = new McpHttpClient({ name: "a", transport: "http", url: srv.url });
    await client.connect();
    for (const name of ["json", "stream"]) {
      const ac = new AbortController();
      const pending = client.callTool(name, {}, { signal: ac.signal });
      setTimeout(() => ac.abort(), 50);
      await expect(pending).rejects.toThrow(/MCP request tools\/call to server "a" was aborted/);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.seen.filter((x) => x.body?.["method"] === "notifications/cancelled")).toHaveLength(2);
    const before = srv.seen.length;
    const aborted = new AbortController();
    aborted.abort();
    await expect(client.callTool("x", {}, { signal: aborted.signal })).rejects.toThrow(/was aborted/);
    expect(srv.seen.length).toBe(before); // nothing sent
    const pending = client.callTool("json");
    const ended = expect(pending).rejects.toThrow(/client closed/);
    await new Promise((r) => setTimeout(r, 50));
    await client.close();
    await ended;
    expect(client.state).toBe("closed");
  });
});

describe("ninth review (a failed session renewal is never left unhandled)", () => {
  it("leaves no unhandled rejection when the caller aborts just as its request sees the session end", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // The abort lands k microtasks after the 404: one k falls between the request seeing it and waiting for the renewal.
      for (let k = 0; k <= 30; k++) {
        const ctrl = new AbortController();
        let inits = 0;
        const fetchImpl = (async (_url: string, init: RequestInit) => {
          if (init.method === "DELETE") return new Response(null, { status: 204 });
          const body = JSON.parse(String(init.body)) as { id?: number; method?: string };
          if (body.method === "initialize") {
            if (++inits === 1) {
              const result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "s", version: "1" } };
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-1" } });
            }
            await new Promise((r) => setTimeout(r, 2));
            throw new TypeError("fetch failed"); // the new session cannot be started
          }
          if (body.id === undefined) return new Response(null, { status: 202 });
          const tick = (n: number): void => (n === 0 ? ctrl.abort() : queueMicrotask(() => tick(n - 1)));
          queueMicrotask(() => tick(k));
          return new Response("gone", { status: 404 });
        }) as unknown as typeof fetch;
        const client = new McpHttpClient({ name: "s", transport: "http", url: "http://127.0.0.1:9/mcp" }, { fetch: fetchImpl });
        await client.connect();
        await expect(client.callTool("x", {}, { signal: ctrl.signal })).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 10));
        await client.close();
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
