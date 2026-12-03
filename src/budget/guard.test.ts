import { appendFile, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BudgetExceededError, ValidationError } from "../core/errors.js";
import { EventBus, type EventOf } from "../core/events.js";
import type { BudgetGate, BudgetScope } from "../core/plugin.js";
import type { Usage } from "../core/types.js";
import { BudgetGuard, CostLedger, budgetWindowKey, type BudgetPolicy } from "./index.js";

/** Claude Opus 5.5 input is $4/MTok, so 1,000 prompt tokens are estimated at $0.004. */
const OPUS = "claude-opus-5-5";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-budget-guard-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type BudgetEvent = EventOf<"budget.warn"> | EventOf<"budget.exceeded">;

function watch(bus: EventBus): BudgetEvent[] {
  const events: BudgetEvent[] = [];
  bus.on("budget.warn", (e) => events.push(e));
  bus.on("budget.exceeded", (e) => events.push(e));
  return events;
}

function usage(inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): Usage {
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

function scope(runId = "run_1", agent = "lead", traceId = "tr_1"): BudgetScope {
  return { traceId, runId, agent };
}

/** Emit a `model.response` the way the runner does: through a context emitter. */
function respond(bus: EventBus, s: BudgetScope, costUsd: number, u: Usage = usage(100, 10), ts?: string): void {
  bus.withContext(s).emit({ type: "model.response", model: OPUS, turn: 1, usage: u, costUsd, stopReason: "end_turn", latencyMs: 5, ts });
}

function thrown(fn: () => void): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("BudgetGuard.check", () => {
  it("stops a run on the call after its budget is spent", () => {
    const bus = new EventBus();
    const events = watch(bus);
    const gate: BudgetGate = new BudgetGuard({ limits: [{ id: "per-run", scope: "run", maxUsd: 0.05 }] }, { bus });

    gate.check(scope(), 1_000, OPUS); // $0 spent + $0.004 estimated
    respond(bus, scope(), 0.06);
    const err = thrown(() => gate.check(scope(), 1_000, OPUS));
    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err).toMatchObject({ code: "budget_exceeded", scope: "run:run_1", limit: 0.05 });
    expect((err as BudgetExceededError).actual).toBeCloseTo(0.064, 10);
    expect((err as Error).message).toBe("Budget exceeded for run:run_1: 0.0640 usd > limit 0.05 usd");

    expect(() => gate.check(scope(), 1_000, OPUS)).toThrow(BudgetExceededError); // keeps refusing...
    expect(events).toHaveLength(1); // ...but reports once
    expect(events[0]).toMatchObject({
      type: "budget.exceeded", scope: "run:run_1", metric: "usd", limit: 0.05, traceId: "tr_1", runId: "run_1", agent: "lead",
    });
    expect(() => gate.check(scope("run_2"), 1_000, OPUS)).not.toThrow(); // other runs have their own budget
  });

  it("refuses a call whose estimated prompt cost alone would cross the limit", () => {
    const guard = new BudgetGuard({ limits: [{ scope: "run", maxUsd: 0.5 }] });
    // 100K prompt tokens on Opus 5.5 ≈ $0.40, 150K ≈ $0.60.
    expect(() => guard.check(scope(), 100_000, OPUS)).not.toThrow();
    expect(() => guard.check(scope(), 150_000, OPUS)).toThrow("Budget exceeded for run:run_1: 0.6000 usd > limit 0.5 usd");
    expect(() => guard.check(scope("run_2"), 150_000, "claude-haiku-4-5")).not.toThrow(); // $0.15 at $1/MTok
    expect(() => guard.check(scope("run_3"), 10_000_000, "unpriced-model")).not.toThrow(); // only recorded spend counts
    expect(() => guard.check(scope("run_4"), Number.NaN, OPUS)).not.toThrow();
  });

  it("enforces token limits on prompt (incl. cache) + output tokens across a trace", () => {
    const bus = new EventBus();
    const events = watch(bus);
    const guard = new BudgetGuard({ limits: [{ scope: "trace", maxTokens: 10_000 }] }, { bus });
    respond(bus, scope("run_1"), 0.001, usage(1_000, 1_000, 5_000, 1_000)); // 8,000 tokens

    expect(() => guard.check(scope("run_2"), 2_000, OPUS)).not.toThrow(); // landing exactly on the limit is allowed
    expect(events).toEqual([
      expect.objectContaining({ type: "budget.warn", scope: "trace:tr_1", metric: "tokens", used: 8_000, limit: 10_000, runId: "run_2" }),
    ]);
    expect(() => guard.check(scope("run_2"), 2_001, OPUS)).toThrow(
      "Budget exceeded for trace:tr_1: 10001 tokens > limit 10000 tokens",
    );
    expect(() => guard.check(scope("run_3", "lead", "tr_2"), 9_000, OPUS)).not.toThrow(); // another trace
  });

  it("warns once per limit and bucket; agent limits without `agent` apply to each agent", () => {
    const bus = new EventBus();
    const events = watch(bus);
    const guard = new BudgetGuard({ limits: [{ id: "agent-cap", scope: "agent", maxUsd: 1, warnAt: 0.5 }] }, { bus });

    respond(bus, scope("run_1", "lead"), 0.4);
    guard.check(scope("run_1", "lead"), 0, OPUS);
    expect(events).toEqual([]);
    respond(bus, scope("run_1", "lead"), 0.2);
    guard.check(scope("run_1", "lead"), 0, OPUS);
    guard.check(scope("run_1", "lead"), 0, OPUS);
    respond(bus, scope("run_2", "lead"), 0.1);
    guard.check(scope("run_2", "lead"), 0, OPUS); // same agent bucket: no second warning
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "budget.warn", scope: "agent:lead:all", metric: "usd", limit: 1, traceId: "tr_1", runId: "run_1", agent: "lead",
    });
    expect(events[0]?.used).toBeCloseTo(0.6, 10);

    respond(bus, scope("run_3", "worker"), 0.55);
    guard.check(scope("run_3", "worker"), 0, OPUS);
    expect(events.map((e) => `${e.type} ${e.scope}`)).toEqual(["budget.warn agent:lead:all", "budget.warn agent:worker:all"]);
  });

  it("resets a per-agent daily window when the injected clock reaches the next UTC day", () => {
    const bus = new EventBus();
    let now = new Date("2026-12-02T23:00:00.000Z");
    const guard = new BudgetGuard(
      {
        limits: [
          { id: "writer-daily", scope: "agent", agent: "writer", maxUsd: 1, window: "day" },
          { id: "writer-total", scope: "agent", agent: "writer", maxUsd: 5 },
        ],
      },
      { bus, now: () => now },
    );
    const writer = scope("run_1", "writer");
    respond(bus, writer, 0.9);
    // $0.90 spent today + 50K prompt tokens × $4/MTok = $1.10 > $1.
    expect(() => guard.check(writer, 50_000, OPUS)).toThrow("Budget exceeded for agent:writer:2026-12-02: 1.1000 usd > limit 1 usd");
    expect(() => guard.check(scope("run_2", "editor"), 50_000, OPUS)).not.toThrow(); // limits name the writer only

    now = new Date("2026-12-03T01:00:00.000Z"); // yesterday's spend no longer counts
    expect(() => guard.check(scope("run_3", "writer"), 50_000, OPUS)).not.toThrow();
    respond(bus, scope("run_3", "writer"), 0.3);
    const rows = guard.status({ agent: "writer" });
    expect(rows.map((r) => [r.limitId, r.key, r.state])).toEqual([
      ["writer-daily", "agent:writer:2026-12-03", "ok"],
      ["writer-total", "agent:writer:all", "ok"],
    ]);
    expect(rows[0]?.used).toBeCloseTo(0.3, 10);
    expect(rows[1]?.used).toBeCloseTo(1.2, 10); // the lifetime window spans both days
    expect(guard.status({ agent: "editor" })).toEqual([]);
  });
});

describe("BudgetGuard.seed", () => {
  it("restores agent/global windows from the ledger, counting only the current window", async () => {
    const ledger = new CostLedger(join(dir, "ledger.jsonl"));
    const write = (ts: string, agent: string, runId: string, costUsd: number): void =>
      ledger.record({
        ts, agent, runId, traceId: `t_${runId}`, model: OPUS, usage: usage(1_000, 100), costUsd, latencyMs: 10, turn: 1, stopReason: "end_turn",
      });
    write("2026-11-30T10:00:00.000Z", "lead", "r0", 3); // last month
    write("2026-12-01T10:00:00.000Z", "lead", "r1", 2); // yesterday
    write("2026-12-02T09:00:00.000Z", "lead", "r2", 0.5); // today
    write("2026-12-02T10:00:00.000Z", "worker", "r3", 0.25); // today

    const guard = new BudgetGuard(
      {
        limits: [
          { id: "daily", scope: "global", maxUsd: 1, window: "day" },
          { id: "monthly", scope: "global", maxUsd: 10, window: "month" },
          { id: "lifetime", scope: "global", maxUsd: 100, maxTokens: 1_000_000 },
          { id: "lead-daily", scope: "agent", agent: "lead", maxUsd: 0.6, window: "day" },
          { id: "per-run", scope: "run", maxUsd: 0.4 },
        ],
      },
      { now: () => new Date("2026-12-02T12:00:00.000Z") },
    ).seed(await ledger.read());

    // Run buckets are not seeded, so there are no per-run rows yet.
    expect(guard.status().map((r) => [r.limitId, r.key, r.metric, r.used])).toEqual([
      ["daily", "global:2026-12-02", "usd", 0.75],
      ["monthly", "global:2026-12", "usd", 2.75],
      ["lifetime", "global:all", "usd", 5.75],
      ["lifetime", "global:all", "tokens", 4_400],
      ["lead-daily", "agent:lead:2026-12-02", "usd", 0.5],
    ]);
    // r2 spent $0.50 > its $0.40 run cap before the restart, but run budgets are per process.
    expect(() => guard.check({ traceId: "t_r2", runId: "r2", agent: "lead" }, 0, OPUS)).not.toThrow();
    // Today's $0.75 + 70K tokens × $4/MTok ($0.28) crosses the $1 daily cap.
    expect(() => guard.check({ traceId: "t9", runId: "r9", agent: "worker" }, 70_000, OPUS)).toThrow(
      "Budget exceeded for global:2026-12-02: 1.0300 usd > limit 1 usd",
    );
  });

  it("agrees with a live guard that saw the same calls", async () => {
    const bus = new EventBus();
    const now = (): Date => new Date("2026-12-02T12:00:00.000Z");
    const policy: BudgetPolicy = {
      limits: [
        { scope: "agent", maxUsd: 10, window: "day" },
        { scope: "global", maxTokens: 100_000 },
      ],
    };
    const ledger = new CostLedger(join(dir, ".forge", "ledger.jsonl")).attach(bus);
    const live = new BudgetGuard(policy, { bus, now });
    respond(bus, scope("run_1", "lead"), 0.3, usage(2_000, 300, 10_000), "2026-12-02T11:00:00.000Z");
    respond(bus, scope("run_2", "worker"), 0.1, usage(500, 50), "2026-12-02T11:30:00.000Z");
    ledger.detach();

    const restarted = new BudgetGuard(policy, { now }).seed(await ledger.read());
    expect(live.status()).toHaveLength(3);
    expect(restarted.status()).toEqual(live.status());
  });
});

describe("BudgetGuard.status", () => {
  it("lists one row per limit, bucket and metric", () => {
    const bus = new EventBus();
    const guard = new BudgetGuard(
      {
        limits: [
          { id: "run-cap", scope: "run", maxUsd: 1, maxTokens: 50_000 },
          { scope: "agent", maxUsd: 2, window: "month" },
          { scope: "global", maxTokens: 1_000_000, warnAt: 0.5 },
        ],
      },
      { bus, now: () => new Date("2026-12-02T12:00:00.000Z") },
    );
    respond(bus, scope("run_1", "lead"), 0.85, usage(10_000, 2_000));
    respond(bus, scope("run_2", "worker"), 0.1, usage(1_000, 500));

    const rows = guard.status();
    expect(rows.map((r) => `${r.limitId} ${r.key} ${r.metric} ${r.state}`)).toEqual([
      "run-cap run:run_1 usd warn",
      "run-cap run:run_1 tokens ok",
      "run-cap run:run_2 usd ok",
      "run-cap run:run_2 tokens ok",
      "agent#1 agent:lead:2026-12 usd ok",
      "agent#1 agent:worker:2026-12 usd ok",
      "global#2 global:all tokens ok",
    ]);
    expect(rows[0]).toMatchObject({ scope: "run", used: 0.85, limit: 1 });
    expect(rows[0]?.pct).toBeCloseTo(85, 10);
    expect(rows[1]).toMatchObject({ used: 12_000, limit: 50_000 });
    expect(rows[1]?.pct).toBeCloseTo(24, 10);
    expect(rows[6]).toMatchObject({ scope: "global", used: 13_500, limit: 1_000_000 });

    // A partial scope narrows the dimensions it names; unseen buckets read as zero.
    expect(guard.status({ runId: "run_2", agent: "worker" }).map((r) => `${r.key} ${r.metric}`)).toEqual([
      "run:run_2 usd", "run:run_2 tokens", "agent:worker:2026-12 usd", "global:all tokens",
    ]);
    expect(guard.status({ runId: "run_9" }).slice(0, 2)).toEqual([
      { limitId: "run-cap", scope: "run", key: "run:run_9", metric: "usd", used: 0, limit: 1, pct: 0, state: "ok" },
      { limitId: "run-cap", scope: "run", key: "run:run_9", metric: "tokens", used: 0, limit: 50_000, pct: 0, state: "ok" },
    ]);

    // A refused call marks its bucket exceeded even though recorded spend is below the cap.
    expect(() => guard.check(scope("run_2", "worker"), 60_000, OPUS)).toThrow(BudgetExceededError);
    expect(guard.status({ runId: "run_2" }).filter((r) => r.scope === "run").map((r) => [r.metric, r.state])).toEqual([
      ["usd", "ok"],
      ["tokens", "exceeded"],
    ]);
  });
});

describe("BudgetGuard lifecycle", () => {
  it("attaches via options and stops tracking and reporting on detach", () => {
    const bus = new EventBus();
    const events = watch(bus);
    const guard = new BudgetGuard({ limits: [{ scope: "run", maxUsd: 1 }] }, { bus });
    respond(bus, scope(), 0.5);
    guard.detach();
    respond(bus, scope(), 0.7); // not seen
    expect(guard.status()[0]?.used).toBe(0.5);

    guard.record({ runId: "run_1", usage: usage(0, 0), costUsd: 0.4 }); // manual attribution still works
    expect(() => guard.check(scope(), 0, OPUS)).not.toThrow();
    expect(guard.status()[0]?.state).toBe("warn");
    expect(events).toEqual([]); // detached: nothing emitted

    guard.attach(bus);
    guard.attach(bus); // re-attaching replaces the subscription instead of double counting
    expect(bus.listenerCount("model.response")).toBe(1);
    respond(bus, scope(), 0.2);
    expect(() => guard.check(scope(), 0, OPUS)).toThrow(BudgetExceededError);
    expect(events.map((e) => e.type)).toEqual(["budget.exceeded"]);
  });

  it("validates the policy it is given", () => {
    expect(() => new BudgetGuard({ limits: [{ scope: "run" }] })).toThrow(ValidationError);
    expect(() => new BudgetGuard({ limits: [{ scope: "global", maxUsd: -1 }] })).toThrow(/maxUsd must be a positive number/);
  });

  it("derives UTC window keys", () => {
    const at = new Date("2026-12-31T23:30:00-05:00"); // 2027-01-01T04:30Z
    expect(budgetWindowKey("all", at)).toBe("all");
    expect(budgetWindowKey("day", at)).toBe("2027-01-01");
    expect(budgetWindowKey("month", at)).toBe("2027-01");
  });
});

describe("helper spend attribution", () => {
  it("counts <agent>:compactor spend toward the agent's budget", () => {
    const guard = new BudgetGuard({ limits: [{ id: "a", scope: "agent", agent: "writer", maxUsd: 1 }] });
    guard.record({ agent: "writer:compactor", runId: "r", traceId: "t", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.4 });
    const row = guard.status({ agent: "writer" }).find((s) => s.limitId === "a" && s.metric === "usd");
    expect(row?.used).toBeCloseTo(0.4);
  });
});

describe("following the ledger (spend of other processes)", () => {
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ ts: new Date().toISOString(), model: OPUS, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, ...o })}\n`;
  const tokens = (n: number, extra: Record<string, unknown> = {}) => line({ usage: { inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...extra });
  const policy: BudgetPolicy = { limits: [{ id: "all", scope: "global", window: "day", maxTokens: 1000 }] };
  const used = (g: BudgetGuard) => g.status().find((r) => r.limitId === "all")?.used ?? 0;

  it("counts what is appended after it opened, skips its own ledgers' lines, and survives cut lines and characters", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(100) + tokens(50, { writer: "mine" }));
    const guard = await new BudgetGuard(policy).followLedger(file, ["mine"]);
    expect(used(guard)).toBe(100);
    await appendFile(file, tokens(200, { writer: "other-process" }));
    expect(used(guard)).toBe(300);
    await appendFile(file, tokens(999, { writer: "mine" })); // counted live through the bus, not again here
    expect(used(guard)).toBe(300);
    // A line written in two pieces, cut inside a multi-byte character of the agent name.
    const bytes = Buffer.from(tokens(150, { agent: "研究者", writer: "other-process" }), "utf8");
    const cut = bytes.indexOf(Buffer.from("究", "utf8")) + 1;
    await appendFile(file, bytes.subarray(0, cut));
    expect(used(guard)).toBe(300);
    await appendFile(file, bytes.subarray(cut));
    expect(used(guard)).toBe(450);
    expect(guard.status().some((r) => r.key.startsWith("agent:"))).toBe(false); // no agent limit, only global
    // Garbage lines are skipped; yesterday's spend is not today's.
    await appendFile(file, "not json\n" + line({ ts: new Date(Date.now() - 2 * 86_400_000).toISOString(), usage: { inputTokens: 500, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    expect(used(guard)).toBe(450);
    expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 600, OPUS)).toThrow(BudgetExceededError);
    // Truncated in place (copytruncate rotation): what it holds now is new — counted from its start.
    await writeFile(file, tokens(10));
    expect(used(guard)).toBe(460);
    await appendFile(file, tokens(20, { writer: "other-process" }));
    expect(used(guard)).toBe(480);
  });

  it("follows a rotated ledger (a new file at the same path, even a bigger one) from its start", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(100, { writer: "other" }));
    const guard = await new BudgetGuard(policy).followLedger(file, ["mine"]);
    expect(used(guard)).toBe(100);
    // Moved away; the writers start a new file that grows past the old one's size before we look.
    await rename(file, join(dir, "ledger.old.jsonl"));
    expect(used(guard)).toBe(100); // gone for a moment: nothing changes
    await writeFile(file, tokens(200, { writer: "other" }) + tokens(300, { writer: "other" }));
    expect(used(guard)).toBe(600);
    await rm(file);
    await writeFile(file, tokens(50, { writer: "other" })); // deleted and recreated, smaller
    expect(used(guard)).toBe(650);
  });

  it("never lets a line lower the spend, and survives absurd lines", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(500, { writer: "other" }));
    const guard = await new BudgetGuard({ limits: [{ id: "all", scope: "global", window: "day", maxTokens: 1000, maxUsd: 1 }] }).followLedger(file);
    const spent = (metric: string) => guard.status().find((r) => r.metric === metric)?.used ?? 0;
    await appendFile(file, line({ costUsd: -1e6, usage: { inputTokens: -1e9, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }));
    expect(spent("tokens")).toBe(500);
    expect(spent("usd")).toBe(0);
    // A 2 MB line with no newline yet, then its end and a normal line: dropped, the next one counted.
    await appendFile(file, `{"ts":"${"x".repeat(2 * 1024 * 1024)}`);
    expect(spent("tokens")).toBe(500);
    await appendFile(file, `"}\n${tokens(100, { writer: "other" })}`);
    expect(spent("tokens")).toBe(600);
    expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 500, OPUS)).toThrow(BudgetExceededError);
  });

  it("misses nothing across rotations: lines the old file got after the last look, rewrites in place, recreation", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(1, { writer: "other" }));
    const guard = await new BudgetGuard(policy).followLedger(file);
    expect(used(guard)).toBe(1);
    // A line lands in the old file after our last look, then it is renamed away and a new file starts.
    await appendFile(file, tokens(10, { writer: "other" }));
    await rename(file, join(dir, "ledger.1.jsonl"));
    await writeFile(file, tokens(100, { writer: "other" }));
    expect(used(guard)).toBe(111);
    // Deleted and recreated, already longer than what was read of the old one.
    await rm(file);
    await writeFile(file, tokens(1000, { writer: "other" }) + tokens(1000, { writer: "other" }));
    expect(used(guard)).toBe(2111);
    // Rewritten in place (copytruncate) and regrown past the old offset before we look.
    await writeFile(file, tokens(20_000, { writer: "other" }) + tokens(20_000, { writer: "other" }) + tokens(20_000, { writer: "other" }));
    expect(used(guard)).toBe(62_111);
    guard.stopFollowing();
    await appendFile(file, tokens(5, { writer: "other" }));
    expect(used(guard)).toBe(62_111); // no longer following
  });

  it("counts a ledger far larger than one read, at open and when appended, without loading it whole", async () => {
    const { truncate } = await import("node:fs/promises");
    const file = join(dir, "ledger.jsonl");
    // 70 MB of zero bytes (sparse: one over-long "line", dropped), then real lines.
    await writeFile(file, "");
    await truncate(file, 70 * 1024 * 1024);
    await appendFile(file, `\n${tokens(5, { writer: "other" })}`);
    const guard = await new BudgetGuard(policy).followLedger(file);
    expect(used(guard)).toBe(5);
    const { size } = await stat(file);
    await truncate(file, size + 70 * 1024 * 1024);
    await appendFile(file, `\n${tokens(7, { writer: "other" })}`);
    // At most 64 MB per check: the appended region is read over two checks.
    used(guard);
    expect(used(guard)).toBe(12);
    guard.stopFollowing();
  }, 30_000);
});

describe("seventh review (guard ownership and follower API)", () => {
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ ts: new Date().toISOString(), model: OPUS, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, ...o })}\n`;
  const tokens = (n: number, extra: Record<string, unknown> = {}) => line({ usage: { inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...extra });
  const policy: BudgetPolicy = { limits: [{ id: "all", scope: "global", window: "day", maxTokens: 1000 }] };
  const used = (g: BudgetGuard) => g.status().find((r) => r.limitId === "all")?.used ?? 0;
  const spend = (bus: EventBus, tokens: number) =>
    bus.emit({ type: "model.response", model: OPUS, turn: 1, usage: { inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, stopReason: "end_turn", latencyMs: 1 });
  const tokensUsed = (g: BudgetGuard) => g.status().find((r) => r.limitId === "all")?.used ?? 0;

  it("a Forge's own guard keeps working for a Forge that borrowed it, after the owner closes", async () => {
    const { Forge } = await import("../forge.js");
    const root = await mkdtemp(join(tmpdir(), "forge-owned-guard-"));
    try {
      const opts = { root, provider: "echo" as const, userSkills: false, bundledSkills: false, budgets: { limits: [{ id: "all", scope: "global" as const, maxTokens: 1_000_000 }] } };
      const owner = await Forge.open(opts);
      const guard = owner.budget;
      if (!guard) throw new Error("no guard");
      // Same bus, and a separate one.
      const sameBus = await Forge.open({ ...opts, bus: owner.bus, budgetGuard: guard });
      const otherBus = await Forge.open({ ...opts, budgetGuard: guard });
      await owner.close();
      expect(guard.watched).toBe(true);
      spend(sameBus.bus, 100);
      spend(otherBus.bus, 10);
      expect(tokensUsed(guard)).toBe(110);
      // Still following the ledger for other processes' spend.
      await appendFile(join(root, ".forge", "ledger.jsonl"), tokens(1000, { writer: "another-process" }));
      expect(tokensUsed(guard)).toBe(1110);
      await sameBus.close();
      await otherBus.close();
      expect(guard.watched).toBe(false);
      // The last one out released the ledger file.
      await appendFile(join(root, ".forge", "ledger.jsonl"), tokens(5, { writer: "another-process" }));
      expect(tokensUsed(guard)).toBe(1110);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("follows a ledger once: twice is a no-op, writers watched before count once, a stop during the first read sticks", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(10, { writer: "other" }));
    const guard = new BudgetGuard(policy);
    // watch() before followLedger: the calls counted live are still skipped in the ledger.
    const bus = new EventBus();
    new CostLedger(file).attach(bus);
    guard.watch(bus);
    await guard.followLedger(file);
    await guard.followLedger(file);
    expect(used(guard)).toBe(10);
    spend(bus, 1); // counted live, and written to the ledger with its callId
    expect(used(guard)).toBe(11);
    // Stopped while the first read is in flight: nothing counted, nothing followed.
    const late = new BudgetGuard(policy);
    const reading = late.followLedger(file);
    late.stopFollowing();
    await reading;
    expect(used(late)).toBe(0);
    await appendFile(file, tokens(5, { writer: "other" }));
    expect(used(late)).toBe(0);
  });

  it("counts a ledger like CostLedger.read: a BOM, and a complete last line without a newline (once)", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, `\uFEFF${tokens(10, { writer: "other" })}${tokens(20, { writer: "other" }).trimEnd()}`);
    const guard = await new BudgetGuard(policy).followLedger(file);
    expect(used(guard)).toBe(30);
    // forge's writer repairs the torn end with a newline before its line: 20 is not counted again.
    const { appendJsonlSync } = await import("../storage/jsonl.js");
    appendJsonlSync(file, JSON.parse(tokens(5, { writer: "other" })));
    expect(used(guard)).toBe(35);
    // The same when the unterminated line arrives between two checks.
    await appendFile(file, tokens(100, { writer: "other" }).trimEnd());
    expect(used(guard)).toBe(135);
    appendJsonlSync(file, JSON.parse(tokens(1, { writer: "other" })));
    expect(used(guard)).toBe(136);
  });

  it("attach() does not drop a bus that watch() handles still hold", () => {
    const a = new EventBus();
    const c = new EventBus();
    const guard = new BudgetGuard({ limits: [{ id: "all", scope: "global", maxTokens: 1000 }] });
    guard.watch(a);
    guard.attach(c);
    spend(a, 1);
    spend(c, 2);
    expect(tokensUsed(guard)).toBe(3);
  });
});

describe("sharing one guard", () => {
  const spend = (bus: EventBus, tokens: number) =>
    bus.emit({ type: "model.response", model: OPUS, turn: 1, usage: { inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, stopReason: "end_turn", latencyMs: 1 });
  const used = (g: BudgetGuard) => g.status().find((r) => r.limitId === "all")?.used ?? 0;

  it("counts every bus once, however often it is watched", () => {
    const a = new EventBus();
    const b = new EventBus();
    const guard = new BudgetGuard({ limits: [{ id: "all", scope: "global", maxTokens: 1000 }] }, { bus: a });
    const offA = guard.watch(a); // the attached bus: already counted
    const offB = guard.watch(b);
    const offB2 = guard.watch(b); // twice: still once
    spend(a, 100);
    spend(b, 10);
    expect(used(guard)).toBe(110);
    offB();
    spend(b, 10); // its other handle still holds it
    expect(used(guard)).toBe(120);
    offB2();
    offA();
    spend(b, 10); // no longer watched
    spend(a, 100); // still attached (attach() is undone by detach() only)
    expect(used(guard)).toBe(220);
  });

  it("two Forges on one bus: closing one keeps counting the other's calls (and its events)", async () => {
    const { Forge } = await import("../forge.js");
    const root = await mkdtemp(join(tmpdir(), "forge-shared-bus-"));
    try {
      const bus = new EventBus();
      const events = watch(bus);
      const guard = new BudgetGuard({ limits: [] });
      const first = await Forge.open({ root, bus, budgetGuard: guard, provider: "echo", userSkills: false, bundledSkills: false });
      const second = await Forge.open({ root, bus, budgetGuard: guard, provider: "echo", userSkills: false, bundledSkills: false });
      await first.close();
      spend(bus, 300);
      guard.setPolicy({ limits: [{ id: "all", scope: "global", maxTokens: 200 }] });
      expect(used(guard)).toBe(300);
      expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 1, OPUS)).toThrow(BudgetExceededError);
      expect(events.map((e) => e.type)).toEqual(["budget.exceeded"]);
      await second.close();
      spend(bus, 300);
      expect(used(guard)).toBe(300);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the first bus a guard watches also gets its budget events; setPolicy keeps the spend", () => {
    const bus = new EventBus();
    const events = watch(bus);
    const guard = new BudgetGuard({ limits: [] });
    guard.watch(bus);
    spend(bus, 500);
    expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 10, OPUS)).not.toThrow();
    // budgets.json tightened while the process runs: the next call is refused.
    guard.setPolicy({ limits: [{ id: "all", scope: "global", maxTokens: 400 }] });
    expect(guard.policy.limits).toHaveLength(1);
    expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 10, OPUS)).toThrow(BudgetExceededError);
    expect(events.map((e) => e.type)).toEqual(["budget.exceeded"]);
    expect(() => guard.setPolicy({ limits: [{ id: "bad", scope: "global" } as never] })).toThrow(ValidationError);
  });

  it("when the bus carrying its events is unwatched, a bus still watched takes them over (counted once)", () => {
    // The dashboard: an eval job's Forge watched first, the dashboard's own Forge second; the eval ends.
    const evalBus = new EventBus();
    const dashBus = new EventBus();
    const evalEvents = watch(evalBus);
    const dashEvents = watch(dashBus);
    const guard = new BudgetGuard({ limits: [] });
    const offEval = guard.watch(evalBus);
    const offDash = guard.watch(dashBus);
    offEval();
    offEval(); // twice: harmless
    spend(dashBus, 300);
    spend(evalBus, 300); // closed: no longer counted
    guard.setPolicy({ limits: [{ id: "all", scope: "global", maxTokens: 400 }] });
    expect(used(guard)).toBe(300);
    expect(() => guard.check({ traceId: "t", runId: "r", agent: "a" }, 200, OPUS)).toThrow(BudgetExceededError);
    expect(dashEvents.map((e) => e.type)).toEqual(["budget.exceeded"]);
    expect(evalEvents).toEqual([]);
    // The last bus goes too: nothing is counted and nothing is emitted, and a new bus picks the events up.
    offDash();
    spend(dashBus, 300);
    expect(used(guard)).toBe(300);
    const next = new EventBus();
    const nextEvents = watch(next);
    guard.watch(next);
    spend(next, 10);
    expect(used(guard)).toBe(310);
    guard.setPolicy({ limits: [{ id: "all", scope: "global", maxTokens: 300 }, { id: "warn", scope: "global", maxTokens: 1000 }] });
    expect(() => guard.check({ traceId: "t", runId: "r2", agent: "a" }, 1, OPUS)).toThrow(BudgetExceededError);
    expect(nextEvents.map((e) => e.type)).toContain("budget.exceeded");
  });
});

describe("calls counted live are skipped in the ledger by their id, whatever happens to the file", () => {
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ ts: new Date().toISOString(), model: OPUS, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, ...o })}\n`;
  const tokens = (n: number, extra: Record<string, unknown> = {}) => line({ usage: { inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...extra });
  const policy: BudgetPolicy = { limits: [{ id: "all", scope: "global", window: "day", maxTokens: 1_000_000 }] };
  const used = (g: BudgetGuard) => g.status().find((r) => r.limitId === "all")?.used ?? 0;
  const spend = (bus: EventBus, n: number) =>
    bus.emit({ type: "model.response", model: OPUS, turn: 1, usage: { inputTokens: n, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, stopReason: "end_turn", latencyMs: 1 });
  /** A bus with a ledger on it, as a Forge has (every call written with its callId). */
  const recorded = (file: string) => {
    const bus = new EventBus();
    new CostLedger(file).attach(bus);
    return bus;
  };

  it("the bus stamps each call with an id that the ledger writes", async () => {
    const file = join(dir, "ledger.jsonl");
    const bus = recorded(file);
    const a = spend(bus, 1);
    const b = spend(bus, 2);
    expect(a.type === "model.response" && a.callId).toMatch(/^call_/);
    expect((await new CostLedger(file).read()).map((e) => e.callId)).toEqual([a.type === "model.response" ? a.callId : "", b.type === "model.response" ? b.callId : ""]);
  });

  it("counts what another Forge on the bus wrote before the watch and after the last unwatch, across a rotation", async () => {
    const file = join(dir, "ledger.jsonl");
    await writeFile(file, tokens(10, { writer: "other" }));
    const bus = recorded(file);
    spend(bus, 100); // before this guard counted the bus: the follower's to count
    const guard = await new BudgetGuard(policy).followLedger(file);
    expect(used(guard)).toBe(110);
    spend(bus, 5); // after the first read, still before the watch
    const off = guard.watch(bus);
    const off2 = guard.watch(bus); // a second Forge on the bus
    expect(used(guard)).toBe(115);
    spend(bus, 7); // counted live: its line is not counted again
    expect(used(guard)).toBe(122);
    await rename(file, join(dir, "ledger.1.jsonl"));
    spend(bus, 3); // a new file at the path
    expect(used(guard)).toBe(125);
    off();
    spend(bus, 1); // one handle still open: live
    expect(used(guard)).toBe(126);
    off2(); // that Forge closed; the other one goes on spending
    spend(bus, 20);
    expect(used(guard)).toBe(146);
    guard.watch(bus);
    spend(bus, 2);
    expect(used(guard)).toBe(148);
  });

  it("counts each call once across a copytruncate rotation, for a guard watching the bus and one that stopped", async () => {
    const file = join(dir, "ledger.jsonl");
    const bus = recorded(file);
    for (let i = 0; i < 5; i++) spend(bus, 1000);
    const watching = await new BudgetGuard(policy).followLedger(file);
    watching.watch(bus);
    const borrowed = await new BudgetGuard(policy).followLedger(file);
    const off = borrowed.watch(bus);
    expect([used(watching), used(borrowed)]).toEqual([5000, 5000]);
    spend(bus, 1000);
    off(); // the borrower closed: from now on the borrowed guard counts this bus from the ledger
    // copytruncate: the content is copied away and the file emptied in place.
    await writeFile(join(dir, "ledger.1.jsonl"), await readFile(file));
    await writeFile(file, "");
    expect([used(watching), used(borrowed)]).toEqual([6000, 6000]);
    spend(bus, 1637);
    spend(bus, 3);
    expect(used(watching)).toBe(7640); // live only, not again from the ledger
    expect(used(borrowed)).toBe(7640); // from the ledger only
  });

  it("is not fooled by a ledger deleted and recreated (an inode may be reused)", async () => {
    const file = join(dir, "ledger.jsonl");
    const bus = recorded(file);
    const guard = new BudgetGuard(policy);
    const off = guard.watch(bus); // before following: supported
    spend(bus, 50);
    await guard.followLedger(file);
    expect(used(guard)).toBe(50);
    off();
    await rm(file);
    spend(bus, 5000); // recreated by the writer; not counted live any more
    await appendFile(file, tokens(7, { writer: "other" }));
    expect(used(guard)).toBe(5057);
  });

  it("knows every ledger on a bus: a recording replaced while watched, and two workspaces sharing one bus", async () => {
    const file = join(dir, "ledger.jsonl");
    const other = join(dir, "other-ledger.jsonl");
    const bus = new EventBus();
    const first = new CostLedger(file).attach(bus);
    const guard = await new BudgetGuard(policy).followLedger(file);
    guard.watch(bus);
    spend(bus, 100);
    first.detach();
    new CostLedger(file).attach(bus); // a new recording (new writer) on the same, still watched bus
    spend(bus, 200);
    new CostLedger(other).attach(bus); // and a second workspace's ledger on it too
    spend(bus, 300);
    expect(used(guard)).toBe(600);
  });

  it("keeps an emitter's call id only if the ledger can carry it, so each call counts once", async () => {
    const file = join(dir, "ledger.jsonl");
    const bus = recorded(file);
    const guard = await new BudgetGuard(policy).followLedger(file);
    guard.watch(bus);
    const emit = (callId: string) =>
      bus.emit({ type: "model.response", model: OPUS, turn: 1, usage: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, stopReason: "end_turn", latencyMs: 1, callId });
    const kept = emit("x".repeat(36));
    const long = emit("y".repeat(65));
    const empty = emit("");
    expect(kept.type === "model.response" && kept.callId).toBe("x".repeat(36));
    expect(long.type === "model.response" && long.callId).toMatch(/^call_/);
    expect(empty.type === "model.response" && empty.callId).toMatch(/^call_/);
    expect(used(guard)).toBe(3000);
  });

  it("remembers a bounded number of live calls", () => {
    const guard = new BudgetGuard(policy);
    const bus = new EventBus();
    guard.watch(bus);
    for (let i = 0; i < 50_010; i++) spend(bus, 1);
    expect((guard as unknown as { liveCalls: Set<string> }).liveCalls.size).toBe(50_000);
  });
});
