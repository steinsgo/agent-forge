import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolSpec } from "../core/types.js";
import { startMcpToolServer, type McpToolServer } from "./server.js";

let server: McpToolServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const tools: ToolSpec[] = [
  { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "boom", description: "Throws", inputSchema: { type: "object" } },
];

async function start() {
  const seen: [string, Record<string, unknown>][] = [];
  server = await startMcpToolServer({
    tools,
    instructions: "Use these tools.",
    call: async (name, input) => {
      seen.push([name, input]);
      if (name === "boom") throw new Error("kaput");
      return { content: `echo: ${String(input["text"] ?? "")}`, isError: false };
    },
  });
  return { s: server, seen };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON-RPC replies in assertions
type Reply = { result: any; error: { code: number; message: string } } & Record<string, unknown>;
const json = async (r: Promise<Response>): Promise<Reply> => (await (await r).json()) as Reply;

const rpc = (s: McpToolServer, body: unknown, headers: Record<string, string> = {}) =>
  fetch(s.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${s.token}`, ...headers }, body: JSON.stringify(body) });

describe("MCP tool server (streamable HTTP)", () => {
  it("initializes, lists tools and serves calls", async () => {
    const { s, seen } = await start();
    const init = await json(rpc(s, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }));
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "agent-forge" }, instructions: "Use these tools." });
    expect((await rpc(s, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await json(rpc(s, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(["echo", "boom"]);
    const call = await json(rpc(s, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } }));
    expect(call.result).toEqual({ content: [{ type: "text", text: "echo: hi" }], isError: false });
    const thrown = await json(rpc(s, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boom" } }));
    expect(thrown.result).toMatchObject({ isError: true, content: [{ text: "Error: kaput" }] });
    expect(seen).toEqual([["echo", { text: "hi" }], ["boom", {}]]);
    expect(s.calls).toBe(2);
  });

  it("answers protocol errors, pings and batches", async () => {
    const { s } = await start();
    expect((await json(rpc(s, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } }))).error.code).toBe(-32602);
    expect((await json(rpc(s, { jsonrpc: "2.0", id: 2, method: "resources/list" }))).error.code).toBe(-32601);
    expect((await json(rpc(s, { jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "1999-01-01" } }))).result.protocolVersion).toBe("2025-06-18");
    const batch: unknown = await json(rpc(s, [{ jsonrpc: "2.0", id: 5, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]));
    expect(batch).toEqual([{ jsonrpc: "2.0", id: 5, result: {} }]);
    const bad = await fetch(s.url, { method: "POST", headers: { authorization: `Bearer ${s.token}` }, body: "{not json" });
    expect(bad.status).toBe(400);
  });

  it("rejects requests without the token, from browsers, for other hosts or methods", async () => {
    const { s } = await start();
    expect((await rpc(s, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await rpc(s, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await fetch(s.url, { headers: { authorization: `Bearer ${s.token}` } })).status).toBe(405);
    const port = new URL(s.url).port;
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: `evil.example:${port}`, authorization: `Bearer ${s.token}` } }, (res) => resolve(res.statusCode ?? 0));
      r.on("error", reject);
      r.end("{}");
    });
    expect(status).toBe(421);
  });
});
