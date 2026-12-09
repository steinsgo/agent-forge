import { ValidationError } from "../core/errors.js";
import type { EventOf, ForgeEvent } from "../core/events.js";
import { recordedOutputs } from "./rerun.js";
import type { ResolvedOutput } from "./workflow.js";

/** The largest table a line difference is worked out with; past it, every line in between counts as changed. */
const LINE_DIFF_CELLS = 4_000_000;

export interface DiffLine {
  /** " " kept, "-" only in A, "+" only in B. */
  op: " " | "-" | "+";
  line: string;
}

/** Most edits the O(ND) pass looks for (its memory grows with their square); past it, the table or a whole rewrite. */
const MYERS_MAX_EDITS = 2000;

/**
 * Myers' O(ND) difference: the shortest list of line removals and additions, in time proportional to the
 * lines times the edits — a few changes in a long text cost little. Undefined past `maxEdits`.
 */
function myersLines(xs: readonly string[], ys: readonly string[], maxEdits: number): DiffLine[] | undefined {
  const n = xs.length;
  const m = ys.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // v as it was before each round d, for k in [-(d+1), d+1] (index k + d + 1): enough to walk back.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits) && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v[off + k - 1] as number) < (v[off + k + 1] as number)) ? (v[off + k + 1] as number) : (v[off + k - 1] as number) + 1;
      let y = x - k;
      while (x < n && y < m && xs[x] === ys[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return undefined;
  const out: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const t = trace[d] as Int32Array;
    const at = (k: number) => t[k + d + 1] as number;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) out.push({ op: " ", line: xs[--x] as string }), y--;
    if (x === prevX) out.push({ op: "+", line: ys[--y] as string });
    else out.push({ op: "-", line: xs[--x] as string });
  }
  while (x > 0 && y > 0) out.push({ op: " ", line: xs[--x] as string }), y--;
  return out.reverse();
}

/** The lines of two texts, kept, removed or added: their longest common subsequence (common head and tail first). */
export function lineDiff(a: string, b: string): DiffLine[] {
  // An empty text has no lines (not one empty line).
  const x = a === "" ? [] : a.split("\n");
  const y = b === "" ? [] : b.split("\n");
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const xs = x.slice(head, x.length - tail);
  const ys = y.slice(head, y.length - tail);
  let mid: DiffLine[] = [];
  const fast = xs.length * ys.length > LINE_DIFF_CELLS ? myersLines(xs, ys, MYERS_MAX_EDITS) : undefined;
  if (fast) mid = fast;
  else if (xs.length * ys.length > LINE_DIFF_CELLS) {
    // Too long and too different for either: a rewrite, as it nearly is.
    for (const line of xs) mid.push({ op: "-", line });
    for (const line of ys) mid.push({ op: "+", line });
  } else {
    const w = ys.length + 1;
    const L = new Uint32Array((xs.length + 1) * w);
    for (let i = xs.length - 1; i >= 0; i--) {
      for (let j = ys.length - 1; j >= 0; j--) L[i * w + j] = xs[i] === ys[j] ? (L[(i + 1) * w + j + 1] as number) + 1 : Math.max(L[(i + 1) * w + j] as number, L[i * w + j + 1] as number);
    }
    let i = 0;
    let j = 0;
    while (i < xs.length && j < ys.length) {
      if (xs[i] === ys[j]) {
        mid.push({ op: " ", line: xs[i] as string });
        i++;
        j++;
      } else if ((L[(i + 1) * w + j] as number) >= (L[i * w + j + 1] as number)) mid.push({ op: "-", line: xs[i++] as string });
      else mid.push({ op: "+", line: ys[j++] as string });
    }
    while (i < xs.length) mid.push({ op: "-", line: xs[i++] as string });
    while (j < ys.length) mid.push({ op: "+", line: ys[j++] as string });
  }
  return [...x.slice(0, head).map((line): DiffLine => ({ op: " ", line })), ...mid, ...x.slice(x.length - tail).map((line): DiffLine => ({ op: " ", line }))];
}

/** The changed lines with `context` lines around them; null between hunks. */
export function diffHunks(diff: readonly DiffLine[], context = 2): (DiffLine | null)[] {
  const keep = new Array<boolean>(diff.length).fill(false);
  diff.forEach((d, i) => {
    if (d.op === " ") return;
    for (let k = Math.max(0, i - context); k <= Math.min(diff.length - 1, i + context); k++) keep[k] = true;
  });
  const out: (DiffLine | null)[] = [];
  let skipped = false;
  diff.forEach((d, i) => {
    if (!keep[i]) {
      skipped = true;
      return;
    }
    if (skipped && out.length) out.push(null);
    skipped = false;
    out.push(d);
  });
  return out;
}

export interface ComparedRun {
  traceId: string;
  workflow: string;
  task: string;
  startedAt: string;
  status: "ok" | "error" | "stopped" | "running";
  costUsd: number;
  /** Every model call was made up by an offline provider (echo, scripted): nothing was spent. */
  simulated?: true;
  rerunOf?: string;
}

export interface ComparedOutputSide {
  /** Text or images: a stand-in can be of another kind than the output (text for an image). */
  type: ResolvedOutput["type"];
  status: ResolvedOutput["status"];
  reason?: string;
  text?: string;
  /** Image file names. */
  images?: string[];
  /** Their paths under .forge/artifacts (to read them). */
  paths?: string[];
}

export interface ComparedOutput {
  label: string;
  node: string;
  type: ResolvedOutput["type"];
  /** Null: the run does not declare it. */
  a: ComparedOutputSide | null;
  b: ComparedOutputSide | null;
  /** The same text, or the same images (the same files, or ones a re-run took over). */
  same: boolean;
  /** "B reused A's": a re-run took the step's result over from the other run, not running it again. */
  reused?: string;
  /** Text in both runs that differs: line by line. */
  diff?: DiffLine[];
}

export interface RunComparison {
  /** The earlier run. */
  a: ComparedRun;
  /** The later run. */
  b: ComparedRun;
  /** "node: model · effort → model": steps whose settings differ; absent when a run did not record them. */
  settingsDiffer?: string[];
  outputs: ComparedOutput[];
}

interface Side {
  run: ComparedRun;
  start: EventOf<"workflow.start">;
  outputs: ResolvedOutput[];
  restored: Set<string>;
}

function side(traceId: string, events: readonly ForgeEvent[]): Side {
  const start = events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");
  const r = recordedOutputs(events);
  if (!start || !r) throw new ValidationError(`trace ${traceId} is not a workflow run that declares outputs`);
  const end = events.findLast((e): e is EventOf<"workflow.end"> => e.type === "workflow.end");
  let costUsd = 0;
  let calls = 0;
  let simulated = 0;
  const last = new Map<string, EventOf<"workflow.node">>();
  for (const e of events) {
    if (e.type === "model.response") {
      costUsd += e.costUsd;
      calls++;
      if (e.simulated) simulated++;
    } else if (e.type === "workflow.node" && e.status !== "start") last.set(e.node, e);
  }
  const restored = new Set([...last].filter(([, e]) => e.status === "ok" && e.detail === "restored from checkpoint").map(([id]) => id));
  const run: ComparedRun = {
    traceId,
    workflow: start.workflow,
    task: start.task,
    startedAt: start.ts,
    status: end ? end.status : "running",
    costUsd,
    ...(calls > 0 && simulated === calls ? { simulated: true as const } : {}),
    ...(start.rerunOf ? { rerunOf: start.rerunOf.traceId } : {}),
  };
  return { run, start, outputs: r.outputs, restored };
}

/**
 * Marks image outputs the same when both runs hold the same files byte for byte — a re-run of a re-run copies
 * them along under new paths, so their paths never match. `read` gives a file's bytes (undefined: gone).
 */
export async function markSameImages(c: RunComparison, read: (path: string) => Promise<Uint8Array | undefined>): Promise<void> {
  for (const o of c.outputs) {
    if (o.same || o.a?.type !== "image" || o.b?.type !== "image") continue;
    const pa = o.a.paths ?? [];
    const pb = o.b.paths ?? [];
    if (!pa.length || pa.length !== pb.length) continue;
    let same = true;
    for (let i = 0; i < pa.length && same; i++) {
      const [x, y] = await Promise.all([read(pa[i] as string).catch(() => undefined), read(pb[i] as string).catch(() => undefined)]);
      same = Boolean(x && y && Buffer.compare(Buffer.from(x), Buffer.from(y)) === 0);
    }
    if (same) o.same = true;
  }
}

/**
 * Two runs of a workflow side by side (the dashboard's compare page, `forge trace --compare`, forge mcp
 * serve's compare_runs): A the earlier run, B the later; how each ended and what it cost, the steps whose
 * model or effort differ (when both recorded their settings) and each declared output, matched by label.
 * Throws a ValidationError when a trace is not a workflow run that declares outputs.
 */
export function compareRuns(first: { traceId: string; events: readonly ForgeEvent[] }, second: { traceId: string; events: readonly ForgeEvent[] }): RunComparison {
  let [A, B] = [side(first.traceId, first.events), side(second.traceId, second.events)];
  if (Date.parse(A.start.ts) > Date.parse(B.start.ts)) [A, B] = [B, A];
  const setting = (s: Side, node: string): string => {
    const v = s.start.settings?.[node];
    return v ? `${v.model}${v.effort ? ` · effort ${v.effort}` : ""}` : "";
  };
  const nodes = [...new Set([...A.start.nodes, ...B.start.nodes])];
  const recorded = Boolean(A.start.settings && B.start.settings);
  // By label (or step), not kind: an image output a run could only stand in for with text is the same output.
  // Unlabelled outputs declared twice on one step in one run (its text and its images) are told apart by kind.
  const twice = (s: Side, node: string) => (s.start.outputs ?? []).filter((d) => d.node === node && !d.label).length > 1;
  // A label two outputs of one run share (allowed): told apart by their step.
  const shared = (s: Side, label: string) => (s.start.outputs ?? []).filter((d) => d.label === label).length > 1;
  const sharedLabel = (o: ResolvedOutput) => Boolean(o.label && (shared(A, o.label) || shared(B, o.label)));
  // …and when both are on one step (its text and its images under one label), by kind too.
  const sameStep = (s: Side, o: ResolvedOutput) => (s.start.outputs ?? []).filter((d) => d.node === o.node && d.label === o.label).length > 1;
  const byKind = (o: ResolvedOutput) => (o.label ? sameStep(A, o) || sameStep(B, o) : twice(A, o.node) || twice(B, o.node));
  const key = (o: ResolvedOutput) => JSON.stringify([o.label ?? o.node, byKind(o) ? o.type : "", sharedLabel(o) ? o.node : ""]);
  // A row per output: each run's entry, or its first stand-in. When both runs stood in for it with the same
  // several steps, a row per stand-in, paired by the step it came from.
  const pairs: { oa: ResolvedOutput | undefined; ob: ResolvedOutput | undefined; standIn: string }[] = [];
  for (const k of new Set([...A.outputs.map(key), ...B.outputs.map(key)])) {
    const la = A.outputs.filter((o) => key(o) === k);
    const lb = B.outputs.filter((o) => key(o) === k);
    const froms = (l: ResolvedOutput[]) => l.map((o) => o.from ?? "").sort().join("\n");
    if (la.length > 1 && [...la, ...lb].every((o) => o.status === "partial") && froms(la) === froms(lb)) {
      for (const oa of la) pairs.push({ oa, ob: lb.find((o) => o.from === oa.from), standIn: oa.from ?? "" });
    } else pairs.push({ oa: la[0], ob: lb[0], standIn: "" });
  }
  // Reused: the re-run took that step over from the other run, and both runs' output came from that step.
  const reusedBy = (s: Side, o: ResolvedOutput | undefined, other: Side, oo: ResolvedOutput | undefined) =>
    Boolean(o?.from && o.from === oo?.from && s.restored.has(o.from) && s.start.rerunOf?.traceId === other.run.traceId);
  const files = (x: ResolvedOutput | undefined) => (x?.artifacts ?? []).map((f) => f.path.split("/").pop() ?? f.path);
  const state = (x: ResolvedOutput | undefined): ComparedOutputSide | null =>
    x
      ? { type: x.type, status: x.status, ...(x.reason ? { reason: x.reason } : {}), ...(x.text !== undefined ? { text: x.text } : {}), ...(x.artifacts ? { images: files(x), paths: x.artifacts.map((f) => f.path) } : {}) }
      : null;
  const outputs = pairs.map(({ oa, ob, standIn }): ComparedOutput => {
    const o = (oa ?? ob) as ResolvedOutput;
    const reused = reusedBy(B, ob, A, oa) ? "B reused A's" : reusedBy(A, oa, B, ob) ? "A reused B's" : undefined;
    const mixed = Boolean(oa && ob && oa.type !== ob.type);
    const diff = !mixed && o.type === "text" && oa?.text !== undefined && ob?.text !== undefined && oa.text !== ob.text ? lineDiff(oa.text, ob.text) : undefined;
    const same = mixed
      ? false
      : o.type === "text"
        ? oa?.text !== undefined && oa.text === ob?.text
        : Boolean(reused) || (files(oa).length > 0 && JSON.stringify(oa?.artifacts?.map((f) => f.path)) === JSON.stringify(ob?.artifacts?.map((f) => f.path)));
    // A row per stand-in says which one it is.
    const label = `${o.label ?? o.node}${sharedLabel(o) ? ` (${o.node})` : ""}${standIn ? ` (stand-in from ${standIn})` : ""}`;
    return { label, node: o.node, type: o.type, a: state(oa), b: state(ob), same, ...(reused ? { reused } : {}), ...(diff ? { diff } : {}) };
  });
  return {
    a: A.run,
    b: B.run,
    ...(recorded ? { settingsDiffer: nodes.filter((n) => setting(A, n) !== setting(B, n)).map((n) => `${n}: ${setting(A, n) || "—"} → ${setting(B, n) || "—"}`) } : {}),
    outputs,
  };
}
