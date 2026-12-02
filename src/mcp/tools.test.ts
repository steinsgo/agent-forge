import { afterAll, describe, expect, it } from "vitest";
import { normalizeToolOutput } from "../core/tool.js";
import { fakeServer, harness } from "./__fixtures__/helpers.js";
import { McpStdioClient } from "./client.js";
import { flattenMcpResult, parseMcpContent, truncateMcpOutput } from "./content.js";
import { mcpToolName, mcpToolsFor, mcpToolsFromList, normalizeMcpInputSchema, type McpToolClient } from "./tools.js";
import type { McpCallToolResult, McpRequestOptions, McpTool } from "./types.js";

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** In-memory client: returns canned results and records calls. */
function fakeClient(name: string, tools: McpTool[], results: Record<string, McpCallToolResult> = {}) {
  const calls: { name: string; args: Record<string, unknown> | undefined; opts: McpRequestOptions | undefined }[] = [];
  const client: McpToolClient = {
    name,
    listTools: async () => tools,
    callTool: async (tool, args, opts) => {
      calls.push({ name: tool, args, opts });
      return results[tool] ?? { content: [{ type: "text", text: `called ${tool}` }], isError: false };
    },
  };
  return { client, calls };
}

const tool = (name: string, extra: Partial<McpTool> = {}): McpTool => ({ name, inputSchema: { type: "object" }, ...extra });

describe("mcpToolName", () => {
  it("prefixes and sanitizes names", () => {
    expect(mcpToolName("github", "create_issue")).toBe("github__create_issue");
    expect(mcpToolName("my server", "files/read.v2")).toBe("my_server__files_read_v2");
    expect(mcpToolName("", "plain-name")).toBe("plain-name");
    expect(mcpToolName("srv", "日本")).toBe("srv____");
  });

  it("truncates long names with a stable hash suffix", () => {
    const long = "x".repeat(80);
    const a = mcpToolName("server", long);
    expect(a).toHaveLength(64);
    expect(a).toMatch(NAME_RE);
    expect(a).toMatch(/^server__x+_[0-9a-f]{8}$/);
    expect(mcpToolName("server", long)).toBe(a);
    expect(mcpToolName("server", `${long}y`)).not.toBe(a);
  });

  it("keeps names unique within a taken set", () => {
    const taken = new Set<string>();
    const names = ["a.b", "a_b", "a b", "a_b"].map((n) => mcpToolName("s", n, taken));
    expect(names[0]).toBe("s__a_b");
    expect(new Set(names).size).toBe(4);
    for (const n of names) expect(n).toMatch(NAME_RE);
    expect([...taken].sort()).toEqual([...names].sort());
  });
});

describe("normalizeMcpInputSchema", () => {
  it("guarantees an object schema and drops malformed fields", () => {
    expect(normalizeMcpInputSchema({ properties: { a: { type: "string" } } })).toEqual({ type: "object", properties: { a: { type: "string" } } });
    expect(normalizeMcpInputSchema({ type: "string", required: "a", properties: [] })).toEqual({ type: "object" });
    expect(normalizeMcpInputSchema(undefined)).toEqual({ type: "object", properties: {} });
    const schema = { type: "object", properties: {}, required: ["x"], $defs: { y: {} } };
    expect(normalizeMcpInputSchema(schema)).toEqual(schema);
  });
});

describe("mcpToolsFromList", () => {
  it("wraps tools with prefixed names, tagged descriptions and passthrough schemas", () => {
    const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
    const { client } = fakeClient("search", []);
    const tools = mcpToolsFromList(client, [tool("query", { description: "Search the index.", inputSchema: schema }), tool("titled", { title: "Titled tool" }), tool("bare")]);
    expect(tools.map((t) => t.spec)).toEqual([
      { name: "search__query", description: "[mcp:search] Search the index.", inputSchema: schema },
      { name: "search__titled", description: "[mcp:search] Titled tool", inputSchema: { type: "object" } },
      { name: "search__bare", description: "[mcp:search] MCP tool bare", inputSchema: { type: "object" } },
    ]);
  });

  it("applies prefix, include and exclude", async () => {
    const list = [tool("a"), tool("b"), tool("c")];
    const { client } = fakeClient("srv", list);
    expect((await mcpToolsFor(client, { prefix: "x", include: ["a", "c"] })).map((t) => t.spec.name)).toEqual(["x__a", "x__c"]);
    expect((await mcpToolsFor(client, { exclude: ["b"] })).map((t) => t.spec.name)).toEqual(["srv__a", "srv__c"]);
    expect((await mcpToolsFor(client, { prefix: "" })).map((t) => t.spec.name)).toEqual(["a", "b", "c"]);
  });

  it("calls the original MCP tool name and passes the abort signal", async () => {
    const { client, calls } = fakeClient("my.server", [tool("do.thing")]);
    const [t] = mcpToolsFromList(client, [tool("do.thing")]);
    const { ctx } = harness();
    const signal = new AbortController().signal;
    expect(t?.spec.name).toBe("my_server__do_thing");
    expect(await t?.run({ x: 1 }, { ...ctx, signal })).toBe("called do.thing");
    expect(calls).toEqual([{ name: "do.thing", args: { x: 1 }, opts: { signal } }]);
  });

  it("flattens content and maps isError", async () => {
    const blob = Buffer.from("binary!").toString("base64");
    const results: Record<string, McpCallToolResult> = {
      mixed: {
        isError: false,
        content: [
          { type: "text", text: "first" },
          { type: "image", data: Buffer.alloc(1000).toString("base64"), mimeType: "image/png" },
          { type: "audio", data: Buffer.alloc(3).toString("base64"), mimeType: "audio/wav" },
          { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "file text" } },
          { type: "resource", resource: { uri: "file:///b.bin", mimeType: "application/octet-stream", blob } },
          { type: "resource_link", uri: "https://example.com/doc", name: "doc" },
          { type: "text", text: "" },
          { type: "unknown", originalType: "hologram", raw: { type: "hologram" } },
        ],
      },
      broken: { isError: true, content: [{ type: "text", text: "bad input" }] },
      structured: { isError: false, content: [], structuredContent: { ok: true } },
      empty: { isError: false, content: [] },
    };
    const { client } = fakeClient("s", [], results);
    const tools = mcpToolsFromList(client, ["mixed", "broken", "structured", "empty"].map((n) => tool(n)));
    const { ctx } = harness();
    const run = async (i: number) => normalizeToolOutput(await tools[i]!.run({}, ctx));
    expect(await run(0)).toEqual({
      content: [
        "first",
        "[image: image/png, 1000 bytes omitted]",
        "[audio: audio/wav, 3 bytes omitted]",
        "file text",
        "[resource: file:///b.bin (application/octet-stream), 7 bytes omitted]",
        "[resource: https://example.com/doc]",
        "[unsupported content: hologram]",
      ].join("\n\n"),
    });
    expect(await run(1)).toEqual({ content: "bad input", isError: true });
    expect(await run(2)).toEqual({ content: '{\n  "ok": true\n}' });
    expect(await run(3)).toEqual({ content: "(no content)" });
  });

  it("caps output at maxOutputChars with a notice", async () => {
    const { client } = fakeClient("s", [], { big: { isError: false, content: [{ type: "text", text: "y".repeat(1000) }] } });
    const [t] = mcpToolsFromList(client, [tool("big")], { maxOutputChars: 100 });
    const out = await t!.run({}, harness().ctx);
    expect(out).toBe(`${"y".repeat(100)}\n\n[output truncated: showing 100 of 1000 characters]`);
  });
});

describe("content helpers", () => {
  it("parses untrusted content items", () => {
    expect(parseMcpContent({ type: "text", text: "a", annotations: {} })).toEqual({ type: "text", text: "a" });
    expect(parseMcpContent({ type: "image", data: "AAAA" })).toEqual({ type: "image", data: "AAAA", mimeType: "application/octet-stream" });
    expect(parseMcpContent({ type: "resource_link", uri: "u", name: "n", size: 3 })).toEqual({ type: "resource_link", uri: "u", name: "n" });
    expect(parseMcpContent({ type: "resource", resource: { uri: "u", text: "t" } })).toEqual({ type: "resource", resource: { uri: "u", text: "t" } });
    expect(parseMcpContent({ type: "text", text: 5 })).toMatchObject({ type: "unknown", originalType: "text" });
    expect(parseMcpContent({ type: "video" })).toMatchObject({ type: "unknown", originalType: "video" });
    expect(parseMcpContent("x")).toMatchObject({ type: "unknown", originalType: "string", raw: "x" });
  });

  it("truncates without splitting surrogate pairs", () => {
    expect(truncateMcpOutput("abc", 3)).toBe("abc");
    expect(truncateMcpOutput("a😀b", 2)).toBe("a\n\n[output truncated: showing 1 of 4 characters]");
    expect(flattenMcpResult({ isError: true, content: [] })).toBe("(the tool reported an error without details)");
  });
});

describe("mcpToolsFor with a real server", () => {
  const client = new McpStdioClient(fakeServer());
  afterAll(() => client.close());

  it("discovers and runs tools end to end", async () => {
    await client.connect();
    const tools = await mcpToolsFor(client, { include: ["echo", "add", "fail", "image"] });
    expect(tools.map((t) => t.spec.name)).toEqual(["fake__echo", "fake__add", "fake__fail", "fake__image"]);
    for (const t of tools) expect(t.spec.inputSchema.type).toBe("object");
    const { ctx } = harness();
    const byName = (n: string) => tools.find((t) => t.spec.name === n)!;
    expect(await byName("fake__echo").run({ text: "hello" }, ctx)).toBe("hello");
    expect(await byName("fake__add").run({ a: 1, b: 2 }, ctx)).toBe("3");
    expect(await byName("fake__fail").run({}, ctx)).toEqual({ content: "something went wrong", isError: true });
    expect(await byName("fake__image").run({}, ctx)).toBe("[image: image/png, 16 bytes omitted]\n\na tiny square");
  });
});
