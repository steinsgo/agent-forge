import { closeSync, openSync, readSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { BudgetExceededError } from "../core/errors.js";
import type { BudgetMetric, EventBus } from "../core/events.js";
import type { BudgetGate, BudgetScope } from "../core/plugin.js";
import { emptyUsage, totalInputTokens } from "../core/types.js";
import { costOf } from "../pricing/models.js";
import { parseLedgerEntry, type LedgerEntry } from "./ledger.js";
import {
  DEFAULT_WARN_AT,
  validateBudgetPolicy,
  type BudgetLimit,
  type BudgetLimitScope,
  type BudgetPolicy,
  type BudgetWindow,
} from "./policy.js";

export interface BudgetGuardOptions {
  /** Clock for day/month windows and live spend attribution (default: real time). */
  now?: () => Date;
  /** Attach to this bus right away (same as calling `attach(bus)`). */
  bus?: EventBus;
}

export type BudgetState = "ok" | "warn" | "exceeded";

export interface BudgetStatusRow {
  limitId: string;
  scope: BudgetLimitScope;
  /** Spend bucket, e.g. `run:run_1`, `trace:tr_1`, `agent:writer:2026-12-03`, `global:2026-12`. */
  key: string;
  metric: BudgetMetric;
  used: number;
  limit: number;
  /** used / limit × 100 (can exceed 100). */
  pct: number;
  /** "exceeded" when over the limit or when a call was refused for this bucket. */
  state: BudgetState;
}

/** What the guard needs to attribute spend: a ledger entry or `model.response` event fits. */
export type BudgetSpend = Pick<LedgerEntry, "traceId" | "runId" | "agent" | "usage" | "costUsd">;

interface Spend {
  usd: number;
  tokens: number;
}

interface ResolvedLimit {
  id: string;
  scope: BudgetLimitScope;
  agent: string | undefined;
  window: BudgetWindow;
  warnAt: number;
  metrics: Array<[BudgetMetric, number]>;
}

const WINDOWS: readonly BudgetWindow[] = ["all", "day", "month"];
const FOLLOW_CHUNK_BYTES = 4 * 1024 * 1024;
const FOLLOW_MAX_BYTES = 64 * 1024 * 1024;
const FOLLOW_MAX_LINE_BYTES = 1024 * 1024;

/** Which file a path names right now (a rotated ledger is a new file at the same path). */
function fileId(st: { ino: number | bigint; dev: number | bigint }): string {
  return `${st.dev}:${st.ino}`;
}
/** Tolerance for float sums of USD amounts (a nano-dollar). */
const EPSILON = 1e-9;

/** Bucket id of a calendar window in UTC: "all", "2026-12-03" or "2026-12". */
export function budgetWindowKey(window: BudgetWindow, at: Date): string {
  return window === "all" ? "all" : at.toISOString().slice(0, window === "day" ? 10 : 7);
}

/**
 * Enforces a `BudgetPolicy` before every model call. Spend is accumulated from
 * `model.response` events per bucket (`run:<id>`, `trace:<id>`,
 * `agent:<name>:<window>`, `global:<window>`); `check()` refuses a call when
 * spend plus the estimated cost of its prompt would cross a limit, and emits
 * `budget.warn` / `budget.exceeded` once per limit and bucket.
 *
 * Live spend is attributed to the windows containing the guard's clock when the
 * event arrives; `seed()` restores agent/global windows from the ledger after a
 * restart (run and trace buckets only live as long as their process).
 */
export class BudgetGuard implements BudgetGate {
  private current: BudgetPolicy;
  private limits: ResolvedLimit[];
  /** Buses counted through watch() (besides the attached one), with their unsubscribe functions. */
  private readonly watching = new Map<EventBus, () => void>();
  private readonly now: () => Date;
  private readonly spend = new Map<string, Spend>();
  private readonly notified = new Set<string>();
  private bus: EventBus | undefined;
  private unsubscribe: (() => void) | undefined;
  /** The ledger file followed for other processes' spend (see followLedger). */
  private follow:
    | { file: string; offset: number; rest: Buffer; skip: Set<string>; id: string | undefined; discarding: boolean }
    | undefined;

  constructor(policy: BudgetPolicy, opts: BudgetGuardOptions = {}) {
    this.current = validateBudgetPolicy(policy);
    this.limits = this.current.limits.map(resolveLimit);
    this.now = opts.now ?? (() => new Date());
    if (opts.bus) this.attach(opts.bus);
  }

  /** Track spend from `model.response` and emit budget events on this bus. */
  attach(bus: EventBus): this {
    this.detach();
    // A watched bus that becomes the attached one is still counted once.
    this.watching.get(bus)?.();
    this.watching.delete(bus);
    this.bus = bus;
    this.unsubscribe = bus.on("model.response", (event) => this.record(event));
    return this;
  }

  /**
   * Also count the spend on another bus (another Forge of the same workspace in
   * this process, e.g. a dashboard eval job), so one set of limits covers both.
   * Budget events go to one bus: the attached one, else the first bus watched;
   * when that bus is unwatched (its Forge closed), a bus still watched takes
   * them over. Returns the unsubscribe function.
   */
  watch(bus: EventBus, ledgerWriter?: string): () => void {
    // That bus's ledger lines are counted here live: the ledger follower must skip them.
    if (ledgerWriter) this.follow?.skip.add(ledgerWriter);
    // A bus counted already (the attached one, or watched before) is not counted twice.
    if (bus === this.bus || this.watching.has(bus)) return () => undefined;
    if (!this.bus) this.attach(bus);
    else this.watching.set(bus, bus.on("model.response", (event) => this.record(event)));
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.unwatch(bus);
    };
  }

  /** Stop counting a watched bus; if it carried the budget events, hand them to a bus still watched. */
  private unwatch(bus: EventBus): void {
    const off = this.watching.get(bus);
    if (off) {
      off();
      this.watching.delete(bus);
      return;
    }
    if (this.bus !== bus) return;
    this.detach();
    const next = this.watching.keys().next();
    if (!next.done) this.attach(next.value);
  }

  /** The limits in force. */
  get policy(): BudgetPolicy {
    return this.current;
  }

  /**
   * Replace the limits (e.g. after budgets.json was edited) and keep the spend
   * counted so far: a long-running process (the dashboard) applies the new
   * policy to its next call. Warnings may fire again under the new limits.
   */
  setPolicy(policy: BudgetPolicy): this {
    this.current = validateBudgetPolicy(policy);
    this.limits = this.current.limits.map(resolveLimit);
    this.notified.clear();
    return this;
  }

  /**
   * Count spend from the ledger file that this guard does not see as events —
   * other processes (a dashboard, a chat and a cron job on one workspace) — in
   * the agent and global day/month/all windows. Reads the file once now (like
   * `seed`, use one or the other), then before every `check()` only the bytes
   * appended since. Lines written by `skipWriters` (the ledgers of the buses
   * this guard is attached to or watches) are skipped: their calls are counted
   * live. Run and trace limits stay per process.
   */
  async followLedger(file: string, skipWriters: readonly string[] = []): Promise<this> {
    let data: Buffer;
    let id: string | undefined;
    try {
      id = fileId(await stat(file));
      data = await readFile(file);
    } catch {
      data = Buffer.alloc(0);
    }
    this.follow = { file, offset: data.length, rest: Buffer.alloc(0), skip: new Set(skipWriters), id, discarding: false };
    this.countLines(data);
    return this;
  }

  /** Read what was appended to the followed ledger since the last look (bounded work per call). */
  private catchUp(): void {
    const f = this.follow;
    if (!f) return;
    let fd: number | undefined;
    try {
      const st = statSync(f.file);
      const id = fileId(st);
      if (id !== f.id || st.size < f.offset) {
        // Rotated, deleted and recreated, or truncated: a new file, every line of it new to us.
        f.id = id;
        f.offset = 0;
        f.rest = Buffer.alloc(0);
        f.discarding = false;
      }
      if (st.size === f.offset) return;
      fd = openSync(f.file, "r");
      // In chunks, at most FOLLOW_MAX_BYTES per check: a huge append cannot exhaust memory or stall a call.
      for (let read = 0; f.offset < st.size && read < FOLLOW_MAX_BYTES; ) {
        const chunk = Buffer.alloc(Math.min(FOLLOW_CHUNK_BYTES, st.size - f.offset));
        const got = readSync(fd, chunk, 0, chunk.length, f.offset);
        if (got <= 0) break;
        f.offset += got;
        read += got;
        this.countLines(chunk.subarray(0, got));
      }
    } catch {
      // Missing or unreadable for a moment: try again at the next check.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Count the complete lines of `data` (after any partial line kept from before); keep a trailing partial line. */
  private countLines(input: Buffer): void {
    const f = this.follow;
    if (!f) return;
    let data = input;
    if (f.discarding) {
      // The rest of an over-long line: drop it up to its end.
      const nl = data.indexOf(0x0a);
      if (nl < 0) return;
      f.discarding = false;
      data = data.subarray(nl + 1);
    }
    const buf = f.rest.length ? Buffer.concat([f.rest, data]) : data;
    const end = buf.lastIndexOf(0x0a);
    // Split on bytes, so a multi-byte character cut by a read is never decoded in halves.
    f.rest = Buffer.from(buf.subarray(end + 1));
    if (f.rest.length > FOLLOW_MAX_LINE_BYTES) {
      // No ledger line is this long: drop it instead of buffering without bound.
      f.rest = Buffer.alloc(0);
      f.discarding = true;
    }
    if (end < 0) return;
    const now = this.now();
    const current = WINDOWS.map((window) => [window, budgetWindowKey(window, now)] as const);
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = parseLedgerEntry(raw);
      if (!entry || (entry.writer !== undefined && f.skip.has(entry.writer))) continue;
      const at = new Date(Date.parse(entry.ts));
      const amount = amountOf(entry);
      for (const [window, key] of current) {
        if (budgetWindowKey(window, at) === key) this.addWindowed(entry.agent, key, amount);
      }
    }
  }

  /** Stop tracking spend and stop emitting events. Accumulated spend is kept. */
  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.bus = undefined;
  }

  /** Add one call's spend to its run, trace, agent and global buckets (at `now()`). */
  record(spend: BudgetSpend): void {
    const amount = amountOf(spend);
    if (spend.runId !== undefined) this.add(`run:${spend.runId}`, amount);
    if (spend.traceId !== undefined) this.add(`trace:${spend.traceId}`, amount);
    const now = this.now();
    for (const window of WINDOWS) this.addWindowed(spend.agent, budgetWindowKey(window, now), amount);
  }

  /**
   * Preload agent/global windows from ledger history; only entries inside the
   * current window count. Call once, before live spend is recorded, or the
   * same calls are counted twice.
   */
  seed(entries: readonly LedgerEntry[]): this {
    const now = this.now();
    const current = WINDOWS.map((window) => [window, budgetWindowKey(window, now)] as const);
    for (const entry of entries) {
      const t = Date.parse(entry.ts);
      if (Number.isNaN(t)) continue;
      const at = new Date(t);
      const amount = amountOf(entry);
      for (const [window, key] of current) {
        if (budgetWindowKey(window, at) === key) this.addWindowed(entry.agent, key, amount);
      }
    }
    return this;
  }

  /**
   * Throws `BudgetExceededError` (for the first limit in policy order) when
   * spend plus the input cost of `estInputTokens` on `model` would exceed any
   * applicable limit. Output tokens are not known yet, so this is a lower
   * bound; the actual response is counted when it arrives.
   */
  check(scope: BudgetScope, estInputTokens: number, model: string): void {
    this.catchUp();
    const now = this.now();
    const estTokens = Number.isFinite(estInputTokens) && estInputTokens > 0 ? estInputTokens : 0;
    const estUsd = estTokens > 0 ? costOf(model, { ...emptyUsage(), inputTokens: estTokens }) : 0;
    let failure: BudgetExceededError | undefined;
    for (const limit of this.limits) {
      const key = bucketFor(limit, scope, now);
      if (key === undefined) continue;
      const spent = this.bucket(key);
      for (const [metric, max] of limit.metrics) {
        const used = spent[metric];
        const projected = used + (metric === "usd" ? estUsd : estTokens);
        if (projected > max + EPSILON) {
          this.notify("budget.exceeded", limit, key, metric, projected, max, scope);
          failure ??= new BudgetExceededError(key, max, projected, metric);
        } else if (used >= limit.warnAt * max - EPSILON) {
          this.notify("budget.warn", limit, key, metric, used, max, scope);
        }
      }
    }
    if (failure) throw failure;
  }

  /**
   * One row per limit, bucket and metric, for the dashboard and CLI. Fields
   * given in `scope` narrow run/trace/agent rows to that run, trace or agent;
   * otherwise every bucket seen so far in the current window is listed.
   */
  status(scope: Partial<BudgetScope> = {}): BudgetStatusRow[] {
    this.catchUp();
    const now = this.now();
    const rows: BudgetStatusRow[] = [];
    for (const limit of this.limits) {
      for (const key of this.statusKeys(limit, scope, now)) {
        const spent = this.spend.get(key) ?? { usd: 0, tokens: 0 };
        for (const [metric, max] of limit.metrics) {
          const used = spent[metric];
          const refused = this.notified.has(noticeId("budget.exceeded", limit, metric, key));
          const state: BudgetState =
            refused || used > max + EPSILON ? "exceeded" : used >= limit.warnAt * max - EPSILON ? "warn" : "ok";
          rows.push({ limitId: limit.id, scope: limit.scope, key, metric, used, limit: max, pct: (used / max) * 100, state });
        }
      }
    }
    return rows;
  }

  private statusKeys(limit: ResolvedLimit, scope: Partial<BudgetScope>, now: Date): string[] {
    const windowKey = budgetWindowKey(limit.window, now);
    switch (limit.scope) {
      case "run":
        return scope.runId !== undefined ? [`run:${scope.runId}`] : this.keysMatching("run:", "");
      case "trace":
        return scope.traceId !== undefined ? [`trace:${scope.traceId}`] : this.keysMatching("trace:", "");
      case "agent": {
        if (limit.agent !== undefined && scope.agent !== undefined && scope.agent !== limit.agent) return [];
        const agent = limit.agent ?? scope.agent;
        // Window keys never contain ":", so the suffix pins the bucket's window.
        return agent !== undefined ? [agentKey(agent, windowKey)] : this.keysMatching("agent:", `:${windowKey}`);
      }
      case "global":
        return [`global:${windowKey}`];
    }
  }

  private keysMatching(prefix: string, suffix: string): string[] {
    return [...this.spend.keys()].filter((key) => key.startsWith(prefix) && key.endsWith(suffix));
  }

  /** The bucket's running total, created at zero so status() lists it. */
  private bucket(key: string): Spend {
    let spent = this.spend.get(key);
    if (!spent) this.spend.set(key, (spent = { usd: 0, tokens: 0 }));
    return spent;
  }

  private add(key: string, amount: Spend): void {
    const spent = this.bucket(key);
    spent.usd += amount.usd;
    spent.tokens += amount.tokens;
  }

  private addWindowed(agent: string | undefined, windowKey: string, amount: Spend): void {
    // Helper calls made on an agent's behalf (e.g. "<agent>:compactor") count toward that agent.
    if (agent !== undefined) this.add(agentKey(agent.replace(/:[a-z]+$/, ""), windowKey), amount);
    this.add(`global:${windowKey}`, amount);
  }

  private notify(
    type: "budget.warn" | "budget.exceeded",
    limit: ResolvedLimit,
    key: string,
    metric: BudgetMetric,
    used: number,
    max: number,
    scope: BudgetScope,
  ): void {
    const id = noticeId(type, limit, metric, key);
    if (this.notified.has(id)) return;
    this.notified.add(id);
    this.bus?.emit({ type, scope: key, metric, used, limit: max, traceId: scope.traceId, runId: scope.runId, agent: scope.agent });
  }
}

function resolveLimit(limit: BudgetLimit, index: number): ResolvedLimit {
  const metrics: Array<[BudgetMetric, number]> = [];
  if (limit.maxUsd !== undefined) metrics.push(["usd", limit.maxUsd]);
  if (limit.maxTokens !== undefined) metrics.push(["tokens", limit.maxTokens]);
  const windowed = limit.scope === "agent" || limit.scope === "global";
  return {
    id: limit.id ?? `${limit.scope}#${index}`,
    scope: limit.scope,
    agent: limit.agent,
    window: windowed ? (limit.window ?? "all") : "all",
    warnAt: limit.warnAt ?? DEFAULT_WARN_AT,
    metrics,
  };
}

/** The bucket a limit charges for a call in `scope`, or undefined if it does not apply. */
function bucketFor(limit: ResolvedLimit, scope: BudgetScope, now: Date): string | undefined {
  switch (limit.scope) {
    case "run":
      return `run:${scope.runId}`;
    case "trace":
      return `trace:${scope.traceId}`;
    case "agent":
      return limit.agent === undefined || limit.agent === scope.agent
        ? agentKey(scope.agent, budgetWindowKey(limit.window, now))
        : undefined;
    case "global":
      return `global:${budgetWindowKey(limit.window, now)}`;
  }
}

function agentKey(agent: string, windowKey: string): string {
  return `agent:${agent}:${windowKey}`;
}

function noticeId(type: string, limit: ResolvedLimit, metric: BudgetMetric, key: string): string {
  return `${type}|${limit.id}|${metric}|${key}`;
}

function amountOf(spend: BudgetSpend): Spend {
  // Spend is never negative: a provider or ledger line reporting so must not un-block a budget.
  const usd = Number.isFinite(spend.costUsd) && spend.costUsd > 0 ? spend.costUsd : 0;
  const tokens = totalInputTokens(spend.usage) + spend.usage.outputTokens;
  return { usd, tokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0 };
}
