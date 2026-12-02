import { beforeEach, describe, expect, it } from "vitest";
import { ForgeError } from "../core/errors.js";
import { EventBus } from "../core/events.js";
import type { ForgeEvent } from "../core/events.js";
import { ToolInputError, normalizeToolOutput } from "../core/tool.js";
import type { Tool, ToolContext } from "../core/tool.js";
import { estimateTokens } from "../tokens/estimate.js";
import { InMemoryStore } from "./store.js";
import { memoryTools } from "./tools.js";

let events: ForgeEvent[];
let ctx: ToolContext;
let store: InMemoryStore;
let tools: Tool[];

beforeEach(() => {
  const bus = new EventBus();
  events = [];
  bus.on("*", (e) => events.push(e));
  ctx = { traceId: "t", runId: "r", agent: "a", events: bus.withContext({ traceId: "t", runId: "r", agent: "a" }) };
  store = new InMemoryStore();
  tools = memoryTools(store, { writeScope: "agent:a", readScopes: ["global"] });
});

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = tools.find((t) => t.spec.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return normalizeToolOutput(await tool.run(input, ctx)).content;
}

const ofType = <T extends ForgeEvent["type"]>(type: T) =>
  events.filter((e): e is Extract<ForgeEvent, { type: T }> => e.type === type);

describe("memoryTools", () => {
  it("exposes remember, recall and forget", () => {
    expect(tools.map((t) => t.spec.name)).toEqual(["remember", "recall", "forget"]);
    for (const t of tools) {
      expect(t.spec.description.length).toBeGreaterThan(20);
      expect(t.spec.inputSchema.additionalProperties).toBe(false);
    }
    expect(tools[0]?.spec.inputSchema.required).toEqual(["text"]);
  });

  it("remember writes to the write scope, reports created/updated and emits memory.write", async () => {
    const out = await call("remember", { text: "User prefers pnpm", kind: "preference", tags: ["Tooling"], importance: 4 });
    const [record] = await store.list();
    expect(record).toMatchObject({
      scope: "agent:a",
      kind: "preference",
      tags: ["tooling"],
      importance: 4,
      source: { runId: "r", agent: "a" },
    });
    expect(out).toBe(`Saved new memory ${record?.id}.`);
    expect(await call("remember", { text: "user prefers pnpm." })).toMatch(/^Updated existing memory mem_\S+ \(near-duplicate/);
    expect(await store.list()).toHaveLength(1);

    const writes = ofType("memory.write");
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ memoryId: record?.id, scope: "agent:a", traceId: "t", runId: "r", agent: "a" });
  });

  it("remember rejects bad input without writing", async () => {
    await expect(call("remember", {})).rejects.toThrow(ToolInputError);
    await expect(call("remember", { text: 42 })).rejects.toThrow(/"text"/);
    await expect(call("remember", { text: "x", kind: "secret" })).rejects.toThrow(/"kind" must be one of/);
    await expect(call("remember", { text: "x", tags: "nope" })).rejects.toThrow(/"tags"/);
    await expect(call("remember", { text: "x", importance: 9 })).rejects.toThrow(/between 1 and 5/);
    await expect(call("remember", { text: "x", importance: "high" })).rejects.toThrow(/"importance"/);
    await expect(call("remember", { text: "x".repeat(4001) })).rejects.toThrow(/limit is 4000/);
    expect(await store.list()).toEqual([]);
    expect(ofType("memory.write")).toEqual([]);
  });

  it("recall searches the read scopes plus the write scope and emits memory.recall", async () => {
    await store.add({ text: "Global: the API is rate limited to 100 rps", scope: "global" });
    await store.add({ text: "My notes: API retries use exponential backoff", scope: "agent:a" });
    await store.add({ text: "Other agent: API keys rotate weekly", scope: "agent:b" });

    const out = await call("recall", { query: "API" });
    expect(out.startsWith("<memory>\n")).toBe(true);
    expect(out).toContain("|global|");
    expect(out).toContain("|agent:a|");
    expect(out).not.toContain("agent:b");
    expect(ofType("memory.recall")[0]).toMatchObject({
      query: "API",
      hits: 2,
      estTokens: estimateTokens(out),
      runId: "r",
      agent: "a",
    });

    expect((await call("recall", { query: "API", k: 1 })).split("\n")).toHaveLength(3); // open, 1 line, close
    expect(await call("recall", { query: "kubernetes" })).toBe("No relevant memories found.");
    expect(ofType("memory.recall").at(-1)).toMatchObject({ query: "kubernetes", hits: 0 });
    await expect(call("recall", {})).rejects.toThrow(ToolInputError);
    await expect(call("recall", { query: "API", k: "all" })).rejects.toThrow(/"k"/);
  });

  it("recall respects its token budget", async () => {
    for (let i = 0; i < 10; i++) {
      await store.add({ text: `Budget memory ${i} item${i}: ${"padding words for length ".repeat(4)}`, scope: "agent:a" });
    }
    tools = memoryTools(store, { writeScope: "agent:a", readScopes: [], maxTokens: 120 });
    const out = await call("recall", { query: "budget memory", k: 10 });
    expect(estimateTokens(out)).toBeLessThanOrEqual(120);
    expect(out).toMatch(/more memories omitted: token budget/);
  });

  it("forget deletes only within the write scope", async () => {
    const own = (await store.add({ text: "Own scratch memory", scope: "agent:a" })).record;
    const shared = (await store.add({ text: "Shared global memory", scope: "global" })).record;
    const foreign = (await store.add({ text: "Another agent's memory", scope: "agent:b" })).record;

    await expect(call("forget", { id: shared.id })).rejects.toThrow(/only memories in "agent:a" can be forgotten/);
    await expect(call("forget", { id: shared.id })).rejects.toBeInstanceOf(ForgeError);
    await expect(call("forget", { id: shared.id })).rejects.toMatchObject({ code: "forbidden" });
    await expect(call("forget", { id: foreign.id })).rejects.toThrow(`no memory with id "${foreign.id}"`);
    await expect(call("forget", { id: "mem_missing" })).rejects.toThrow(ToolInputError);
    await expect(call("forget", {})).rejects.toThrow(ToolInputError);

    expect(await call("forget", { id: own.id })).toBe(`Forgot memory ${own.id}.`);
    expect(await store.get(own.id)).toBeUndefined();
    expect(await store.get(shared.id)).toBeDefined();
    expect(await store.get(foreign.id)).toBeDefined();
    expect(ofType("log").some((e) => e.message.includes(own.id))).toBe(true);
  });
});
