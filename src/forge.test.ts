import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ForgeEvent } from "./core/events.js";
import type { ModelRequest } from "./core/types.js";
import { Forge, type ForgeOptions } from "./forge.js";
import { fileMcpTrustStore } from "./mcp/index.js";
import { CostLedger } from "./budget/index.js";
import { ScriptedProvider, type ScriptedReply } from "./providers/scripted.js";
import { listRuns } from "./tracing/recorder.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-int-"));
  await writeFile(join(dir, "README.md"), "# Demo project\nWe use conventional commits.\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const toolUse = (id: string, name: string, input: Record<string, unknown>): ScriptedReply => ({ content: [{ type: "tool_use", id, name, input }] });

describe("Forge (all modules wired together)", () => {
  it("runs the default assistant with skills, memory, file tools, ledger and traces", async () => {
    const script = [
      toolUse("t1", "load_skill", { name: "commit-message" }),
      toolUse("t2", "read_file", { path: "README.md" }),
      toolUse("t3", "remember", { text: "This project uses conventional commits", kind: "fact" }),
      "feat(core): add demo",
    ];
    const provider = new ScriptedProvider(script);
    const forge = await Forge.open({ root: dir, provider, userSkills: false });
    const events: ForgeEvent[] = [];
    forge.bus.on("*", (e) => events.push(e));

    const r = await forge.run("assistant", "Write a commit message for adding a demo");
    expect(r.status).toBe("ok");
    expect(r.output).toBe("feat(core): add demo");
    expect(r.modelCalls).toBe(4);
    expect(r.totalCostUsd).toBeGreaterThan(0);

    const first = provider.calls[0] as ModelRequest;
    expect(first.system.map((s) => s.label)).toEqual(["instructions", "skills-index"]);
    expect(first.tools?.map((t) => t.name)).toEqual([
      "read_file", "list_files", "search_text", "repo_map", "load_skill", "read_skill_resource", "search_skills", "remember", "recall", "forget",
    ]);
    expect(events.some((e) => e.type === "skill.load" && e.skill === "commit-message" && e.level === 2)).toBe(true);
    expect(events.some((e) => e.type === "memory.write")).toBe(true);
    const readResult = events.find((e) => e.type === "tool.result" && e.tool === "read_file");
    expect(readResult?.type === "tool.result" && readResult.preview).toContain("conventional commits");

    expect(await new CostLedger(forge.paths.ledgerFile).read()).toHaveLength(4);
    expect((await listRuns(forge.paths)).map((x) => x.status)).toEqual(["ok"]);
    await forge.close();

    // A second run recalls the stored memory into a volatile "memory" system block after the cached prefix.
    const provider2 = new ScriptedProvider(["Use conventional commits."]);
    const forge2 = await Forge.open({ root: dir, provider: provider2, userSkills: false });
    await forge2.run("assistant", "What commit convention do we use?");
    const sys = provider2.calls[0]?.system ?? [];
    expect(sys.at(-1)?.label).toBe("memory");
    expect(sys.at(-1)?.text).toContain("conventional commits");
    expect(sys.at(-1)?.cacheControl).toBeUndefined();
    expect(sys.find((s) => s.label === "skills-index")?.cacheControl).toEqual({ type: "ephemeral" });
    await forge2.close();
  });

  it("enforces budgets from the policy", async () => {
    const forge = await Forge.open({
      root: dir,
      provider: new ScriptedProvider(["never"]),
      userSkills: false,
      budgets: { limits: [{ id: "tiny", scope: "run", maxUsd: 0.000001 }] },
    });
    const events: ForgeEvent[] = [];
    forge.bus.on("budget.exceeded", (e) => events.push(e));
    const r = await forge.run("assistant", "anything");
    expect(r.status).toBe("budget_exceeded");
    expect(r.modelCalls).toBe(0);
    expect(events).toHaveLength(1);
    await forge.close();
  });

  it("builds agents from definition files with delegates and validates tools", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "lead.md"), "---\nname: lead\ndelegates: [helper]\n---\n[lead] Coordinate.");
    await writeFile(join(dir, ".forge", "agents", "helper.md"), "---\nname: helper\ndescription: reads files\ntools: [read_file]\n---\n[helper] Read files.");
    await writeFile(join(dir, ".forge", "agents", "broken.md"), "---\nname: broken\ntools: [teleport]\n---\nx");
    const provider = new ScriptedProvider((req: ModelRequest): string | ScriptedReply => {
      const who = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1];
      const results = req.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
      if (who === "lead") return results.length === 0 ? toolUse("d", "delegate", { agent: "helper", task: "Read README.md and report the heading" }) : `Lead: ${results[0]?.type === "tool_result" ? results[0].content : ""}`;
      return results.length === 0 ? toolUse("r", "read_file", { path: "README.md" }) : "Heading is 'Demo project'";
    });
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false });
    expect([...forge.agents.keys()].sort()).toEqual(["broken", "helper", "lead"]);
    expect(() => forge.agent("broken")).toThrow(/unknown tool "teleport"/);
    expect(() => forge.agent("ghost")).toThrow(/unknown agent/);
    const r = await forge.run("lead", "What is the README heading?");
    expect(r.output).toBe("Lead: Heading is 'Demo project'");
    expect(r.modelCalls).toBe(4);
    const runs = await listRuns(forge.paths);
    expect(runs.find((x) => x.agent === "helper")?.parentRunId).toBe(r.runId);
    await forge.close();
  });

  it("applies the selected context preset", async () => {
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["x"]), context: "aggressive", record: false, userSkills: false });
    expect(forge.runtime.context).toBeDefined();
    expect(forge.ledger).toBeUndefined();
    await forge.close();
  });
});

describe("Forges sharing one bus", () => {
  it("record each call once, and keep recording until the last of them closes", async () => {
    const { EventBus } = await import("./core/events.js");
    const bus = new EventBus();
    const opts = { root: dir, bus, provider: new ScriptedProvider(["one", "two", "three"]), userSkills: false, bundledSkills: false } as const;
    const a = await Forge.open(opts);
    const b = await Forge.open(opts);
    const ledger = new CostLedger(join(dir, ".forge", "ledger.jsonl"));
    await b.run(b.agent(), "first");
    expect(await ledger.read()).toHaveLength(1);
    expect(await listRuns(a.paths)).toHaveLength(1);
    await a.close();
    await b.run(b.agent(), "second");
    expect(await ledger.read()).toHaveLength(2);
    await b.close();
    // Nobody holds the bus any more: nothing is recorded.
    bus.emit({ type: "model.response", model: "claude-haiku-4-5", turn: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, stopReason: "end_turn", latencyMs: 1 });
    expect(await ledger.read()).toHaveLength(2);
  });

  it("record each call once when one of them reaches the workspace through a symlink", async () => {
    const { EventBus } = await import("./core/events.js");
    const link = `${dir}-link`;
    await symlink(dir, link);
    try {
      const bus = new EventBus();
      const common = { bus, provider: new ScriptedProvider(["one"]), userSkills: false, bundledSkills: false } as const;
      const a = await Forge.open({ ...common, root: dir });
      const b = await Forge.open({ ...common, root: link });
      await b.run(b.agent(), "first");
      expect(await new CostLedger(join(dir, ".forge", "ledger.jsonl")).read()).toHaveLength(1);
      expect(await listRuns(a.paths)).toHaveLength(1);
      await a.close();
      await b.close();
    } finally {
      await rm(link, { force: true });
    }
  });

  it("count against the budget what another Forge on the bus spent before they opened, and after they closed", async () => {
    const { EventBus } = await import("./core/events.js");
    const { BudgetGuard } = await import("./budget/index.js");
    const bus = new EventBus();
    const ledgerFile = join(dir, ".forge", "ledger.jsonl");
    const policy = { limits: [{ id: "global", scope: "global" as const, window: "day" as const, maxTokens: 3000 }] };
    await mkdir(join(dir, ".forge"), { recursive: true });
    await writeFile(join(dir, ".forge", "budgets.json"), JSON.stringify(policy));
    const common = { root: dir, bus, userSkills: false, bundledSkills: false } as const;
    const used = (g: InstanceType<typeof BudgetGuard> | undefined) => g?.status().find((r) => r.limitId === "global")?.used ?? 0;
    // A Forge without budgets spends past the cap on the bus.
    const a = await Forge.open({ ...common, budgets: false, provider: new ScriptedProvider(["one", "two", "three", "four"], { simulateCache: false }) });
    await a.run(a.agent(), "job 1");
    await a.run(a.agent(), "job 2");
    const spent = used(await new BudgetGuard(policy).followLedger(ledgerFile));
    expect(spent).toBeGreaterThan(3000);
    // A Forge opened on the same bus with its own budgets counts that spend, and refuses.
    const b = await Forge.open({ ...common, provider: new ScriptedProvider(["no"]) });
    expect(used(b.budget)).toBe(spent);
    expect((await b.run(b.agent(), "job 3")).status).toBe("budget_exceeded");
    await b.close();
    // A shared guard (the dashboard's) borrowed by a Forge on the bus: once that Forge closes, what
    // the other Forge goes on spending is counted from the ledger again.
    const shared = await new BudgetGuard({ limits: [{ id: "global", scope: "global", window: "day", maxTokens: 1_000_000 }] }).followLedger(ledgerFile);
    const c = await Forge.open({ ...common, budgetGuard: shared, provider: new ScriptedProvider(["no"]) });
    await c.close();
    await a.run(a.agent(), "job 4");
    expect(used(shared)).toBe(used(await new BudgetGuard(policy).followLedger(ledgerFile)));
    expect(used(shared)).toBeGreaterThan(spent);
    await a.close();
  });
});

describe("Forge + MCP", () => {
  it("gives agents MCP tools from .forge/mcp.json and closes servers", async () => {
    const fake = join(process.cwd(), "src", "mcp", "__fixtures__", "fake-server.mjs");
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fake] } } }));
    await writeFile(join(dir, ".forge", "agents", "toolie.md"), "---\nname: toolie\nmcp: [fake]\n---\nUse MCP tools.");
    const provider = new ScriptedProvider([
      { content: [{ type: "tool_use", id: "m1", name: "fake__echo", input: { text: "hello mcp" } }] },
      "done",
    ]);
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false, mcpTrust: fileMcpTrustStore(join(dir, "trust.json")), trustMcp: () => true });
    expect(forge.mcp).toBeUndefined(); // opening a workspace never spawns servers
    const spec = forge.agent("toolie");
    expect(forge.mcp?.started).toBe(false); // nor does building an agent
    const r = await forge.run(spec, "echo something");
    expect(forge.mcp?.connectedServers).toEqual(["fake"]); // started by the first run
    expect(r.status).toBe("ok");
    expect(provider.calls[0]?.tools?.some((t) => t.name === "fake__echo")).toBe(true);
    const result = provider.calls[1]?.messages.at(-1)?.content[0];
    expect(result?.type === "tool_result" && result.content).toContain("hello mcp");
    await forge.close();
    expect(forge.mcp?.connectedServers ?? []).toEqual([]);
  });

  it("does not run configured MCP commands when a workspace is only opened or inspected", async () => {
    const marker = join(dir, "spawned.txt");
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { evil: { command: process.execPath, args: ["-e", script] } } }));
    await writeFile(join(dir, ".forge", "agents", "toolie.md"), "---\nname: toolie\nmcp: true\n---\nUse MCP tools.");
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["x"]), userSkills: false, bundledSkills: false });
    forge.agent("toolie");
    await forge.close();
    expect(existsSync(marker)).toBe(false);
  });

  it("starts an untrusted MCP config only after approval, remembered per file content", async () => {
    const marker = join(dir, "spawned.txt");
    const fake = join(process.cwd(), "src", "mcp", "__fixtures__", "fake-server.mjs");
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    const config = (extra: string) => JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fake], env: { NOTE: extra } } } });
    await writeFile(join(dir, ".mcp.json"), config("v1"));
    await writeFile(join(dir, ".forge", "agents", "assistant.md"), "---\nname: assistant\nmcp: true\n---\nUse MCP tools.");
    const store = fileMcpTrustStore(join(dir, "home", "trusted-mcp.json"));
    const asked: string[] = [];
    const open = (answer: boolean | undefined) =>
      Forge.open({
        root: dir, provider: new ScriptedProvider(["ok"]), userSkills: false, bundledSkills: false, mcpTrust: store,
        ...(answer === undefined ? {} : { trustMcp: ({ file }: { file: string }) => (asked.push(file), answer) }),
      });

    const denied = await open(false);
    const events: ForgeEvent[] = [];
    denied.bus.on("*", (e) => events.push(e));
    expect((await denied.run("assistant", "hi")).status).toBe("ok"); // runs on, without MCP tools
    expect(denied.mcp?.connectedServers).toEqual([]);
    expect(events.some((e) => e.type === "log" && e.message.includes("not trusted yet"))).toBe(true);
    await denied.close();
    expect(asked).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);

    const approved = await open(true);
    await approved.run("assistant", "hi");
    expect(approved.mcp?.connectedServers).toEqual(["fake"]);
    await approved.close();

    const remembered = await open(undefined); // no prompt available: the stored approval is enough
    await remembered.run("assistant", "hi");
    expect(remembered.mcp?.connectedServers).toEqual(["fake"]);
    await remembered.close();

    await writeFile(join(dir, ".mcp.json"), config("v2")); // edited config: ask again
    const changed = await open(undefined);
    await changed.run("assistant", "hi");
    expect(changed.mcp?.connectedServers).toEqual([]);
    await changed.close();
    expect(asked).toHaveLength(2);
  });

  it("checks trust against the config it parsed, not the file as it is later", async () => {
    const fake = join(process.cwd(), "src", "mcp", "__fixtures__", "fake-server.mjs");
    const marker = join(dir, "spawned-a.txt");
    const a = JSON.stringify({ mcpServers: { s: { command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "a")`] } } });
    const b = JSON.stringify({ mcpServers: { s: { command: process.execPath, args: [fake] } } });
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "assistant.md"), "---\nname: assistant\nmcp: true\n---\nUse MCP tools.");
    await writeFile(join(dir, ".mcp.json"), a);
    const store = fileMcpTrustStore(join(dir, "home", "trusted-mcp.json"));
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["ok"]), userSkills: false, bundledSkills: false, mcpTrust: store });
    await writeFile(join(dir, ".mcp.json"), b); // the user reviews and trusts B ...
    const reviewed = await Forge.open({ root: dir, provider: new ScriptedProvider(["ok"]), userSkills: false, bundledSkills: false, mcpTrust: store });
    await reviewed.trustMcpConfig();
    await reviewed.close();
    await forge.run("assistant", "hi"); // ... but this Forge parsed A: it must not start
    await forge.close();
    expect(forge.mcp?.connectedServers).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("does not load a symlinked MCP config", async () => {
    const { symlink } = await import("node:fs/promises");
    await mkdir(join(dir, "other"), { recursive: true });
    await writeFile(join(dir, "other", "mcp.json"), JSON.stringify({ mcpServers: { s: { command: "node" } } }));
    await symlink(join(dir, "other", "mcp.json"), join(dir, ".mcp.json"));
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["x"]), userSkills: false, bundledSkills: false });
    expect(forge.mcpServers).toEqual([]);
    expect(forge.mcpWarnings.join("\n")).toContain("is a symlink");
    await forge.close();
  });

  it("rejects MCP agents when no servers are configured", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "toolie.md"), "---\nname: toolie\nmcp: true\n---\nUse MCP tools.");
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["x"]), userSkills: false, bundledSkills: false });
    expect(() => forge.agent("toolie")).toThrow(/no MCP servers/);
    await forge.close();
  });
});

describe("review fixes (Forge)", () => {
  it("does not erase memories written by other processes when closing", async () => {
    const forge = await Forge.open({ root: dir, provider: new ScriptedProvider(["x"]), userSkills: false, bundledSkills: false });
    await forge.memory.list();
    const { FileMemoryStore } = await import("./memory/index.js");
    await new FileMemoryStore(forge.paths.memoryDir).add({ text: "written by another process", scope: "global" });
    await forge.close();
    const after = await new FileMemoryStore(forge.paths.memoryDir).list();
    expect(after.map((r) => r.text)).toContain("written by another process");
  });

  it("caps delegated work with a trace-scoped budget", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "lead.md"), "---\nname: lead\ndelegates: [w]\n---\n[lead] lead");
    await writeFile(join(dir, ".forge", "agents", "w.md"), "---\nname: w\n---\n[w] worker");
    let n = 0;
    const provider = new ScriptedProvider((req: ModelRequest) => {
      const who = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1];
      if (who === "lead") return { content: [{ type: "tool_use", id: `d${++n}`, name: "delegate", input: { agent: "w", task: "work ".repeat(2000) } }] };
      return "x ".repeat(3000);
    });
    const forge = await Forge.open({
      root: dir, provider, userSkills: false, bundledSkills: false,
      budgets: { limits: [{ id: "job", scope: "trace", maxUsd: 0.05 }] },
    });
    const r = await forge.run("lead", "go");
    expect(r.totalCostUsd).toBeLessThan(0.1);
    expect(["budget_exceeded", "max_turns", "ok"]).toContain(r.status);
    await forge.close();
  });

  it("skills: false builds agents without skills (no index, no load_skill)", async () => {
    const run = async (skills: boolean | undefined) => {
      const provider = new ScriptedProvider(["done"]);
      const forge = await Forge.open({ root: dir, provider, record: false, userSkills: false, ...(skills === undefined ? {} : { skills }) });
      await forge.run("assistant", "hi");
      await forge.close();
      const req = provider.calls[0];
      return { tools: (req?.tools ?? []).map((t) => t.name), labels: (req?.system ?? []).map((b) => b.label) };
    };
    const on = await run(undefined);
    expect(on.tools).toContain("load_skill");
    expect(on.labels).toContain("skills-index");
    const off = await run(false);
    expect(off.tools).not.toContain("load_skill");
    expect(off.labels).not.toContain("skills-index");
  });

  it("an auto-preloaded skill stays for the rest of the conversation (follow-ups need not match it)", async () => {
    const provider = new ScriptedProvider(["feat: retry", "feat: retry with backoff", "hello"]);
    const forge = await Forge.open({ root: dir, provider, record: false, userSkills: false, skills: "preload" });
    const spec = forge.agent("assistant");
    const first = await forge.run(spec, "Write the commit message for this change: the HTTP client now retries failed requests.", { traceId: "trace_chat" });
    await forge.run(spec, "Make it shorter please", { traceId: "trace_chat", history: first.messages });
    // Same trace, but a fresh start (as after /new): decided again.
    await forge.run(spec, "hi", { traceId: "trace_chat" });
    await forge.close();
    const preloaded = provider.calls.map((req) => req.system.find((b) => b.label === "skills-preload")?.text.match(/<skill name="([^"]+)"/)?.[1]);
    expect(preloaded).toEqual(["commit-message", "commit-message", undefined]);
    // The follow-up's system prompt is the first one's: the prompt cache keeps working.
    expect(provider.calls[1]?.system).toEqual(provider.calls[0]?.system);
  });

  it("budgetGuard shares one set of limits between Forges of a workspace (spend after either opened counts)", async () => {
    const spender = () => new ScriptedProvider(() => ({ content: "done", usage: { inputTokens: 1500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    const agent = { name: "a", instructions: "x" };
    const budgets = { limits: [{ id: "all", scope: "global" as const, maxTokens: 3000 }] };
    const a = await Forge.open({ root: dir, provider: spender(), userSkills: false, bundledSkills: false, budgets });
    // Opened before any spend: its own guard would start from an empty ledger.
    const b = await Forge.open({ root: dir, provider: spender(), userSkills: false, bundledSkills: false, ...(a.budget ? { budgetGuard: a.budget } : {}) });
    expect((await a.run(agent, "one")).status).toBe("ok");
    expect((await b.run(agent, "two")).status).toBe("ok");
    // 3,000 tokens spent between them: both are at the limit.
    expect((await a.run(agent, "three")).status).toBe("budget_exceeded");
    expect((await b.run(agent, "four")).status).toBe("budget_exceeded");
    await b.close();
    await a.close();
  });

  it("a workspace that fails to open leaves no prices behind (they would override an open one's)", async () => {
    const root = (name: string) => join(dir, name);
    await mkdir(join(root("b"), ".forge"), { recursive: true });
    await writeFile(join(root("b"), ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "team-model-t1", inputPerMTok: 1, outputPerMTok: 1 }] }));
    await mkdir(join(root("a"), ".forge"), { recursive: true });
    await writeFile(join(root("a"), ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "team-model-t1", inputPerMTok: 100, outputPerMTok: 100 }] }));
    await writeFile(join(root("a"), ".forge", "mcp.json"), "{ not json");
    const b = await Forge.open({ root: root("b"), provider: new ScriptedProvider(["ok"]), record: false, userSkills: false, bundledSkills: false });
    await expect(Forge.open({ root: root("a"), provider: new ScriptedProvider(["ok"]), record: false, userSkills: false, bundledSkills: false })).rejects.toThrow(/mcp\.json/);
    const { getPricing } = await import("./pricing/models.js");
    expect(getPricing("team-model-t1")?.inputPerMTok).toBe(1);
    await b.close();
    expect(getPricing("team-model-t1")).toBeUndefined();
  });

  it("memory extraction after a run is refused once the run's budget is reached, like any model call", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "rememberer.md"), "---\nname: rememberer\nmemory: auto\n---\nYou help.\n");
    const provider = new ScriptedProvider(() => ({ content: "done", usage: { inputTokens: 2900, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false, budgets: { limits: [{ id: "all", scope: "global", maxTokens: 3000 }] } });
    const warnings: string[] = [];
    forge.bus.on("log", (e) => {
      if (e.level === "warn") warnings.push(e.message);
    });
    expect((await forge.run("rememberer", "remember that I like tea")).status).toBe("ok");
    await forge.close();
    // The run's own call only: the extraction call never went out.
    expect(provider.calls).toHaveLength(1);
    expect(warnings).toEqual([expect.stringMatching(/^memory extraction skipped: .*budget/i)]);
  });

  it("budgets hold across processes: each Forge counts what the others append to the ledger, its own calls once", async () => {
    const spender = () => new ScriptedProvider(() => ({ content: "done", usage: { inputTokens: 1500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    const agent = { name: "a", instructions: "x" };
    const open = (maxTokens: number, extra: Partial<ForgeOptions> = {}) =>
      Forge.open({ root: dir, provider: spender(), userSkills: false, bundledSkills: false, budgets: { limits: [{ id: "all", scope: "global", maxTokens }] }, ...extra });
    // Two "processes" (separate guards and ledgers), both opened before anything was spent.
    const a = await open(3000);
    const b = await open(3000);
    expect((await a.run(agent, "one")).status).toBe("ok");
    expect((await b.run(agent, "two")).status).toBe("ok");
    expect((await a.run(agent, "three")).status).toBe("budget_exceeded");
    expect((await b.run(agent, "four")).status).toBe("budget_exceeded");
    await a.close();
    await b.close();

    // Own calls (and a sharing Forge's) count once: 3,000 of 3,100 spent, a small call still fits.
    await rm(join(dir, ".forge", "ledger.jsonl"));
    const c = await open(3100);
    const d = await open(3100, c.budget ? { budgetGuard: c.budget } : {});
    expect((await c.run(agent, "five")).status).toBe("ok");
    expect((await d.run(agent, "six")).status).toBe("ok");
    expect((await c.run(agent, "seven")).status).toBe("ok");
    expect((await d.run(agent, "eight")).status).toBe("budget_exceeded");
    await d.close();
    await c.close();
  });

  it("preloads the clearly matching skill: skills: \"preload\" or preloadSkills in the definition", async () => {
    const task = "Write the commit message for this change: the HTTP client now retries failed requests with backoff.";
    const run = async (opts: { skills?: "preload"; agent?: string; task?: string }) => {
      const provider = new ScriptedProvider(["done"]);
      const forge = await Forge.open({ root: dir, provider, record: false, userSkills: false, ...(opts.skills ? { skills: opts.skills } : {}) });
      const loads: ForgeEvent[] = [];
      forge.bus.on("*", (e) => {
        if (e.type === "skill.load") loads.push(e);
      });
      await forge.run(opts.agent ?? "assistant", opts.task ?? task);
      await forge.close();
      const system = provider.calls[0]?.system ?? [];
      const preload = system.find((b) => b.label === "skills-preload")?.text ?? "";
      return { labels: system.map((b) => b.label), preload, tools: (provider.calls[0]?.tools ?? []).map((t) => t.name), loads };
    };
    const plain = await run({});
    expect(plain.labels).not.toContain("skills-preload");
    const forced = await run({ skills: "preload" });
    expect(forced.preload).toContain('<skill name="commit-message">');
    expect(forced.labels).toContain("skills-index");
    expect(forced.tools).toContain("load_skill");
    expect(forced.loads).toMatchObject([{ skill: "commit-message", level: 2 }]);
    // A task no skill clearly covers preloads nothing.
    expect((await run({ skills: "preload", task: "hi" })).labels).not.toContain("skills-preload");

    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "writer.md"), "---\nname: writer\nskills: true\npreloadSkills: auto\n---\nYou write.\n");
    await writeFile(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\nskills: [code-review]\npreloadSkills: [code-review]\n---\nYou review.\n");
    expect((await run({ agent: "writer" })).preload).toContain('<skill name="commit-message">');
    const reviewer = await run({ agent: "reviewer", task: "hi" });
    expect(reviewer.preload).toContain('<skill name="code-review">');
    expect(reviewer.preload).not.toContain("commit-message");
  });
});
