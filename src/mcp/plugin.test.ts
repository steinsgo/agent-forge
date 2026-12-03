import type { McpStdioClient } from "./client.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntime, defineAgent } from "../agents/index.js";
import { ValidationError } from "../core/errors.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { normalizeToolOutput } from "../core/tool.js";
import type { ToolResultBlock } from "../core/types.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { badServer, fakeServer, harness, isAlive } from "./__fixtures__/helpers.js";
import { McpManager, mcpPlugin } from "./plugin.js";

const managers: McpManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
});

function track(manager: McpManager): McpManager {
  managers.push(manager);
  return manager;
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

describe("McpManager", () => {
  it("starts good servers, records failures without throwing, and exposes tools", async () => {
    const bus = new EventBus();
    const logs: ForgeEvent[] = [];
    bus.on("log", (e) => logs.push(e));
    const manager = track(new McpManager([fakeServer("good"), badServer("bad")], { events: bus }));
    expect(manager.started).toBe(false);
    await manager.start();
    await manager.start();
    expect(manager.started).toBe(true);
    expect(manager.serverNames).toEqual(["good", "bad"]);
    expect(manager.connectedServers).toEqual(["good"]);
    expect(manager.failures).toHaveLength(1);
    expect(manager.failures[0]).toMatchObject({ server: "bad", error: expect.stringMatching(/MCP server "bad" failed to start .*ENOENT/) });
    expect(logs.some((e) => e.type === "log" && e.level === "warn" && e.message.includes('MCP server "bad" is unavailable'))).toBe(true);
    expect(logs.some((e) => e.type === "log" && e.message.startsWith("[mcp:good] ignoring non-JSON output"))).toBe(true);

    const names = manager.tools().map((t) => t.spec.name);
    expect(names).toEqual([
      "good__echo",
      "good__add",
      "good__fail",
      "good__slow",
      "good__image",
      "good__crash",
      "good__big",
      "good__stats",
      "good__add_tool",
    ]);
    expect(manager.tools(["bad"])).toEqual([]);
    expect(manager.tools(["good", "good"]).map((t) => t.spec.name)).toEqual(names);
    expect(manager.client("good")?.state).toBe("connected");
    expect(manager.client("bad")).toBeUndefined();
  });

  it("keeps tool names unique across servers and applies per-server tool options", async () => {
    const manager = track(
      new McpManager([fakeServer("x.y"), fakeServer("x_y")], {
        tools: (server) => (server.name === "x.y" ? { include: ["echo", "add"] } : { include: ["echo"], maxOutputChars: 10 }),
      }),
    );
    await manager.start();
    const tools = manager.tools();
    const names = tools.map((t) => t.spec.name);
    expect(names).toHaveLength(3);
    expect(names.slice(0, 2)).toEqual(["x_y__echo", "x_y__add"]);
    expect(names[2]).toMatch(/^x_y__echo_[0-9a-f]{8}$/);
    expect(new Set(names).size).toBe(3);
    for (const n of names) expect(n).toMatch(NAME_RE);
    expect(tools[2]?.spec.description).toBe("[mcp:x_y] Echo the given text back.");
    const out = normalizeToolOutput(await tools[2]!.run({ text: "0123456789abcdef" }, harness().ctx));
    expect(out.content).toBe("0123456789\n\n[output truncated: showing 10 of 16 characters]");
  });

  it("refreshes tools when the server reports a list change", async () => {
    const manager = track(new McpManager([fakeServer("dyn")]));
    await manager.start();
    expect(manager.tools().map((t) => t.spec.name)).not.toContain("dyn__dynamic");
    const addTool = manager.tools().find((t) => t.spec.name === "dyn__add_tool")!;
    expect(await addTool.run({}, harness().ctx)).toBe("added");
    await vi.waitFor(() => expect(manager.tools().map((t) => t.spec.name)).toContain("dyn__dynamic"));
  });

  it("rejects duplicate server names", () => {
    expect(() => new McpManager([fakeServer("a"), fakeServer("a")])).toThrow(ValidationError);
    expect(() => new McpManager([fakeServer("a"), fakeServer("a")])).toThrow('duplicate MCP server name "a"');
  });

  it("closes every server, idempotently, and refuses to start again", async () => {
    const manager = track(new McpManager([fakeServer("one"), fakeServer("two")]));
    await manager.start();
    const pids = ["one", "two"].map((n) => (manager.client(n) as McpStdioClient | undefined)?.pid);
    expect(pids.every((p) => isAlive(p))).toBe(true);
    await Promise.all([manager.close(), manager.close()]);
    await manager.close();
    expect(pids.some((p) => isAlive(p))).toBe(false);
    expect(manager.tools()).toEqual([]);
    await expect(manager.start()).rejects.toThrow("McpManager is closed");
  });

  it("can be closed while starting", async () => {
    const manager = track(new McpManager([fakeServer("early")]));
    const starting = manager.start();
    await manager.close();
    await starting;
    expect(manager.tools()).toEqual([]);
    expect(manager.failures.map((f) => f.server)).toEqual(["early"]);
  });
});

describe("mcpPlugin", () => {
  it("returns the manager's tools and warns about unavailable servers", async () => {
    const manager = track(new McpManager([fakeServer("good"), badServer("bad")]));
    const early = mcpPlugin(manager);
    const pre = harness();
    expect(early.tools!(pre.run)).toEqual([]);
    expect(pre.events.map((e) => (e.type === "log" ? e.message : e.type))).toEqual([
      "mcp: McpManager.start() has not completed; MCP tools are not available yet",
    ]);

    await manager.start();
    const plugin = mcpPlugin(manager, ["good", "bad", "nope"]);
    expect(plugin.name).toBe("mcp");
    const { run, events, ctx } = harness();
    const tools = plugin.tools!(run);
    expect(tools.map((t) => t.spec.name)).toContain("good__echo");
    expect(tools.every((t) => t.spec.name.startsWith("good__"))).toBe(true);
    const warnings = events.flatMap((e) => (e.type === "log" && e.level === "warn" ? [e.message] : []));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^mcp: server "bad" is unavailable: MCP server "bad" failed to start/);
    expect(warnings[1]).toBe('mcp: server "nope" is not configured');
    const echo = tools.find((t) => t.spec.name === "good__echo")!;
    expect(await echo.run({ text: "via plugin" }, ctx)).toBe("via plugin");
    const all = harness();
    expect(mcpPlugin(manager).tools!(all.run)).toHaveLength(9);
    expect(all.events).toHaveLength(1);

    // A server that dies after start keeps its tools (calls fail with a clear error) and is reported.
    const crash = tools.find((t) => t.spec.name === "good__crash")!;
    await expect(crash.run({}, ctx)).rejects.toThrow(/exited with code 3/);
    const later = harness();
    mcpPlugin(manager, ["good"]).tools!(later.run);
    expect(later.events.map((e) => (e.type === "log" ? e.message : e.type))).toEqual([
      'mcp: server "good" is no longer running; its tools will fail',
    ]);
  });

  it("lets an agent call MCP tools through the runtime", async () => {
    const manager = track(new McpManager([fakeServer("calc")]));
    await manager.start();
    const provider = new ScriptedProvider([
      { content: [{ type: "tool_use", id: "t1", name: "calc__add", input: { a: 20, b: 22 } }] },
      "The answer is 42.",
    ]);
    const runtime = new AgentRuntime({ provider, bus: new EventBus() });
    const agent = defineAgent({ name: "mathy", instructions: "Use the calculator.", plugins: [mcpPlugin(manager)] });
    const result = await runtime.run(agent, "what is 20 + 22?");
    expect(result.status).toBe("ok");
    expect(result.output).toBe("The answer is 42.");
    const second = provider.calls[1];
    expect(second?.tools?.map((t) => t.name)).toContain("calc__add");
    const last = second?.messages[second.messages.length - 1];
    expect((last?.content as ToolResultBlock[]).map((b) => [b.toolUseId, b.content, b.isError ?? false])).toEqual([["t1", "42", false]]);
  });
});
