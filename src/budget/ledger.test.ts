import { appendFile, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../core/errors.js";
import { EventBus } from "../core/events.js";
import type { Usage } from "../core/types.js";
import {
  CostLedger,
  LedgerSnapshot,
  cacheSavingsOf,
  filterLedger,
  simulatedSpend,
  summarizeLedger,
  unpricedCalls,
  type LedgerEntry,
  type LedgerFilter,
  type LedgerGroupBy,
} from "./index.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-ledger-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): Usage {
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function entry(over: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    ts: "2026-12-02T10:00:00.000Z",
    model: "claude-opus-5-5",
    usage: usage(100, 10),
    costUsd: 0.001,
    latencyMs: 100,
    turn: 1,
    stopReason: "end_turn",
    ...over,
  };
}

describe("CostLedger", () => {
  it("records every model.response with its run context, and stops on detach", async () => {
    const file = join(dir, ".forge", "ledger.jsonl");
    const bus = new EventBus();
    const ledger = new CostLedger(file).attach(bus);
    const lead = bus.withContext({ traceId: "tr_1", runId: "run_1", agent: "lead" });
    const worker = lead.child({ runId: "run_2", parentRunId: "run_1", agent: "worker" });

    lead.emit({ type: "model.request", model: "claude-opus-5-5", turn: 1, segments: { base: 10 }, estInputTokens: 10 });
    lead.emit({
      type: "model.response", model: "claude-opus-5-5", turn: 1, usage: usage(1_000, 200, 5_000, 300),
      costUsd: 0.0123, stopReason: "tool_use", latencyMs: 850, text: "confidential answer", ts: "2026-12-02T10:00:00.000Z",
    });
    worker.emit({
      type: "model.response", model: "claude-haiku-4-5", turn: 2, usage: usage(50, 20),
      costUsd: 0.00015, stopReason: "end_turn", latencyMs: 120,
    });
    lead.emit({ type: "log", level: "info", message: "not a model call" });
    ledger.detach();
    lead.emit({ type: "model.response", model: "claude-opus-5-5", turn: 3, usage: usage(1, 1), costUsd: 1, stopReason: "end_turn", latencyMs: 1 });

    const entries = await ledger.read();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      ts: "2026-12-02T10:00:00.000Z", traceId: "tr_1", runId: "run_1", agent: "lead", model: "claude-opus-5-5",
      usage: usage(1_000, 200, 5_000, 300), costUsd: 0.0123, latencyMs: 850, turn: 1, stopReason: "tool_use", writer: ledger.writer, callId: expect.stringMatching(/^call_/),
    });
    expect(entries[1]).toMatchObject({
      traceId: "tr_1", runId: "run_2", parentRunId: "run_1", agent: "worker", model: "claude-haiku-4-5", turn: 2,
    });
    expect(Date.parse(entries[1]?.ts ?? "")).not.toBeNaN();
    const raw = await readFile(file, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(2);
    expect(raw).not.toContain("confidential answer");
  });

  it("filters by time range (since inclusive, until exclusive), agent, model, trace and run", async () => {
    const ledger = new CostLedger(join(dir, "ledger.jsonl"));
    const entries = [
      entry({ ts: "2026-12-01T09:00:00.000Z", agent: "a", model: "claude-opus-5-5", traceId: "t1", runId: "r1" }),
      entry({ ts: "2026-12-01T23:59:59.999Z", agent: "b", model: "claude-haiku-4-5", traceId: "t1", runId: "r2" }),
      entry({ ts: "2026-12-02T00:00:00.000Z", agent: "a", model: "claude-haiku-4-5", traceId: "t2", runId: "r3" }),
      entry({ ts: "2026-12-03T12:00:00.000Z", agent: "b", model: "claude-opus-5-5", traceId: "t3", runId: "r4" }),
    ];
    for (const e of entries) ledger.record(e);
    const runs = async (filter: LedgerFilter): Promise<Array<string | undefined>> =>
      (await ledger.read(filter)).map((e) => e.runId);

    expect(await runs({})).toEqual(["r1", "r2", "r3", "r4"]);
    expect(await runs({ since: "2026-12-02" })).toEqual(["r3", "r4"]);
    expect(await runs({ until: "2026-12-02" })).toEqual(["r1", "r2"]);
    expect(await runs({ since: new Date("2026-12-01T12:00:00Z"), until: new Date("2026-12-03T12:00:00Z") })).toEqual(["r2", "r3"]);
    // Bounds are compared as instants: 01:00+02:00 is 23:00Z on the previous day.
    expect(await runs({ since: "2026-12-02T01:00:00+02:00" })).toEqual(["r2", "r3", "r4"]);
    expect(await runs({ agent: "a" })).toEqual(["r1", "r3"]);
    expect(await runs({ model: "claude-haiku-4-5" })).toEqual(["r2", "r3"]);
    expect(await runs({ agent: "b", model: "claude-opus-5-5" })).toEqual(["r4"]);
    expect(await runs({ traceId: "t1" })).toEqual(["r1", "r2"]);
    expect(await runs({ runId: "r3" })).toEqual(["r3"]);
    expect(await runs({ agent: "nobody" })).toEqual([]);
    expect(filterLedger(entries, { since: "2026-12-03", agent: "b" }).map((e) => e.runId)).toEqual(["r4"]);

    await expect(ledger.read({ since: "last tuesday" })).rejects.toThrow(ValidationError);
    expect(() => filterLedger(entries, { until: new Date("nope") })).toThrow(/invalid until date/);
    await expect(ledger.read({ since: "7 days" })).rejects.toThrow(/or a time ago such as 30m, 24h, 7d, 2w/);
  });

  it("takes a time ago for since/until: 30m, 24h, 7d, 2w", () => {
    const at = (msAgo: number, runId: string) => entry({ ts: new Date(Date.now() - msAgo).toISOString(), runId });
    const hour = 3_600_000;
    const recent = [at(10 * 60_000, "10min"), at(5 * hour, "5h"), at(3 * 24 * hour, "3d"), at(10 * 24 * hour, "10d"), at(20 * 24 * hour, "20d")];
    const ids = (f: Parameters<typeof filterLedger>[1]) => filterLedger(recent, f).map((e) => e.runId);
    expect(ids({ since: "30m" })).toEqual(["10min"]);
    expect(ids({ since: "24h" })).toEqual(["10min", "5h"]);
    expect(ids({ since: "7d" })).toEqual(["10min", "5h", "3d"]);
    // Upper case is not a unit: "1M" (a month?) must not quietly mean one minute.
    expect(() => ids({ since: "1M" })).toThrow(/or a time ago such as 30m, 24h, 7d, 2w/);
    expect(ids({ since: "2w" })).toEqual(["10min", "5h", "3d", "10d"]);
    expect(ids({ since: "1.5h" })).toEqual(["10min"]);
    expect(ids({ since: "2w", until: "7d" })).toEqual(["10d"]);
  });

  it("returns [] for a missing file and skips unusable lines", async () => {
    const file = join(dir, "ledger.jsonl");
    const ledger = new CostLedger(file);
    expect(await ledger.read()).toEqual([]);

    ledger.record(entry({ runId: "kept" }));
    await appendFile(
      file,
      [
        '"not an object"',
        '{"ts":"not a date","model":"m","usage":{},"costUsd":1}',
        '{"ts":"2026-12-02T00:00:00Z","model":"m","costUsd":1}',
        '{"ts":"2026-12-02T00:00:00Z","model":"m","usage":{},"costUsd":"1"}',
        // Hand-written / imported line: missing counters default to 0.
        '{"ts":"2026-12-02T11:00:00Z","model":"claude-opus-5-5","usage":{"inputTokens":5},"costUsd":0.5,"agent":"imported"}',
      ].join("\n") + "\n",
      "utf8",
    );
    await appendFile(file, '{"ts":"2026-12-02T12:00:00Z","model":', "utf8"); // torn last line

    const read = await ledger.read();
    expect(read.map((e) => e.runId ?? e.agent)).toEqual(["kept", "imported"]);
    expect(read[1]).toEqual({
      ts: "2026-12-02T11:00:00Z", agent: "imported", model: "claude-opus-5-5", usage: usage(5, 0),
      costUsd: 0.5, latencyMs: 0, turn: 0, stopReason: "end_turn",
    });
  });

  it("summarizes straight from the file", async () => {
    const ledger = new CostLedger(join(dir, "ledger.jsonl"));
    ledger.record(entry({ agent: "a", costUsd: 0.25 }));
    ledger.record(entry({ agent: "b", costUsd: 0.5, ts: "2026-12-03T00:00:00.000Z" }));
    const summary = await ledger.summarize("agent", { until: "2026-12-03" });
    expect(summary.rows.map((r) => r.key)).toEqual(["a"]);
    expect(summary.totals.costUsd).toBe(0.25);
  });
});

describe("LedgerSnapshot", () => {
  const lineOf = (runId: string) => `${JSON.stringify(entry({ runId }))}\n`;
  it("reads only what was appended, and starts over when the file is replaced or rewritten", async () => {
    const file = join(dir, "ledger.jsonl");
    const snap = new LedgerSnapshot(file);
    const ids = async () => (await snap.read()).map((e) => e.runId);
    expect(await ids()).toEqual([]); // no file yet
    await writeFile(file, lineOf("r1") + "not json\n" + lineOf("r2"));
    expect(await ids()).toEqual(["r1", "r2"]);
    // A line written in two parts is read once it is complete.
    const third = lineOf("r3");
    await appendFile(file, third.slice(0, 20));
    expect(await ids()).toEqual(["r1", "r2"]);
    await appendFile(file, third.slice(20));
    expect(await ids()).toEqual(["r1", "r2", "r3"]);
    // Rotated: a new file at the path.
    await rename(file, join(dir, "ledger.1.jsonl"));
    await writeFile(file, lineOf("n1"));
    expect(await ids()).toEqual(["n1"]);
    // Rewritten in place, longer than before.
    await writeFile(file, lineOf("w1") + lineOf("w2") + lineOf("w3"));
    expect(await ids()).toEqual(["w1", "w2", "w3"]);
    // An absurd line is dropped, the next one kept; the same entries as CostLedger.read for the rest.
    await appendFile(file, `{"ts":"${"x".repeat(2 * 1024 * 1024)}"}\n` + lineOf("w4"));
    expect(await ids()).toEqual(["w1", "w2", "w3", "w4"]);
    await rm(file);
    expect(await ids()).toEqual([]);
  });

  it("reads one at a time (overlapping reads used to read the same bytes twice) and parses like CostLedger.read", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, Array.from({ length: 50 }, (_, i) => lineOf(`r${i}`)).join(""));
    const snap = new LedgerSnapshot(file);
    const [a, b] = await Promise.all([snap.read(), snap.read()]);
    expect([a.length, b.length]).toEqual([50, 50]);
    await appendFile(file, Array.from({ length: 10 }, (_, i) => lineOf(`n${i}`)).join(""));
    const [c, d, e] = await Promise.all([snap.read(), snap.read(), snap.read()]);
    expect([c.length, d.length, e.length]).toEqual([60, 60, 60]);
    expect(c.map((x) => x.runId)).toEqual((await new CostLedger(file).read()).map((x) => x.runId));
    // A BOM before the first line, and a last line with no newline yet: counted, and once only
    // when forge's writer later puts the missing newline in front of its next line.
    const bom = join(dir, "bom.jsonl");
    await writeFile(bom, `\uFEFF${lineOf("b1")}${lineOf("b2").trimEnd()}`);
    const snapBom = new LedgerSnapshot(bom);
    expect((await snapBom.read()).map((x) => x.runId)).toEqual(["b1", "b2"]);
    const { appendJsonlSync } = await import("../storage/jsonl.js");
    appendJsonlSync(bom, entry({ runId: "b3" }));
    expect((await snapBom.read()).map((x) => x.runId)).toEqual(["b1", "b2", "b3"]);
    expect((await new CostLedger(bom).read()).map((x) => x.runId)).toEqual(["b1", "b2", "b3"]);
  });

  it("matches CostLedger.read on a real ledger", async () => {
    const file = join(dir, "ledger.jsonl");
    const bus = new EventBus();
    const ledger = new CostLedger(file).attach(bus);
    const snap = new LedgerSnapshot(file);
    for (let i = 0; i < 5; i++) {
      bus.emit({ type: "model.response", traceId: "t", runId: `run_${i}`, agent: "a", model: "claude-haiku-4-5", turn: 1, usage: usage(100 * i, 10), costUsd: 0.001 * i, stopReason: "end_turn", latencyMs: 5 });
      expect(await snap.read()).toEqual(await ledger.read());
    }
    ledger.detach();
  });
});

describe("summarizeLedger", () => {
  // Opus 5.5: input $4/MTok, cache read $0.20/MTok. Haiku 4.5: $1 / $0.10.
  const entries: LedgerEntry[] = [
    entry({
      ts: "2026-12-02T10:15:00.000Z", agent: "lead", model: "claude-opus-5-5", traceId: "t1", runId: "r1",
      usage: usage(1_000, 500, 9_000, 0), costUsd: 0.02, latencyMs: 1_000,
    }),
    entry({
      ts: "2026-12-02T10:45:00.000Z", agent: "lead", model: "claude-opus-5-5", traceId: "t1", runId: "r1",
      usage: usage(2_000, 500, 0, 2_000), costUsd: 0.03, latencyMs: 3_000,
    }),
    entry({
      ts: "2026-12-02T11:05:00.000Z", agent: "worker", model: "claude-haiku-4-5", traceId: "t1", runId: "r2",
      usage: usage(500, 100, 500, 0), costUsd: 0.001, latencyMs: 200,
    }),
    // No agent/trace/run, unpriced model, and a local offset that is still Dec 1 in UTC.
    entry({ ts: "2026-12-02T01:30:00+03:00", model: "local-llama", usage: usage(100, 10, 1_000, 0), costUsd: 0, latencyMs: 50 }),
  ];

  it("groups by agent with cost-desc rows, cache hit rate, savings and latency", () => {
    const { rows, totals } = summarizeLedger(entries, "agent");
    expect(rows.map((r) => r.key)).toEqual(["lead", "worker", "(none)"]);

    const [lead, worker, none] = rows;
    expect(lead).toMatchObject({ calls: 2, usage: usage(3_000, 1_000, 9_000, 2_000), avgLatencyMs: 2_000 });
    expect(lead?.costUsd).toBeCloseTo(0.05, 10);
    expect(lead?.cacheHitRate).toBeCloseTo(9_000 / 14_000, 10);
    expect(lead?.cacheSavingsUsd).toBeCloseTo((9_000 * (4 - 0.2)) / 1e6, 12); // $0.0342
    expect(worker?.cacheHitRate).toBeCloseTo(0.5, 10);
    expect(worker?.cacheSavingsUsd).toBeCloseTo((500 * (1 - 0.1)) / 1e6, 12);
    expect(none).toMatchObject({ calls: 1, costUsd: 0, cacheSavingsUsd: 0 });
    expect(none?.cacheHitRate).toBeCloseTo(1_000 / 1_100, 10);

    expect(totals).toMatchObject({ key: "total", calls: 4, usage: usage(3_600, 1_110, 10_500, 2_000), avgLatencyMs: 1_062.5 });
    expect(totals.costUsd).toBeCloseTo(0.051, 10);
    expect(totals.cacheSavingsUsd).toBeCloseTo(0.0342 + 0.00045, 12);
    expect(totals.cacheHitRate).toBeCloseTo(10_500 / 16_100, 10);
  });

  it("groups by model, trace and run", () => {
    expect(summarizeLedger(entries, "model").rows.map((r) => [r.key, r.calls])).toEqual([
      ["claude-opus-5-5", 2], ["claude-haiku-4-5", 1], ["local-llama", 1],
    ]);
    expect(summarizeLedger(entries, "trace").rows.map((r) => [r.key, r.calls])).toEqual([["t1", 3], ["(none)", 1]]);
    expect(summarizeLedger(entries, "run").rows.map((r) => [r.key, r.calls])).toEqual([["r1", 2], ["r2", 1], ["(none)", 1]]);
  });

  it("groups by UTC day and hour in chronological order", () => {
    const days = summarizeLedger(entries, "day").rows;
    expect(days.map((r) => [r.key, r.calls])).toEqual([["2026-12-01", 1], ["2026-12-02", 3]]);
    expect(days[1]?.costUsd).toBeCloseTo(0.051, 10);
    expect(summarizeLedger(entries, "hour").rows.map((r) => [r.key, r.calls])).toEqual([
      ["2026-12-01T22", 1], ["2026-12-02T10", 2], ["2026-12-02T11", 1],
    ]);
  });

  it("handles empty input and rejects unknown groupings", () => {
    expect(summarizeLedger([], "agent")).toEqual({
      rows: [],
      totals: { key: "total", calls: 0, usage: usage(0, 0), costUsd: 0, cacheHitRate: 0, cacheSavingsUsd: 0, avgLatencyMs: 0 },
    });
    expect(() => summarizeLedger(entries, "week" as unknown as LedgerGroupBy)).toThrow(ValidationError);
  });
});

describe("cacheSavingsOf", () => {
  it("prices cache reads against full input for claude-opus-5-5", () => {
    expect(cacheSavingsOf("claude-opus-5-5", usage(0, 0, 1_000_000))).toBeCloseTo(3.8, 10);
    expect(cacheSavingsOf("us.anthropic.claude-opus-5-5", usage(0, 0, 1_000_000))).toBeCloseTo(3.8, 10);
    expect(cacheSavingsOf("claude-opus-5-5", usage(1_000, 0, 0, 1_000))).toBe(0);
    expect(cacheSavingsOf("some-unpriced-model", usage(0, 0, 1_000_000))).toBe(0);
  });

  it("uses the long-context tier when the prompt crosses its threshold", () => {
    // Haiku 5.5: $0.10 / $0.01 up to 100K prompt tokens, $0.50 / $0.05 above.
    expect(cacheSavingsOf("claude-haiku-5-5", usage(0, 0, 100_000))).toBeCloseTo(0.009, 12);
    expect(cacheSavingsOf("claude-haiku-5-5", usage(1, 0, 100_000))).toBeCloseTo(0.045, 12);
  });
});

describe("calls without a price", () => {
  it("are marked in the ledger and called out by forge ledger and the dashboard", async () => {
    const { main } = await import("../cli/main.js");
    const { startDashboard } = await import("../dashboard/server.js");
    const io = () => {
      const out: string[] = [];
      return { out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: dir, env: {}, color: false, lines: out };
    };
    await main(["init"], io());
    // Two runs on a model forge cannot price, one on a priced model.
    for (const [model, task] of [["mystery-model-q1", "one"], ["mystery-model-q1", "two"], ["claude-haiku-4-5", "three"]] as const) {
      expect(await main(["run", "--provider", "echo", "--model", model, "--json", task], io())).toBe(0);
    }
    const entries = await new CostLedger(join(dir, ".forge", "ledger.jsonl")).read();
    expect(entries.map((e) => [e.model, e.unpriced ?? false])).toEqual([["mystery-model-q1", true], ["mystery-model-q1", true], ["claude-haiku-4-5", false]]);
    expect(unpricedCalls(entries)).toEqual([{ model: "mystery-model-q1", calls: 2 }]);
    const shown = io();
    expect(await main(["ledger"], shown)).toBe(0);
    expect(shown.lines.join("\n")).toContain("costs incomplete: 2 call(s) had no price and count as $0 — mystery-model-q1 (2); add them to .forge/pricing.json");
    const dash = await startDashboard({ root: dir, port: 0 });
    try {
      const problems = async () => ((await (await fetch(`${dash.url}/api/overview`)).json()) as { problems: { area: string; message: string }[] }).problems;
      expect(await problems()).toEqual([expect.objectContaining({ area: "pricing", message: expect.stringContaining('no price for model "mystery-model-q1": 2 call(s) counted as $0') })]);
      // Its price added: no longer a problem (new calls are priced); the ledger still says the old calls are $0.
      await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "mystery-model-q1", inputPerMTok: 1, outputPerMTok: 2 }] }));
      expect(await problems()).toEqual([]);
      const after = io();
      expect(await main(["ledger"], after)).toBe(0);
      expect(after.lines.join("\n")).toContain("costs incomplete: 2 call(s) had no price and count as $0 — mystery-model-q1 (2, priced now)");
      expect(after.lines.join("\n")).not.toContain("add them");
    } finally {
      await dash.close();
    }
  });
});

describe("calls an offline provider made up", () => {
  it("are marked simulated in the ledger and told apart by forge run, forge ledger and the dashboard", async () => {
    const { main } = await import("../cli/main.js");
    const { startDashboard } = await import("../dashboard/server.js");
    const io = () => {
      const out: string[] = [];
      return { out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: dir, env: {}, color: false, lines: out };
    };
    await main(["init"], io());
    const run = io();
    expect(await main(["run", "--provider", "echo", "offline try"], run)).toBe(0);
    expect(run.lines.join("\n")).toMatch(/ · 1 model calls · .* tokens · \$[0-9.]+ simulated \(offline provider, not spent\) · /);
    const json = io();
    expect(await main(["run", "--provider", "echo", "--json", "again"], json)).toBe(0);
    expect(JSON.parse(json.lines.join("\n"))).toMatchObject({ modelCalls: 1, simulatedCalls: 1 });
    // The run index and the listings mark it; so does an OTLP export.
    const { listRuns } = await import("../tracing/recorder.js");
    const { workspacePaths } = await import("../storage/workspace.js");
    const runs = await listRuns(workspacePaths(dir));
    expect(runs.map((r) => r.simulatedCostUsd === r.costUsd && r.costUsd > 0)).toEqual([true, true]);
    const listed = io();
    expect(await main(["runs"], listed)).toBe(0);
    expect(listed.lines.join("\n")).toMatch(/\$[0-9.]+ sim /);
    expect(listed.lines.join("\n")).toContain("sim: cost simulated by an offline provider (--provider echo), not spent");
    const exported = io();
    expect(await main(["export", "latest"], exported)).toBe(0);
    const allSpans = (JSON.parse(exported.lines.join("\n")) as { resourceSpans: { scopeSpans: { spans: { name: string; attributes: { key: string; value: { boolValue?: boolean; doubleValue?: number } }[] }[] }[] }[] }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans));
    const spans = allSpans.filter((sp) => sp.name.startsWith("chat "));
    expect(spans.map((sp) => sp.attributes.find((a) => a.key === "forge.simulated")?.value.boolValue)).toEqual([true]);
    // The run span says how much of its cost was simulated.
    const runSpan = allSpans.find((sp) => sp.name.startsWith("invoke_agent "));
    const attr = (key: string) => runSpan?.attributes.find((a) => a.key === key)?.value.doubleValue;
    expect(attr("forge.simulated_cost_usd")).toBe(attr("forge.cost_usd"));
    // A real call (another process, written by hand here) is not simulated.
    const file = join(dir, ".forge", "ledger.jsonl");
    await appendFile(file, `${JSON.stringify({ ts: new Date().toISOString(), agent: "assistant", model: "claude-haiku-4-5", usage: usage(1000, 100), costUsd: 0.5, latencyMs: 9, turn: 1, stopReason: "end_turn", simulated: "yes" })}\n`);
    const entries = await new CostLedger(file).read();
    expect(entries.map((e) => e.simulated ?? false)).toEqual([true, true, false]); // only `true` marks a line
    const sim = simulatedSpend(entries);
    expect(sim.calls).toBe(2);
    expect(sim.costUsd).toBeCloseTo((entries[0]?.costUsd ?? 0) + (entries[1]?.costUsd ?? 0), 10);
    const shown = io();
    expect(await main(["ledger"], shown)).toBe(0);
    expect(shown.lines.join("\n")).toContain(" tokens across 3 calls (list prices).");
    expect(shown.lines.join("\n")).toMatch(/2 of these calls \(\$[0-9.]+\) were simulated by an offline provider \(--provider echo, scripted\): not real spend, though budgets count them\./);
    const shownJson = io();
    expect(await main(["ledger", "--json"], shownJson)).toBe(0);
    expect(JSON.parse(shownJson.lines.join("\n")).simulated).toEqual({ calls: 2, costUsd: sim.costUsd });
    const dash = await startDashboard({ root: dir, port: 0 });
    try {
      const o = (await (await fetch(`${dash.url}/api/overview`)).json()) as { byBackend: { key: string; calls: number; costUsd: number }[] };
      expect(Object.fromEntries(o.byBackend.map((r) => [r.key, r.calls]))).toEqual({ "Anthropic API": 1, "offline (simulated)": 2 });
      const listedRuns = (await (await fetch(`${dash.url}/api/runs`)).json()) as { costUsd: number; simulatedCostUsd?: number }[];
      expect(listedRuns.every((r) => r.simulatedCostUsd === r.costUsd)).toBe(true);
    } finally {
      await dash.close();
    }
    // Only real calls: no note.
    await writeFile(file, `${JSON.stringify({ ts: new Date().toISOString(), model: "claude-haiku-4-5", usage: usage(10, 1), costUsd: 0.01, latencyMs: 1, turn: 1, stopReason: "end_turn" })}\n`);
    const real = io();
    expect(await main(["ledger"], real)).toBe(0);
    expect(real.lines.join("\n")).not.toContain("simulated");
  });
});
