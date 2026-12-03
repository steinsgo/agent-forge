import { closeSync, fstatSync, openSync, read, readSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { BudgetExceededError } from "../core/errors.js";
import type { BudgetMetric, EventBus } from "../core/events.js";
import type { BudgetGate, BudgetScope } from "../core/plugin.js";
import { emptyUsage, totalInputTokens } from "../core/types.js";
import { costOf } from "../pricing/models.js";
import { ledgerLine, type LedgerEntry } from "./ledger.js";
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

/** Where counted ledger spend goes: the guard's buckets, or a first read's pending totals. */
type SpendSink = (agent: string | undefined, windowKey: string, amount: Spend) => void;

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
/** How much of the file's start is kept to notice it being rewritten in place. */
const FOLLOW_HEAD_BYTES = 256;
const readAsync = promisify(read);

/** A ledger as a guard sees it: the file its writer appends to, and the id stamped on its lines (a `CostLedger` fits). */
export interface LedgerRef {
  readonly writer: string;
  readonly file: string;
}

/** A point in a ledger's history: which file was at its path, and how long it was. */
interface LedgerMark {
  /** device:inode of the file at the path then (undefined: there was none). */
  file: string | undefined;
  /** Its size then: lines starting before this offset were written before the mark. */
  size: number;
  /** The follower has gone on to a newer file: everything it reads now comes after the mark. */
  passed: boolean;
}

/** While a watched bus was counted live: its ledger writer's lines from `from` until `until` are not counted again. */
interface LiveSpan {
  from: LedgerMark;
  until?: LedgerMark;
}

/** The ledger's current file and size (appends are synchronous: every line written so far is inside). */
function markNow(file: string): LedgerMark {
  try {
    const st = statSync(file);
    return { file: fileId(st), size: st.size, passed: false };
  } catch {
    return { file: undefined, size: 0, passed: false };
  }
}

/** Whether a line starting at `pos` of the file `id` was written after the mark. */
function after(m: LedgerMark, id: string | undefined, pos: number): boolean {
  if (m.passed) return true;
  // Another file than the mark's, not passed yet: an older one the follower is still reading.
  return id !== undefined && id === m.file && pos >= m.size;
}

/** The followed ledger: an open file, how far it was read, and the partial line at the end. */
interface LedgerFollow {
  file: string;
  fd: number | undefined;
  /** device:inode of `fd`. */
  id: string | undefined;
  offset: number;
  /** The file's first bytes as read. */
  head: Buffer;
  rest: Buffer;
  /** Writers whose every line is counted live (followLedger's skipWriters). */
  skip: Set<string>;
  /** Writers counted live for a while (watched buses): only their lines in those spans are skipped. */
  spans: Map<string, LiveSpan[]>;
  discarding: boolean;
  /** The last line had no newline yet but was complete: counted already, its newline is skipped when it comes. */
  tailTaken?: boolean;
}

/** Whether the follower's line at `pos` was counted live already (by its writer's bus). */
function countedLive(f: LedgerFollow, writer: string | undefined, pos: number): boolean {
  if (writer === undefined) return false;
  if (f.skip.has(writer)) return true;
  const spans = f.spans.get(writer);
  return spans !== undefined && spans.some((s) => after(s.from, f.id, pos) && !(s.until && after(s.until, f.id, pos)));
}

/** The follower opened the file at the path (first look, or after a rotation): marks of other files are behind it. */
function switched(f: LedgerFollow): void {
  for (const spans of f.spans.values()) {
    for (const s of spans) {
      for (const m of [s.from, s.until]) if (m && !m.passed && m.file !== f.id) m.passed = true;
    }
  }
}

/** Start over at the beginning of the (new or rewritten) file. */
function restart(f: LedgerFollow): void {
  f.offset = 0;
  f.head = Buffer.alloc(0);
  f.rest = Buffer.alloc(0);
  f.discarding = false;
  f.tailTaken = false;
}

/** Whether the open file still starts with the bytes read from it, and is not shorter than what was read. */
function sameStart(f: LedgerFollow): boolean {
  if (f.fd === undefined) return true;
  if (fstatSync(f.fd).size < f.offset) return false;
  if (f.head.length === 0) return true;
  const now = Buffer.alloc(f.head.length);
  return readSync(f.fd, now, 0, now.length, 0) === now.length && now.equals(f.head);
}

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
  /** Open watch() handles per bus: a bus is counted until the last of them is released. */
  private readonly watchers = new Map<EventBus, number>();
  /** The attached bus came from watch() (released with its handles), not from attach(). */
  private attachedByWatch = false;
  /** Ledger writers whose every line is counted live (followLedger's skipWriters): the follower skips them. */
  private readonly skipWriters = new Set<string>();
  /** Per ledger writer, when its bus was counted live: the follower skips its lines from those spans only. */
  private readonly liveSpans = new Map<string, LiveSpan[]>();
  /** The ledger written for each bus given to watch() with one (its span closes when the bus stops being counted). */
  private readonly busLedgers = new Map<EventBus, LedgerRef>();
  /** Bumped by every followLedger/stopFollowing: a first read that finishes late does not undo a later call. */
  private followGeneration = 0;
  private readonly now: () => Date;
  private readonly spend = new Map<string, Spend>();
  private readonly notified = new Set<string>();
  private bus: EventBus | undefined;
  private unsubscribe: (() => void) | undefined;
  /** The ledger file followed for other processes' spend (see followLedger). */
  private follow: LedgerFollow | undefined;

  constructor(policy: BudgetPolicy, opts: BudgetGuardOptions = {}) {
    this.current = validateBudgetPolicy(policy);
    this.limits = this.current.limits.map(resolveLimit);
    this.now = opts.now ?? (() => new Date());
    if (opts.bus) this.attach(opts.bus);
  }

  /** Track spend from `model.response` and emit budget events on this bus. */
  attach(bus: EventBus): this {
    // A bus that came from watch() and still has handles keeps being counted, as a watched bus.
    const previous = this.bus;
    const kept = previous !== undefined && previous !== bus && this.attachedByWatch && this.watchers.has(previous);
    if (kept) this.watching.set(previous, previous.on("model.response", (event) => this.record(event)));
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.bus = undefined;
    if (previous && previous !== bus && !kept) this.endLive(previous);
    // A watched bus that becomes the attached one is still counted once.
    this.watching.get(bus)?.();
    this.watching.delete(bus);
    this.bus = bus;
    this.attachedByWatch = false;
    this.unsubscribe = bus.on("model.response", (event) => this.record(event));
    return this;
  }

  /**
   * Also count the spend on another bus (another Forge of the same workspace in
   * this process, e.g. a dashboard eval job), so one set of limits covers both.
   * Budget events go to one bus: the attached one, else the first bus watched;
   * when that bus is unwatched (its Forge closed), a bus still watched takes
   * them over. A bus watched more than once (two Forges sharing one bus) is
   * counted once, until every handle is released. Returns the unsubscribe
   * function.
   *
   * `ledger` is the ledger that bus's calls are written to: while the bus is
   * counted here, the ledger follower skips that writer's lines (they are
   * counted live), but it still counts the ones written before — e.g. by
   * another Forge on the same bus — and after.
   */
  watch(bus: EventBus, ledger?: LedgerRef): () => void {
    this.watchers.set(bus, (this.watchers.get(bus) ?? 0) + 1);
    // A bus counted already (the attached one, or watched before) is not counted twice.
    if (bus !== this.bus && !this.watching.has(bus)) {
      if (this.bus) this.watching.set(bus, bus.on("model.response", (event) => this.record(event)));
      else {
        this.attach(bus);
        this.attachedByWatch = true;
      }
    }
    if (ledger && !this.busLedgers.has(bus)) {
      // Counted live from here on (appends are synchronous: every earlier line lies before this mark).
      this.busLedgers.set(bus, ledger);
      const spans = this.liveSpans.get(ledger.writer) ?? [];
      spans.push({ from: markNow(ledger.file) });
      this.liveSpans.set(ledger.writer, spans);
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.watchers.get(bus) ?? 1) - 1;
      if (left > 0) return void this.watchers.set(bus, left);
      this.watchers.delete(bus);
      this.unwatch(bus);
    };
  }

  /** Stop counting a watched bus; if it carried the budget events, hand them to a bus still watched. */
  private unwatch(bus: EventBus): void {
    const off = this.watching.get(bus);
    if (off) {
      off();
      this.watching.delete(bus);
      this.endLive(bus);
      return;
    }
    // A bus given to attach() stays until detach().
    if (this.bus !== bus || !this.attachedByWatch) return;
    this.detach();
    const next = this.watching.keys().next();
    if (!next.done) {
      this.attach(next.value);
      this.attachedByWatch = true;
    }
  }

  /** That bus is no longer counted: what its ledger writer appends from now on is the follower's to count. */
  private endLive(bus: EventBus): void {
    const ledger = this.busLedgers.get(bus);
    if (!ledger) return;
    this.busLedgers.delete(bus);
    const open = this.liveSpans.get(ledger.writer)?.find((s) => s.until === undefined);
    if (open) open.until = markNow(ledger.file);
  }

  /** Whether any watch() handle is still open (a Forge holds this guard). */
  get watched(): boolean {
    return this.watchers.size > 0;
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
   * appended since. Every line written by `skipWriters` is skipped (a ledger
   * made together with this guard, on the bus it is attached to: all its calls
   * are counted live); a bus that may have been written for before is given
   * with its ledger to `watch(bus, ledger)` instead, which skips only the lines
   * written while it is counted. Run and trace limits stay per process.
   */
  async followLedger(file: string, skipWriters: readonly string[] = []): Promise<this> {
    for (const w of skipWriters) this.skipWriters.add(w);
    // Already following this file: its lines are counted already.
    if (this.follow?.file === file) return this;
    this.stopFollowing();
    const generation = ++this.followGeneration;
    // The first read is added to the guard only once it is complete and still wanted: an abandoned
    // read (stopFollowing, or another followLedger meanwhile) leaves nothing counted behind.
    const pending = new Map<string, { agent: string | undefined; key: string; amount: Spend }>();
    const collect: SpendSink = (agent, key, amount) => {
      const id = `${agent ?? ""}\u0000${key}`;
      const p = pending.get(id);
      if (p) {
        p.amount.usd += amount.usd;
        p.amount.tokens += amount.tokens;
      } else pending.set(id, { agent, key, amount: { ...amount } });
    };
    const f: LedgerFollow = { file, fd: undefined, id: undefined, offset: 0, head: Buffer.alloc(0), rest: Buffer.alloc(0), skip: this.skipWriters, spans: this.liveSpans, discarding: false };
    try {
      f.fd = openSync(file, "r");
      f.id = fileId(fstatSync(f.fd));
      switched(f);
      // The ledger as it is now, in chunks and without blocking: a huge ledger is counted, never loaded whole.
      for (;;) {
        const chunk = Buffer.alloc(FOLLOW_CHUNK_BYTES);
        const { bytesRead } = await readAsync(f.fd, chunk, 0, chunk.length, f.offset);
        if (bytesRead <= 0) break;
        this.consume(f, chunk.subarray(0, bytesRead), collect);
      }
    } catch {
      // No ledger yet (or unreadable for now): the first check opens it and reads it from the start,
      // so nothing read so far is counted.
      if (f.fd !== undefined) closeSync(f.fd);
      Object.assign(f, { fd: undefined, id: undefined, offset: 0, head: Buffer.alloc(0), rest: Buffer.alloc(0), discarding: false, tailTaken: false });
      pending.clear();
    }
    if (f.fd !== undefined) this.countTail(f, collect);
    if (generation !== this.followGeneration) {
      // stopFollowing() or another followLedger() came while reading: this follow is abandoned.
      if (f.fd !== undefined) closeSync(f.fd);
      return this;
    }
    for (const p of pending.values()) this.addWindowed(p.agent, p.key, p.amount);
    this.follow = f;
    return this;
  }

  /** Stop following the ledger and release its file (Forge.close does this for a guard it made). */
  stopFollowing(): void {
    this.followGeneration++;
    const f = this.follow;
    this.follow = undefined;
    if (f?.fd !== undefined) {
      try {
        closeSync(f.fd);
      } catch {
        // already closed
      }
    }
  }

  /**
   * Read what was written to the followed ledger since the last look (bounded
   * work per call). The file stays open between checks, so a ledger renamed or
   * deleted by a rotation is read to its end before the new file at the path is
   * followed from its start, and its inode cannot be reused meanwhile; a file
   * rewritten in place (truncated, perhaps regrown past our offset) is noticed
   * by its first bytes and read again from its start.
   */
  private catchUp(): void {
    const f = this.follow;
    if (!f) return;
    try {
      if (f.fd === undefined) {
        f.fd = openSync(f.file, "r");
        f.id = fileId(fstatSync(f.fd));
        restart(f);
        switched(f);
      }
      // Look at the path first: once a rotation shows there, writers (who append by path) no longer
      // write to the old file, so reading it to its end below misses nothing.
      let atPath: string | undefined;
      try {
        atPath = fileId(statSync(f.file));
      } catch {
        atPath = undefined; // deleted, not recreated yet: keep the old file
      }
      if (!sameStart(f)) restart(f);
      if (!this.drain(f, FOLLOW_MAX_BYTES)) return; // more next time
      if (atPath !== undefined && atPath !== f.id) {
        // Rotated: the old file was read to its end; the new one is new to us.
        const fd = openSync(f.file, "r");
        closeSync(f.fd);
        f.fd = fd;
        f.id = fileId(fstatSync(fd));
        restart(f);
        switched(f);
        this.drain(f, FOLLOW_MAX_BYTES);
      }
    } catch {
      // Unreadable for a moment: try again at the next check.
    }
  }

  /** Read from the offset to the end of the open file, at most `max` bytes; true when the end was reached. */
  private drain(f: LedgerFollow, max: number): boolean {
    if (f.fd === undefined) return true;
    const size = fstatSync(f.fd).size;
    for (let done = 0; f.offset < size; ) {
      if (done >= max) return false;
      const chunk = Buffer.alloc(Math.min(FOLLOW_CHUNK_BYTES, size - f.offset));
      const got = readSync(f.fd, chunk, 0, chunk.length, f.offset);
      if (got <= 0) break;
      done += got;
      this.consume(f, chunk.subarray(0, got));
    }
    this.countTail(f, (agent, key, amount) => this.addWindowed(agent, key, amount));
    return true;
  }

  /** Bytes read at `f.offset`: remember the file's first bytes, then count the lines. */
  private consume(f: LedgerFollow, data: Buffer, add: SpendSink = (agent, key, amount) => this.addWindowed(agent, key, amount)): void {
    if (f.head.length < FOLLOW_HEAD_BYTES && f.offset === f.head.length) {
      f.head = Buffer.concat([f.head, data.subarray(0, FOLLOW_HEAD_BYTES - f.head.length)]);
    }
    f.offset += data.length;
    this.countLines(f, data, add);
  }

  /** Count the complete lines of `data` (after any partial line kept from before); keep a trailing partial line. */
  private countLines(f: LedgerFollow, input: Buffer, add: SpendSink): void {
    let data = input;
    if (f.tailTaken) {
      f.tailTaken = false;
      if (data[0] === 0x0a) data = data.subarray(1);
    }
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
    // `buf` ends where the file was read to; each line is counted with where it starts in the file.
    const base = f.offset - buf.length;
    for (let start = 0; start <= end; ) {
      const nl = buf.indexOf(0x0a, start);
      this.countEntry(f, ledgerLine(buf.subarray(start, nl).toString("utf8")), base + start, current, add);
      start = nl + 1;
    }
  }

  /** One parsed ledger line starting at `pos`: its spend in the windows it falls in, unless it was counted live. */
  private countEntry(f: LedgerFollow, entry: LedgerEntry | undefined, pos: number, current: readonly (readonly [BudgetWindow, string])[], add: SpendSink): void {
    if (!entry || countedLive(f, entry.writer, pos)) return;
    const at = new Date(Date.parse(entry.ts));
    const amount = amountOf(entry);
    for (const [window, key] of current) {
      if (budgetWindowKey(window, at) === key) add(entry.agent, key, amount);
    }
  }

  /**
   * A last line without its newline yet counts when it is complete, as in CostLedger.read (a prefix of a
   * JSON object never parses); forge's writer puts a newline in front of what it appends next.
   */
  private countTail(f: LedgerFollow, add: SpendSink): void {
    if (f.rest.length === 0 || f.discarding) return;
    const entry = ledgerLine(f.rest.toString("utf8"));
    if (!entry) return;
    const now = this.now();
    this.countEntry(f, entry, f.offset - f.rest.length, WINDOWS.map((window) => [window, budgetWindowKey(window, now)] as const), add);
    f.rest = Buffer.alloc(0);
    f.tailTaken = true;
  }

  /** Stop tracking spend and stop emitting events. Accumulated spend is kept. */
  detach(): void {
    const bus = this.bus;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.bus = undefined;
    if (bus) this.endLive(bus);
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
