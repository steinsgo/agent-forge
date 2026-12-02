import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import type { ForgeEvent } from "../core/events.js";
import type { RunInfo, RunOutcome } from "../core/plugin.js";
import type { ToolContext } from "../core/tool.js";
import { emptyUsage } from "../core/types.js";
import { estimateTokens } from "../tokens/estimate.js";
import { FileMemoryStore } from "./file-store.js";
import { memoryPlugin } from "./plugin.js";
import { InMemoryStore } from "./store.js";
import type { MemoryStore } from "./types.js";

let bus: EventBus;
let events: ForgeEvent[];
let store: InMemoryStore;

beforeEach(() => {
  bus = new EventBus();
  events = [];
  bus.on("*", (e) => events.push(e));
  store = new InMemoryStore();
});

const ofType = <T extends ForgeEvent["type"]>(type: T) =>
  events.filter((e): e is Extract<ForgeEvent, { type: T }> => e.type === type);

function runInfo(over: Partial<RunInfo> = {}): RunInfo {
  const agent = over.agent ?? "coder";
  const ctx = { traceId: "t", runId: "r", agent };
  return {
    ...ctx,
    task: "Fix the flaky postgres integration test",
    model: "claude-opus-5-5",
    events: bus.withContext(ctx),
    ...over,
  };
}

function outcome(over: Partial<RunOutcome> = {}): RunOutcome {
  return {
    status: "ok",
    output: "Added a retry around the connection setup.",
    messages: [],
    usage: emptyUsage(),
    costUsd: 0,
    turns: 2,
    ...over,
  };
}

function toolContext(run: RunInfo): ToolContext {
  return { traceId: run.traceId, runId: run.runId, agent: run.agent, events: run.events };
}

async function seed(s: MemoryStore): Promise<void> {
  await s.add({ text: "Postgres integration tests need the docker compose stack", scope: "project" });
  await s.add({ text: "Coder agent: flaky tests usually come from shared fixtures", scope: "agent:coder" });
  await s.add({ text: "Reviewer agent: postgres migrations need two approvals", scope: "agent:reviewer" });
  await s.add({ text: "The office coffee machine is on floor 3", scope: "global" });
}

describe("memoryPlugin", () => {
  it("recalls relevant memories from the default scopes into a memory system block", async () => {
    await seed(store);
    const plugin = memoryPlugin(store);
    expect(plugin.name).toBe("memory");

    const blocks = (await plugin.systemBlocks?.(runInfo())) ?? [];
    expect(blocks).toHaveLength(1);
    const [block] = blocks;
    expect(block?.label).toBe("memory");
    expect(block?.text.startsWith("<memory>\n")).toBe(true);
    expect(block?.text).toContain("docker compose stack"); // project
    expect(block?.text).toContain("shared fixtures"); // agent:coder
    expect(block?.text).not.toContain("migrations"); // agent:reviewer is not readable
    expect(block?.text).not.toContain("coffee"); // irrelevant

    expect(ofType("memory.recall")).toEqual([
      expect.objectContaining({
        query: "Fix the flaky postgres integration test",
        hits: 2,
        estTokens: estimateTokens(block?.text ?? ""),
        traceId: "t",
        runId: "r",
        agent: "coder",
      }),
    ]);
  });

  it("returns no block when nothing is relevant, and skips recall when autoRecall is 0", async () => {
    await seed(store);
    expect(await memoryPlugin(store).systemBlocks?.(runInfo({ task: "Write a haiku about autumn" }))).toEqual([]);
    expect(ofType("memory.recall")).toEqual([expect.objectContaining({ hits: 0, estTokens: 0 })]);

    expect(await memoryPlugin(store, { autoRecall: 0 }).systemBlocks?.(runInfo())).toEqual([]);
    expect(ofType("memory.recall")).toHaveLength(1);
  });

  it("honors autoRecall k, maxTokens and custom scopes", async () => {
    await seed(store);
    const one = (await memoryPlugin(store, { autoRecall: 1 }).systemBlocks?.(runInfo())) ?? [];
    expect(one[0]?.text.split("\n")).toHaveLength(3);

    for (let i = 0; i < 8; i++) {
      await store.add({ text: `Flaky test note ${i} case${i}: ${"details about the failure ".repeat(4)}`, scope: "project" });
    }
    const tight = (await memoryPlugin(store, { maxTokens: 90, autoRecall: 10 }).systemBlocks?.(runInfo())) ?? [];
    expect(estimateTokens(tight[0]?.text ?? "")).toBeLessThanOrEqual(90);
    expect(ofType("memory.recall").at(-1)?.estTokens).toBe(estimateTokens(tight[0]?.text ?? ""));

    const custom = memoryPlugin(store, { readScopes: (run) => [`agent:${run.agent}`], writeScope: "team" });
    const reviewerBlocks = (await custom.systemBlocks?.(runInfo({ agent: "reviewer" }))) ?? [];
    expect(reviewerBlocks[0]?.text).toContain("migrations");
    expect(reviewerBlocks[0]?.text).not.toContain("docker compose");
  });

  it("provides memory tools bound to the run's agent scope", async () => {
    const run = runInfo();
    const tools = memoryPlugin(store).tools?.(run) ?? [];
    expect(tools.map((t) => t.spec.name)).toEqual(["remember", "recall", "forget"]);
    await tools[0]?.run({ text: "Prefer table-driven tests" }, toolContext(run));
    expect(await store.list()).toEqual([expect.objectContaining({ scope: "agent:coder", source: { runId: "r", agent: "coder" } })]);

    const teamTools = memoryPlugin(store, { writeScope: () => "team", readScopes: [] }).tools?.(run) ?? [];
    await teamTools[0]?.run({ text: "Team convention: squash merges only" }, toolContext(run));
    expect(await store.list({ scope: "team" })).toHaveLength(1);
    expect(await teamTools[1]?.run({ query: "squash merges" }, toolContext(run))).toContain("|team|");

    expect(memoryPlugin(store, { tools: false }).tools?.(run)).toEqual([]);
  });

  it("records an episode after successful runs when enabled", async () => {
    const plugin = memoryPlugin(store, { recordEpisodes: true });
    await plugin.onRunEnd?.(runInfo(), outcome());
    const [episode] = await store.list();
    expect(episode).toMatchObject({
      kind: "episode",
      scope: "agent:coder",
      text: "Task: Fix the flaky postgres integration test → Outcome: Added a retry around the connection setup.",
      source: { runId: "r", agent: "coder" },
    });
    expect(ofType("memory.write")).toEqual([
      expect.objectContaining({ memoryId: episode?.id, scope: "agent:coder", runId: "r" }),
    ]);

    await plugin.onRunEnd?.(runInfo({ task: "Another task: deploy the api" }), outcome({ status: "error" }));
    await plugin.onRunEnd?.(runInfo({ task: "Budget run: deploy the api" }), outcome({ status: "budget_exceeded" }));
    await memoryPlugin(store).onRunEnd?.(runInfo({ task: "Default plugins do not record" }), outcome());
    expect(await store.list()).toHaveLength(1);
  });

  it("clips long tasks and outputs in episodes", async () => {
    const plugin = memoryPlugin(store, { recordEpisodes: true });
    const task = "Refactor the billing module\n" + "carefully ".repeat(40);
    await plugin.onRunEnd?.(runInfo({ task, runId: "r2" }), outcome({ output: "Done. " + "Changed many files. ".repeat(40) }));
    await plugin.onRunEnd?.(runInfo({ task: "Silent maintenance task", runId: "r3" }), outcome({ output: "" }));
    const texts = (await store.list()).map((r) => r.text);

    const long = texts.find((t) => t.startsWith("Task: Refactor"));
    const match = /^Task: (.*) → Outcome: (.*)$/.exec(long ?? "");
    expect(match?.[1]).toMatch(/^Refactor the billing module carefully .*…$/);
    expect(match?.[1]?.length).toBe(200);
    expect(match?.[2]).toMatch(/^Done\. Changed many files\. .*…$/);
    expect(match?.[2]?.length).toBe(300);
    expect(texts).toContain("Task: Silent maintenance task → Outcome: (no output)");
  });

  it("never fails the run when the store fails", async () => {
    const boom = () => Promise.reject(new Error("disk unavailable"));
    const failing: MemoryStore = { add: boom, update: boom, delete: boom, get: boom, list: boom, search: boom };
    const plugin = memoryPlugin(failing, { recordEpisodes: true });
    expect(await plugin.systemBlocks?.(runInfo())).toEqual([]);
    await expect(plugin.onRunEnd?.(runInfo(), outcome())).resolves.toBeUndefined();
    const warnings = ofType("log").filter((e) => e.level === "warn");
    expect(warnings.map((e) => e.message)).toEqual([
      "memory auto-recall failed: disk unavailable",
      "memory episode not recorded: disk unavailable",
    ]);
  });

  it("works end to end with a file store across runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forge-memory-plugin-"));
    try {
      const first = memoryPlugin(new FileMemoryStore(dir), { recordEpisodes: true });
      const run1 = runInfo({ task: "Set up the postgres test database" });
      await first.tools?.(run1)[0]?.run({ text: "Postgres test database listens on port 5433", kind: "fact" }, toolContext(run1));
      await first.onRunEnd?.(run1, outcome({ output: "Database ready on 5433." }));

      const second = memoryPlugin(new FileMemoryStore(dir));
      const blocks = (await second.systemBlocks?.(runInfo({ task: "Why does the postgres test database refuse connections?" }))) ?? [];
      expect(blocks[0]?.text).toContain("listens on port 5433");
      expect(blocks[0]?.text).toContain("[episode|agent:coder|");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
