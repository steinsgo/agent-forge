import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { McpServedResult } from "./server.js";
import { serveMcpStdio, type McpStdioServerOptions } from "./stdio-server.js";

type Json = Record<string, unknown>;

function harness(call: McpStdioServerOptions["call"], extra: Partial<McpStdioServerOptions> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: Json[] = [];
  const waiters: (() => void)[] = [];
  let buf = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      replies.push(JSON.parse(buf.slice(0, nl)) as Json);
      buf = buf.slice(nl + 1);
      waiters.splice(0).forEach((w) => w());
    }
  });
  const server = serveMcpStdio({ tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }, { name: "slow", description: "slow", inputSchema: { type: "object" } }], call, input, output, ...extra });
  const send = (m: unknown) => input.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
  const until = async (n: number) => {
    while (replies.length < n) await new Promise<void>((r) => waiters.push(r));
  };
  return { input, server, replies, send, until };
}

const text = (r: Json | undefined) => ((r?.["result"] as Json)["content"] as { text: string }[])[0]?.text;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("serveMcpStdio", () => {
  it("answers initialize, tools/list and tools/call, one JSON line per reply", async () => {
    const h = harness(async (name, input) => ({ content: `${name}:${JSON.stringify(input)}`, isError: false }));
    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    h.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    h.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { a: 1 } } });
    await h.until(3);
    const byId = new Map(h.replies.map((r) => [r["id"], r]));
    expect((byId.get(1)?.["result"] as Json)["protocolVersion"]).toBe("2025-06-18");
    expect(((byId.get(2)?.["result"] as Json)["tools"] as Json[]).map((t) => t["name"])).toEqual(["echo", "slow"]);
    expect(text(byId.get(3))).toBe('echo:{"a":1}');
    expect(h.server.calls).toBe(1);
    h.input.end();
    await h.server.done;
  });

  it("reports bad lines, unknown methods and unknown tools as JSON-RPC errors", async () => {
    const h = harness(async () => ({ content: "x", isError: false }));
    h.send("{not json");
    h.send({ jsonrpc: "2.0", id: 7, method: "resources/list" });
    h.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "nope" } });
    await h.until(3);
    const codes = h.replies.map((r) => [r["id"], (r["error"] as Json)["code"]]);
    expect(codes).toEqual(expect.arrayContaining([[null, -32700], [7, -32601], [8, -32602]]));
    h.input.end();
    await h.server.done;
  });

  it("answers calls as they finish, queues calls over the concurrency limit, and answers a batch with an array", async () => {
    const order: string[] = [];
    const h = harness(
      async (name, input): Promise<McpServedResult> => {
        order.push(`start ${String(input["n"])}`);
        if (name === "slow") await wait(150);
        return { content: `done ${String(input["n"])}`, isError: false };
      },
      { maxConcurrentCalls: 2 },
    );
    h.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: { n: 1 } } });
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { n: 2 } } });
    h.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow", arguments: { n: 3 } } });
    h.send({ jsonrpc: "2.0", id: 4, method: "ping" });
    await h.until(4);
    // The quick call and the ping are not held up by the slow one.
    expect(h.replies.slice(0, 2).map((r) => r["id"]).sort()).toEqual([2, 4]);
    expect(order.slice(0, 2)).toEqual(["start 1", "start 2"]);
    h.send([
      { jsonrpc: "2.0", id: 10, method: "ping" },
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "echo", arguments: { n: 11 } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    await h.until(5);
    const batch = h.replies[4] as unknown as Json[];
    expect(Array.isArray(batch)).toBe(true);
    expect(batch.map((r) => r["id"])).toEqual([10, 11]);
    h.input.end();
    await h.server.done;
  });

  it("aborts a call the client cancels (and sends no reply for it), and aborts everything when the client goes away", async () => {
    const aborted: string[] = [];
    const h = harness(async (_name, input, signal) => {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      aborted.push(String(input["n"]));
      return { content: "stopped", isError: true };
    });
    h.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: { n: 1 } } });
    h.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: { n: 2 } } });
    await wait(50);
    h.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "user pressed stop" } });
    await wait(50);
    expect(aborted).toEqual(["1"]);
    h.send({ jsonrpc: "2.0", id: 3, method: "ping" });
    await h.until(1);
    expect(h.replies.map((r) => r["id"])).toEqual([3]);
    h.input.end();
    await h.server.done;
    expect(aborted).toEqual(["1", "2"]);
    expect(h.replies.map((r) => r["id"])).toEqual([3]);
  });

  it("does not run calls whose id is not a string or number, and close() lets go of an input the client keeps open", async () => {
    let calls = 0;
    const h = harness(async () => {
      calls++;
      return { content: "ran", isError: false };
    });
    h.send({ jsonrpc: "2.0", id: true, method: "tools/call", params: { name: "echo" } });
    h.send({ jsonrpc: "2.0", id: { x: 1 }, method: "tools/call", params: { name: "echo" } });
    await h.until(2);
    expect(h.replies.map((r) => [r["id"], (r["error"] as Json)["code"]])).toEqual([[null, -32600], [null, -32600]]);
    expect(calls).toBe(0);
    await h.server.close(); // e.g. on SIGTERM, with the client still connected
    expect(h.input.destroyed).toBe(true);
  });

  it("serves prompts when given, and says prompts/* is not there otherwise", async () => {
    const without = harness(async () => ({ content: "", isError: false }));
    without.send({ jsonrpc: "2.0", id: 1, method: "prompts/list" });
    await without.until(1);
    expect((without.replies[0]?.["error"] as Json)["code"]).toBe(-32601);
    without.input.end();
    await without.server.done;

    const h = harness(async () => ({ content: "", isError: false }), {
      prompts: {
        list: () => [{ name: "review", description: "Review a change", arguments: [{ name: "task", required: false }] }],
        get: async (name, args) => {
          if (name !== "review") throw new Error(`unknown prompt "${name}"`);
          return { messages: [{ role: "user", content: { type: "text", text: `Review: ${args["task"] ?? ""}` } }] };
        },
      },
    });
    h.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    h.send({ jsonrpc: "2.0", id: 2, method: "prompts/list" });
    h.send({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "review", arguments: { task: "the diff" } } });
    h.send({ jsonrpc: "2.0", id: 4, method: "prompts/get", params: { name: "nope" } });
    await h.until(4);
    const byId = new Map(h.replies.map((r) => [r["id"], r]));
    expect(((byId.get(1)?.["result"] as Json)["capabilities"] as Json)["prompts"]).toEqual({ listChanged: false });
    expect(((byId.get(2)?.["result"] as Json)["prompts"] as Json[]).map((p) => p["name"])).toEqual(["review"]);
    expect(JSON.stringify(byId.get(3)?.["result"])).toContain("Review: the diff");
    expect((byId.get(4)?.["error"] as Json)["message"]).toMatch(/unknown prompt "nope"/);
    h.input.end();
    await h.server.done;
  });
});

