import { describe, expect, it } from "vitest";
import { AgentRuntime } from "../agents/runtime.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { conversationText, InMemoryStore, memoryPlugin, parseExtractedMemories } from "./index.js";

describe("parseExtractedMemories", () => {
  it("keeps well-formed JSON lines, clamps fields and caps the count", () => {
    const out = parseExtractedMemories(
      [
        '{"text": "The API runs on Postgres 16", "kind": "fact", "importance": 9}',
        "not json",
        '- {"text": "User prefers Japanese answers", "kind": "preference"}',
        '{"text": "", "kind": "fact"}',
        '{"text": "weird kind", "kind": "secret", "importance": 0}',
        '{"text": "fourth"}',
      ].join("\n"),
      3,
    );
    expect(out.map((m) => [m.text, m.kind, m.importance])).toEqual([
      ["The API runs on Postgres 16", "fact", 5],
      ["User prefers Japanese answers", "preference", 3],
      ["weird kind", "fact", 1],
    ]);
    expect(out[0]?.tags).toEqual(["auto"]);
    expect(parseExtractedMemories("")).toEqual([]);
  });

  it("renders the conversation and clips long ones", () => {
    const text = conversationText("t", [{ role: "user", content: [{ type: "text", text: "x".repeat(20_000) }] }], 1000);
    expect(text.length).toBeLessThan(1100);
    expect(text.startsWith("USER TASK: t")).toBe(true);
  });
});

describe("memoryPlugin extract", () => {
  it("stores extracted memories after a successful run and records the extraction cost", async () => {
    const store = new InMemoryStore();
    const extractor = new ScriptedProvider(['{"text": "Deploys happen on Fridays", "kind": "fact", "importance": 4}']);
    const bus = new EventBus();
    const events: ForgeEvent[] = [];
    bus.on("*", (e) => events.push(e));
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["Noted: deploys are on Fridays."]), bus });
    await runtime.run(
      { name: "ops", instructions: "i", plugins: [memoryPlugin(store, { extract: { provider: extractor } })] },
      "Remember that we deploy on Fridays",
    );
    const all = await store.list();
    expect(all.map((r) => r.text)).toEqual(["Deploys happen on Fridays"]);
    expect(all[0]?.scope).toBe("agent:ops");
    expect(events.some((e) => e.type === "model.response" && e.agent === "ops:memory")).toBe(true);
    expect(events.filter((e) => e.type === "memory.write")).toHaveLength(1);
    expect(extractor.calls[0]?.messages[0]?.content[0]).toMatchObject({ type: "text" });
  });

  it("never fails the run when extraction fails", async () => {
    const store = new InMemoryStore();
    const broken = { name: "broken", complete: async () => { throw new Error("boom"); } };
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["ok"]) });
    const r = await runtime.run({ name: "a", instructions: "i", plugins: [memoryPlugin(store, { extract: { provider: broken } })] }, "x");
    expect(r.status).toBe("ok");
    expect(await store.list()).toEqual([]);
  });
});
