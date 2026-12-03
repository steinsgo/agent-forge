import { randomBytes } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { ValidationError } from "../core/errors.js";
import type { EventBus, EventOf } from "../core/events.js";
import { addUsage, emptyUsage, totalInputTokens, type StopReason, type Usage } from "../core/types.js";
import { getPricing } from "../pricing/models.js";
import { appendJsonlSync, readJsonl } from "../storage/jsonl.js";

/**
 * Cost ledger: one JSONL line per model call (`.forge/ledger.jsonl`), fed by
 * `model.response` events, plus aggregation for the CLI and dashboard (per
 * agent / model / trace / run / day / hour, with prompt-cache efficiency).
 */

/** One model call: the `model.response` payload plus the run context it ran in. */
export interface LedgerEntry {
  ts: string;
  traceId?: string;
  runId?: string;
  parentRunId?: string;
  agent?: string;
  model: string;
  usage: Usage;
  costUsd: number;
  latencyMs: number;
  turn: number;
  stopReason: StopReason;
  /**
   * Which CostLedger instance wrote the line (random per instance). A budget
   * guard following the file skips the lines of ledgers whose spend it already
   * counts live, and counts everyone else's (other processes).
   */
  writer?: string;
  /** The model had no price: `costUsd` 0 means unknown, not free (recorded since 2026-12-04). */
  unpriced?: true;
  /** An offline provider (scripted, `--provider echo`) made the call up: usage and cost are simulated, not spent. */
  simulated?: true;
  /** The call's id (from its model.response event): a budget guard that counted the call live skips this line. */
  callId?: string;
}

/** Calls an offline provider made up, and their simulated cost: not real spend. */
export function simulatedSpend(entries: readonly LedgerEntry[]): { calls: number; costUsd: number } {
  let calls = 0;
  let costUsd = 0;
  for (const e of entries) {
    if (!e.simulated) continue;
    calls++;
    costUsd += e.costUsd;
  }
  return { calls, costUsd };
}

/** Calls per model whose cost is unknown (no price), most first. */
export function unpricedCalls(entries: readonly LedgerEntry[]): { model: string; calls: number }[] {
  const by = new Map<string, number>();
  for (const e of entries) if (e.unpriced) by.set(e.model, (by.get(e.model) ?? 0) + 1);
  return [...by].map(([model, calls]) => ({ model, calls })).sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model));
}

export interface LedgerFilter {
  /** Keep entries at or after this instant (ISO string or Date). */
  since?: string | Date;
  /** Keep entries strictly before this instant, so consecutive ranges never overlap. */
  until?: string | Date;
  agent?: string;
  model?: string;
  traceId?: string;
  runId?: string;
}

export const LEDGER_GROUP_BYS = ["agent", "model", "day", "trace", "run", "hour"] as const;
export type LedgerGroupBy = (typeof LEDGER_GROUP_BYS)[number];

export interface LedgerRow {
  key: string;
  calls: number;
  usage: Usage;
  costUsd: number;
  /** cacheRead / (input + cacheRead + cacheWrite), 0..1. */
  cacheHitRate: number;
  /**
   * USD the cache reads saved versus paying the full input price for those
   * tokens (cache-write premiums are not subtracted). 0 for unpriced models.
   */
  cacheSavingsUsd: number;
  avgLatencyMs: number;
}

export interface LedgerSummary {
  /** Sorted by cost (desc); for "day"/"hour" chronologically (key asc). */
  rows: LedgerRow[];
  totals: LedgerRow;
}

/** Group key for entries that lack the grouped-by field (no agent, trace...). */
const NONE = "(none)";
const CONTEXT_KEYS = ["traceId", "runId", "parentRunId", "agent"] as const;
type ContextKey = (typeof CONTEXT_KEYS)[number];

export class CostLedger {
  private unsubscribe: (() => void) | undefined;
  /** Stamped on every line this instance appends (see LedgerEntry.writer). */
  readonly writer = randomBytes(6).toString("hex");

  constructor(readonly file: string) {}

  /** Record every `model.response` on the bus (replaces a previous attachment). */
  attach(bus: EventBus): this {
    this.detach();
    this.unsubscribe = bus.on("model.response", (event) => this.record(ledgerEntryFromEvent(event)));
    return this;
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Synchronous append: on-disk order matches call order, nothing lost on crash. */
  record(entry: LedgerEntry): void {
    appendJsonlSync(this.file, { ...entry, writer: this.writer });
  }

  /** Entries in file order. Missing file → []; unusable lines are skipped. */
  async read(filter: LedgerFilter = {}): Promise<LedgerEntry[]> {
    const keep = compileFilter(filter);
    const out: LedgerEntry[] = [];
    for (const raw of await readJsonl<unknown>(this.file)) {
      const entry = parseLedgerEntry(raw);
      if (entry && keep(entry)) out.push(entry);
    }
    return out;
  }

  async summarize(groupBy: LedgerGroupBy, filter: LedgerFilter = {}): Promise<LedgerSummary> {
    return summarizeLedger(await this.read(filter), groupBy);
  }
}

/** Bytes kept from a ledger's start to notice it being rewritten in place. */
const SNAPSHOT_HEAD_BYTES = 256;
const SNAPSHOT_CHUNK_BYTES = 4 * 1024 * 1024;
/** No ledger line is this long: such a line is dropped, never buffered whole. */
const SNAPSHOT_MAX_LINE_BYTES = 1024 * 1024;

/**
 * A ledger's entries kept in memory for a long-running reader (the
 * dashboard): each read parses only the bytes appended since the last one. A
 * replaced, shorter or rewritten file is read again from its start; reading
 * is chunked, and over-long lines are dropped.
 */
export class LedgerSnapshot {
  private id: string | undefined;
  private size = 0;
  private head = Buffer.alloc(0);
  private rest = Buffer.alloc(0);
  private discarding = false;
  /** The last line had no newline yet but was complete: it is counted, and its newline skipped when it comes. */
  private tailTaken = false;
  private entries: LedgerEntry[] = [];
  /** Reads run one after another: two at once would read the same bytes twice. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string) {}

  /** Every valid entry, in file order — the same entries as CostLedger.read (a copy, the caller's to keep). */
  read(): Promise<LedgerEntry[]> {
    const run = this.queue.then(() => this.readNow());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async readNow(): Promise<LedgerEntry[]> {
    let st;
    try {
      st = await stat(this.file);
    } catch {
      this.reset(undefined);
      return [];
    }
    const id = `${st.dev}:${st.ino}`;
    const fh = await open(this.file, "r");
    try {
      if (id !== this.id || st.size < this.size || !(await this.sameHead(fh))) this.reset(id);
      while (this.size < st.size) {
        const chunk = Buffer.alloc(Math.min(SNAPSHOT_CHUNK_BYTES, st.size - this.size));
        const { bytesRead } = await fh.read(chunk, 0, chunk.length, this.size);
        if (bytesRead <= 0) break;
        const data = chunk.subarray(0, bytesRead);
        if (this.head.length < SNAPSHOT_HEAD_BYTES && this.size === this.head.length) {
          this.head = Buffer.concat([this.head, data.subarray(0, SNAPSHOT_HEAD_BYTES - this.head.length)]);
        }
        this.size += bytesRead;
        this.consume(data);
      }
    } finally {
      await fh.close();
    }
    // A last line without its newline yet counts when it is complete (a prefix of a JSON object never
    // parses): forge's writer puts a newline in front of what it appends next, which is then skipped.
    if (this.rest.length > 0 && !this.discarding) {
      const tail = ledgerLine(this.rest.toString("utf8"));
      if (tail) {
        this.entries.push(tail);
        this.rest = Buffer.alloc(0);
        this.tailTaken = true;
      }
    }
    return this.entries.slice();
  }

  private reset(id: string | undefined): void {
    this.id = id;
    this.size = 0;
    this.head = Buffer.alloc(0);
    this.rest = Buffer.alloc(0);
    this.discarding = false;
    this.tailTaken = false;
    this.entries = [];
  }

  private async sameHead(fh: Awaited<ReturnType<typeof open>>): Promise<boolean> {
    if (this.head.length === 0) return true;
    const now = Buffer.alloc(this.head.length);
    const { bytesRead } = await fh.read(now, 0, now.length, 0);
    return bytesRead === now.length && now.equals(this.head);
  }

  private consume(input: Buffer): void {
    let data = input;
    if (this.tailTaken) {
      this.tailTaken = false;
      if (data[0] === 0x0a) data = data.subarray(1);
    }
    if (this.discarding) {
      const nl = data.indexOf(0x0a);
      if (nl < 0) return;
      this.discarding = false;
      data = data.subarray(nl + 1);
    }
    const buf = this.rest.length ? Buffer.concat([this.rest, data]) : data;
    const end = buf.lastIndexOf(0x0a);
    this.rest = Buffer.from(buf.subarray(end + 1));
    if (this.rest.length > SNAPSHOT_MAX_LINE_BYTES) {
      this.rest = Buffer.alloc(0);
      this.discarding = true;
    }
    if (end < 0) return;
    for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
      const entry = ledgerLine(line);
      if (entry) this.entries.push(entry);
    }
  }
}

/** One ledger line as readJsonl reads it (trimmed: a BOM or CR is not part of the JSON), or undefined. */
export function ledgerLine(line: string): LedgerEntry | undefined {
  const text = line.trim();
  if (!text) return undefined;
  try {
    return parseLedgerEntry(JSON.parse(text));
  } catch {
    return undefined; // not JSON: skipped, as readJsonl does
  }
}

/** Ledger entry for a `model.response` event. The response text is not kept. */
export function ledgerEntryFromEvent(event: EventOf<"model.response">): LedgerEntry {
  const u = event.usage;
  return {
    ts: event.ts,
    ...contextOf(event),
    model: event.model,
    usage: {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens,
    },
    costUsd: event.costUsd,
    latencyMs: event.latencyMs,
    turn: event.turn,
    stopReason: event.stopReason,
    ...(event.unpriced ? { unpriced: true as const } : {}),
    ...(event.simulated ? { simulated: true as const } : {}),
    ...(event.callId ? { callId: event.callId } : {}),
  };
}

export function filterLedger(entries: readonly LedgerEntry[], filter: LedgerFilter = {}): LedgerEntry[] {
  return entries.filter(compileFilter(filter));
}

export function summarizeLedger(entries: readonly LedgerEntry[], groupBy: LedgerGroupBy): LedgerSummary {
  if (!(LEDGER_GROUP_BYS as readonly string[]).includes(groupBy)) {
    throw new ValidationError(`cannot group ledger by "${String(groupBy)}" (use ${LEDGER_GROUP_BYS.join(", ")})`);
  }
  const groups = new Map<string, RowAccumulator>();
  const totals = new RowAccumulator("total");
  for (const entry of entries) {
    const key = groupKey(entry, groupBy);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = new RowAccumulator(key)));
    const savings = cacheSavingsOf(entry.model, entry.usage);
    group.add(entry, savings);
    totals.add(entry, savings);
  }
  const rows = [...groups.values()].map((g) => g.row());
  const chronological = groupBy === "day" || groupBy === "hour";
  rows.sort((a, b) => (chronological ? 0 : b.costUsd - a.costUsd) || compareKeys(a.key, b.key));
  return { rows, totals: totals.row() };
}

/**
 * USD saved by one call's cache reads: cacheRead × (input − cacheRead price),
 * using the long-context tier when the call's prompt crossed its threshold
 * (same tier rule as `costOf`). 0 when the model has no known price.
 */
export function cacheSavingsOf(model: string, usage: Usage): number {
  if (usage.cacheReadTokens <= 0) return 0;
  const p = getPricing(model);
  if (!p) return 0;
  const long = p.longContext && totalInputTokens(usage) > p.longContext.thresholdTokens ? p.longContext : undefined;
  const inputRate = long?.inputPerMTok ?? p.inputPerMTok;
  const readRate = long?.cacheReadPerMTok ?? p.cacheReadPerMTok;
  return (usage.cacheReadTokens * (inputRate - readRate)) / 1e6;
}

class RowAccumulator {
  private calls = 0;
  private usage = emptyUsage();
  private costUsd = 0;
  private savingsUsd = 0;
  private latencyMs = 0;

  constructor(private readonly key: string) {}

  add(entry: LedgerEntry, savingsUsd: number): void {
    this.calls += 1;
    this.usage = addUsage(this.usage, entry.usage);
    this.costUsd += entry.costUsd;
    this.savingsUsd += savingsUsd;
    this.latencyMs += entry.latencyMs;
  }

  row(): LedgerRow {
    const prompt = totalInputTokens(this.usage);
    return {
      key: this.key,
      calls: this.calls,
      usage: this.usage,
      costUsd: this.costUsd,
      cacheHitRate: prompt > 0 ? this.usage.cacheReadTokens / prompt : 0,
      cacheSavingsUsd: this.savingsUsd,
      avgLatencyMs: this.calls > 0 ? this.latencyMs / this.calls : 0,
    };
  }
}

function groupKey(entry: LedgerEntry, groupBy: LedgerGroupBy): string {
  switch (groupBy) {
    case "agent":
      return entry.agent ?? NONE;
    case "model":
      return entry.model;
    case "trace":
      return entry.traceId ?? NONE;
    case "run":
      return entry.runId ?? NONE;
    case "day":
    case "hour": {
      // Bucket by UTC regardless of the offset the timestamp was written with.
      const t = Date.parse(entry.ts);
      return Number.isNaN(t) ? NONE : new Date(t).toISOString().slice(0, groupBy === "day" ? 10 : 13);
    }
  }
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compileFilter(filter: LedgerFilter): (entry: LedgerEntry) => boolean {
  const since = filter.since === undefined ? undefined : instant(filter.since, "since");
  const until = filter.until === undefined ? undefined : instant(filter.until, "until");
  return (e) => {
    if (filter.agent !== undefined && e.agent !== filter.agent) return false;
    if (filter.model !== undefined && e.model !== filter.model) return false;
    if (filter.traceId !== undefined && e.traceId !== filter.traceId) return false;
    if (filter.runId !== undefined && e.runId !== filter.runId) return false;
    if (since === undefined && until === undefined) return true;
    // Compare instants, not strings: timestamps may carry different offsets.
    const t = Date.parse(e.ts);
    return !Number.isNaN(t) && (since === undefined || t >= since) && (until === undefined || t < until);
  };
}

/** `30m`, `24h`, `7d`, `2w`: that long before now (m = minutes, as in `docker --since`; lower case, so `1M` is not a minute). */
const AGO = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/;
const AGO_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

function instant(value: string | Date, name: "since" | "until"): number {
  if (typeof value === "string") {
    const ago = AGO.exec(value.trim());
    if (ago) return Date.now() - Number(ago[1]) * (AGO_MS[ago[2] ?? ""] ?? Number.NaN);
  }
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  if (Number.isNaN(t)) {
    throw new ValidationError(`ledger filter: invalid ${name} date ${JSON.stringify(String(value))} (a date such as 2026-12-01, or a time ago such as 30m, 24h, 7d, 2w)`);
  }
  return t;
}

/**
 * Validate one parsed ledger line. Lines without a timestamp, model, cost or
 * usage object are skipped; missing counters default to 0 so hand-written or
 * imported entries still aggregate.
 */
export function parseLedgerEntry(raw: unknown): LedgerEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const { ts, model, costUsd, usage } = raw;
  if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) return undefined;
  if (typeof model !== "string" || typeof costUsd !== "number" || !Number.isFinite(costUsd)) return undefined;
  if (!isRecord(usage)) return undefined;
  // Lines may come from other processes or hand edits: spend is never negative (it would un-block budgets).
  return {
    ts,
    ...contextOf(raw),
    model,
    usage: {
      inputTokens: num(usage.inputTokens),
      outputTokens: num(usage.outputTokens),
      cacheReadTokens: num(usage.cacheReadTokens),
      cacheWriteTokens: num(usage.cacheWriteTokens),
    },
    costUsd: Math.max(0, costUsd),
    latencyMs: num(raw.latencyMs),
    turn: num(raw.turn),
    stopReason: typeof raw.stopReason === "string" ? (raw.stopReason as StopReason) : "end_turn",
    ...(typeof raw.writer === "string" ? { writer: raw.writer } : {}),
    ...(raw.unpriced === true ? { unpriced: true as const } : {}),
    ...(raw.simulated === true ? { simulated: true as const } : {}),
    ...(typeof raw.callId === "string" && raw.callId.length > 0 && raw.callId.length <= 64 ? { callId: raw.callId } : {}),
  };
}

function contextOf(src: Partial<Record<ContextKey, unknown>>): Partial<Record<ContextKey, string>> {
  const ctx: Partial<Record<ContextKey, string>> = {};
  for (const key of CONTEXT_KEYS) {
    const value = src[key];
    if (typeof value === "string") ctx[key] = value;
  }
  return ctx;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
