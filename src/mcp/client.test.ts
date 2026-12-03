import { afterEach, describe, expect, it, vi } from "vitest";
import { badServer, fakeServer, isAlive, scriptedServer } from "./__fixtures__/helpers.js";
import { McpStdioClient, type McpClientOptions } from "./client.js";
import { McpConnectionError, McpError, McpRpcError, McpTimeoutError } from "./errors.js";
import { MCP_PROTOCOL_VERSION } from "./jsonrpc.js";
import type { McpLogLevel, McpNotification, McpStdioServerConfig } from "./types.js";

const clients: McpStdioClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

function track(config: McpStdioServerConfig = fakeServer(), opts: McpClientOptions = {}): McpStdioClient {
  const client = new McpStdioClient(config, opts);
  clients.push(client);
  return client;
}

async function stats(client: McpStdioClient): Promise<Record<string, unknown>> {
  const res = await client.callTool("stats");
  const first = res.content[0];
  if (first?.type !== "text") throw new Error("stats: expected text");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("McpStdioClient environment", () => {
  it("passes only allowlisted variables, never credentials, unless the config passes them", async () => {
    vi.stubEnv("FORGE_TEST_API_KEY", "parent-secret");
    vi.stubEnv("FORGE_TEST_PLAIN", "visible");
    try {
      const client = track(fakeServer("fake", { EXPLICIT_TOKEN: "configured" }));
      await client.connect();
      const keys = (await stats(client))["envKeys"] as string[];
      expect(keys).not.toContain("FORGE_TEST_API_KEY");
      expect(keys).not.toContain("FORGE_TEST_PLAIN"); // not on the allowlist either
      expect(keys).toContain("EXPLICIT_TOKEN");
      expect(keys).toContain("PATH");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("McpStdioClient lifecycle", () => {
  it("runs the initialize handshake and answers server requests", async () => {
    const logs: [McpLogLevel, string][] = [];
    const notes: McpNotification[] = [];
    const client = track(fakeServer(), {
      clientName: "forge-test",
      clientVersion: "9.9.9",
      onLog: (level, message) => logs.push([level, message]),
    });
    client.onNotification((n) => notes.push(n));
    expect(client.state).toBe("idle");
    await client.connect();
    expect(client.state).toBe("connected");
    expect(client.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(client.serverInfo).toEqual({ name: "fake-server", version: "1.2.3" });
    expect(client.capabilities).toEqual({ tools: { listChanged: true } });
    expect(client.instructions).toBe("Use echo to repeat text.");
    expect(client.name).toBe("fake");

    await vi.waitFor(async () => {
      const s = await stats(client);
      expect(s["pingReplies"]).toEqual([{}]);
      expect(s["methodNotFoundReplies"]).toEqual([{ code: -32601, message: "Method not found: roots/list" }]);
    });
    const s = await stats(client);
    expect(s).toMatchObject({
      clientInfo: { name: "forge-test", version: "9.9.9" },
      requestedProtocol: "2025-06-18",
      clientCapabilities: {},
      initialized: true,
    });
    expect(notes).toEqual([{ method: "notifications/message", params: { level: "info", data: "hello from fake" } }]);
    expect(logs).toContainEqual(["warn", "ignoring non-JSON output on stdout: this line is not JSON"]);
    expect(client.stderr).toContain("fake-server: starting");
  });

  it("accepts an older protocol version chosen by the server", async () => {
    const client = track(fakeServer("old", { FAKE_MCP_PROTOCOL: "2025-03-26" }));
    await client.connect();
    expect(client.protocolVersion).toBe("2025-03-26");
  });

  it("rejects an unsupported protocol version and stops the server", async () => {
    const client = track(fakeServer("future", { FAKE_MCP_PROTOCOL: "1999-01-01" }));
    const err = await client.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe("mcp_protocol");
    expect((err as Error).message).toContain('unsupported protocol version "1999-01-01"');
    expect(client.state).toBe("closed");
    expect(client.exitInfo).toBeDefined();
    expect(isAlive(client.pid)).toBe(false);
  });

  it("shares one connect() between concurrent callers and waits for it in requests", async () => {
    const client = track();
    const [a, b, tools] = await Promise.all([client.connect(), client.connect(), client.listTools()]);
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();
    expect(tools.length).toBeGreaterThan(0);
  });

  it("reports a server that exits during startup, with its stderr", async () => {
    const client = track(fakeServer("dies", { FAKE_MCP_EXIT_ON_START: "2" }));
    const err = await client.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpConnectionError);
    expect((err as Error).message).toMatch(/MCP server "dies" exited with code 2 while initialize was pending/);
    expect((err as Error).message).toContain("refusing to start");
    expect(client.state).toBe("closed");
  });

  it("reports a command that cannot be spawned", async () => {
    const client = track(badServer());
    const err = await client.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpConnectionError);
    expect((err as Error).message).toMatch(/MCP server "bad" failed to start \(.*ENOENT.*\)/);
    await expect(client.connect()).rejects.toThrow(/failed to start/);
    await client.close();
  });

  it("refuses requests before connect()", async () => {
    const client = track();
    await expect(client.listTools()).rejects.toThrow(/not connected \(call connect\(\) first\)/);
    expect(() => client.notify("notifications/x")).toThrow(McpConnectionError);
  });
});

describe("McpStdioClient tools", () => {
  it("lists tools across pages (first page split over two writes)", async () => {
    const client = track();
    await client.connect();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "add", "fail", "slow", "image", "crash", "big", "stats", "add_tool"]);
    expect(tools[0]).toEqual({
      name: "echo",
      description: "Echo the given text back.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    });
  });

  it("calls tools and parses content, tool errors and protocol errors", async () => {
    const client = track();
    await client.connect();
    expect(await client.callTool("echo", { text: "hi there" })).toEqual({ content: [{ type: "text", text: "hi there" }], isError: false });
    expect(await client.callTool("add", { a: 2, b: 40 })).toEqual({
      content: [{ type: "text", text: "42" }],
      isError: false,
      structuredContent: { sum: 42 },
    });
    expect(await client.callTool("fail")).toEqual({ content: [{ type: "text", text: "something went wrong" }], isError: true });
    const image = await client.callTool("image");
    expect(image.content).toEqual([
      { type: "image", data: Buffer.alloc(16, 7).toString("base64"), mimeType: "image/png" },
      { type: "text", text: "a tiny square" },
    ]);
    const err = await client.callTool("nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpRpcError);
    expect(err).toMatchObject({ rpcCode: -32602, method: "tools/call", rpcMessage: "Unknown tool: nope" });
    expect((err as Error).message).toBe('MCP server "fake" returned error -32602 for tools/call: Unknown tool: nope');
  });

  it("receives large messages split over many chunks", async () => {
    const client = track();
    await client.connect();
    const res = await client.callTool("big", { size: 300_000 });
    const first = res.content[0];
    expect(first?.type === "text" ? first.text.length : 0).toBe(300_000);
  });

  it("times out slow requests, cancels them on the server and stays usable", async () => {
    const client = track(fakeServer(), { requestTimeoutMs: 400 });
    await client.connect();
    const started = Date.now();
    const err = await client.callTool("slow").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpTimeoutError);
    expect((err as Error).message).toBe('MCP request tools/call to server "fake" timed out after 400ms');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    const s = await stats(client);
    expect(s["slowIds"]).toHaveLength(1);
    expect(s["cancelled"]).toEqual([{ requestId: (s["slowIds"] as number[])[0], reason: "request timed out after 400ms" }]);
    expect(await client.callTool("echo", { text: "still alive" })).toMatchObject({ isError: false });
  });

  it("supports per-call timeouts and abort signals", async () => {
    const client = track();
    await client.connect();
    await expect(client.callTool("slow", {}, { timeoutMs: 100 })).rejects.toBeInstanceOf(McpTimeoutError);
    const ac = new AbortController();
    const pending = client.callTool("slow", {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: "mcp_aborted" });
    const s = await stats(client);
    expect((s["cancelled"] as { reason: string }[]).map((c) => c.reason)).toEqual([
      "request timed out after 100ms",
      "aborted by the client",
    ]);
    await expect(client.callTool("echo", { text: "x" }, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "mcp_aborted" });
  });

  it("fails pending requests with the stderr tail when the server crashes", async () => {
    const logs: string[] = [];
    const client = track(fakeServer(), { onLog: (_l, m) => logs.push(m) });
    await client.connect();
    const slow = client.callTool("slow", {}, { timeoutMs: 0 }).catch((e: unknown) => e);
    const err = await client.callTool("crash").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpConnectionError);
    const message = (err as Error).message;
    expect(message).toMatch(/^MCP server "fake" exited with code 3 while tools\/call was pending\nstderr \(tail\):\n/);
    expect(message).toContain("fake-server: fatal: boom");
    expect((err as McpConnectionError).stderr).toContain("fatal: boom");
    expect(String(await slow)).toMatch(/exited with code 3 while tools\/call was pending/);
    expect(client.state).toBe("closed");
    expect(client.exitInfo).toEqual({ code: 3, signal: null });
    await expect(client.callTool("echo", { text: "x" })).rejects.toThrow(
      /MCP server "fake" is not running \(exited with code 3\); cannot send tools\/call/,
    );
    expect(logs.some((m) => m.includes("exited with code 3"))).toBe(true);
    await client.close();
  });
});

describe("McpStdioClient.close", () => {
  it("is idempotent, fails pending requests and stops the process", async () => {
    const client = track();
    await client.connect();
    const pid = client.pid;
    expect(isAlive(pid)).toBe(true);
    const pending = client.callTool("slow").catch((e: unknown) => e);
    await Promise.all([client.close(), client.close()]);
    await client.close();
    expect(await pending).toBeInstanceOf(McpConnectionError);
    expect((await pending as Error).message).toBe('MCP client for "fake" was closed while tools/call was pending');
    expect(client.state).toBe("closed");
    expect(client.exitInfo).toEqual({ code: 0, signal: null });
    expect(isAlive(pid)).toBe(false);
    await expect(client.listTools()).rejects.toThrow('MCP client for "fake" is closed; cannot send tools/list');
    await expect(client.connect()).rejects.toThrow(McpConnectionError);
  });

  it("closes a client that never connected", async () => {
    const client = track();
    await client.close();
    expect(client.state).toBe("closed");
    await expect(client.connect()).rejects.toThrow(/is closed/);
  });

  it("can be called while connect() is in flight", async () => {
    const client = track();
    const connecting = client.connect();
    const closing = client.close();
    await expect(connecting).rejects.toThrow(/closed while initialize was pending/);
    await closing;
    expect(isAlive(client.pid)).toBe(false);
  });

  it("escalates to SIGTERM, then SIGKILL, when the server ignores EOF", async () => {
    const stubborn = track(fakeServer("stubborn", { FAKE_MCP_IGNORE_EOF: "1" }), { closeTimeoutMs: 150 });
    await stubborn.connect();
    await stubborn.close();
    expect(stubborn.exitInfo).toEqual({ code: null, signal: "SIGTERM" });

    const immortal = track(fakeServer("immortal", { FAKE_MCP_IGNORE_EOF: "1", FAKE_MCP_IGNORE_SIGTERM: "1" }), { closeTimeoutMs: 150 });
    await immortal.connect();
    await immortal.close();
    expect(immortal.exitInfo).toEqual({ code: null, signal: "SIGKILL" });
  });
});

describe("McpStdioClient against a scripted server", () => {
  const logged = () => {
    const logs: string[] = [];
    return { logs, opts: { onLog: (level: McpLogLevel, message: string) => logs.push(`${level}: ${message}`) } };
  };

  it("lists tools across pages, skips unusable entries with a warning, and stops on a repeated cursor", async () => {
    const { logs, opts } = logged();
    const client = track(
      scriptedServer("paged", {
        "tools/list": [
          { result: { tools: [{ name: "a", inputSchema: { type: "object" } }], nextCursor: "p2" } },
          { result: { tools: [{ name: "" }, 42, { name: "b" }, { name: "c", title: "C", description: "d", inputSchema: "nope", outputSchema: { type: "object" }, annotations: { readOnlyHint: true } }], nextCursor: "p2" } },
        ],
      }),
      opts,
    );
    await client.connect();
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["a", "b", "c"]);
    expect(tools[1]?.inputSchema).toEqual({ type: "object", properties: {} });
    expect(tools[2]).toMatchObject({ title: "C", description: "d", outputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
    expect(logs.filter((l) => l.startsWith("warn: ignoring a tools/list entry without a valid name"))).toHaveLength(2);
    expect(logs).toContain('warn: tool "b" has no valid inputSchema; using an empty object schema');
    expect(logs).toContain('warn: tools/list returned a repeated cursor "p2"; stopping pagination');
  });

  it("treats a server without tools/list as having none, and names broken results", async () => {
    const none = track(scriptedServer("resources-only", {}));
    await none.connect();
    expect(await none.listTools()).toEqual([]);
    const broken = track(scriptedServer("broken", { "tools/list": { result: { tools: "nope" } }, "tools/call": { result: 7 } }));
    await broken.connect();
    await expect(broken.listTools()).rejects.toThrow(/sent an invalid tools\/list result/);
    await expect(broken.callTool("x")).rejects.toThrow(/sent an invalid tools\/call result for "x"/);
  });

  it("checks the handshake: an initialize result that is not an object or has no version fails; server info is kept or named", async () => {
    await expect(track(scriptedServer("not-object", { initialize: { result: "hello" } })).connect()).rejects.toThrow(/sent an invalid initialize result \(not an object\)/);
    await expect(track(scriptedServer("no-version", { initialize: { result: { capabilities: {} } } })).connect()).rejects.toThrow(/without protocolVersion/);
    const titled = track(scriptedServer("titled", { initialize: { result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "srv", version: "2", title: "Server Two" } } } }));
    await titled.connect();
    expect(titled.serverInfo).toEqual({ name: "srv", version: "2", title: "Server Two" });
    const anonymous = track(scriptedServer("anonymous", { initialize: { result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} } } }));
    await anonymous.connect();
    expect(anonymous.serverInfo).toEqual({ name: "anonymous", version: "" });
  });

  it("keeps working when a server sends invalid JSON-RPC, batches and blank lines before its answer", async () => {
    const { logs, opts } = logged();
    const seen: McpNotification[] = [];
    const client = track(
      scriptedServer("sloppy", {
        "tools/list": {
          before: ['{"hello":"world"}', "", '[{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"in a batch"}}]', '{"jsonrpc":"2.0","id":999,"result":{}}'],
          result: { tools: [{ name: "a", inputSchema: { type: "object" } }] },
        },
      }),
      { ...opts, onNotification: (n) => seen.push(n) },
    );
    await client.connect();
    expect((await client.listTools()).map((t) => t.name)).toEqual(["a"]);
    expect(logs.some((l) => l.startsWith('warn: ignoring invalid JSON-RPC message') && l.includes('{"hello":"world"}'))).toBe(true);
    expect(logs).toContain("debug: ignoring response for unknown or cancelled request id 999");
    expect(seen).toEqual([{ method: "notifications/message", params: { level: "info", data: "in a batch" } }]);
  });

  it("isolates a notification handler that throws; an unsubscribed one hears nothing", async () => {
    const { logs, opts } = logged();
    const client = track(
      scriptedServer("notifier", { "tools/list": { before: ['{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}'], result: { tools: [] } } }),
      { ...opts, onNotification: () => {
        throw new Error("handler bug");
      } },
    );
    const heard: string[] = [];
    client.onNotification((n) => heard.push(n.method));
    const off = client.onNotification((n) => heard.push(`unsubscribed ${n.method}`));
    off();
    await client.connect();
    expect(await client.listTools()).toEqual([]);
    expect(logs).toContain("warn: notification handler for notifications/tools/list_changed threw: handler bug");
    expect(heard).toEqual(["notifications/tools/list_changed"]);
  });

  it("drops a message over the size limit and still reads the next one", async () => {
    const { logs, opts } = logged();
    const big = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "x".repeat(5000) } });
    const client = track(scriptedServer("chatty", { "tools/list": { before: [big], result: { tools: [] } } }), { ...opts, maxMessageChars: 1000 });
    await client.connect();
    expect(await client.listTools()).toEqual([]);
    expect(logs).toContain(`error: dropped an incoming message of ${big.length} characters (over the size limit)`);
  });

  it("reads a last answer written without a newline just before the server exits", async () => {
    const client = track(scriptedServer("abrupt", { "tools/call": { end: true, result: { content: [{ type: "text", text: "last words" }] } } }));
    await client.connect();
    const r = await client.callTool("x");
    expect(r.content).toEqual([{ type: "text", text: "last words" }]);
    await expect(client.callTool("x")).rejects.toThrow(McpConnectionError);
  });

  it("ignores lines that are not JSON-RPC and keeps waiting for the answer", async () => {
    const { logs, opts } = logged();
    const client = track(scriptedServer("noisy", { "tools/list": [{ raw: "not json at all" }] }), { ...opts, requestTimeoutMs: 300 });
    await client.connect();
    await expect(client.listTools()).rejects.toThrow(/timed out/);
    expect(logs.some((l) => /ignoring|invalid|not JSON/i.test(l))).toBe(true);
  });
});
