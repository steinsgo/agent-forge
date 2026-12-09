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

/** The lines of two texts, kept, removed or added: their longest common subsequence (common head and tail first). */
export function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const xs = x.slice(head, x.length - tail);
  const ys = y.slice(head, y.length - tail);
  const mid: DiffLine[] = [];
  if (xs.length * ys.length > LINE_DIFF_CELLS) {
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
  const key = (o: ResolvedOutput) => o.label ?? o.node;
  const keys = [...new Set([...A.outputs.map(key), ...B.outputs.map(key)])];
  const reusedBy = (s: Side, o: ResolvedOutput | undefined, other: Side) => Boolean(o?.from && s.restored.has(o.from) && s.start.rerunOf?.traceId === other.run.traceId);
  const files = (x: ResolvedOutput | undefined) => (x?.artifacts ?? []).map((f) => f.path.split("/").pop() ?? f.path);
  const state = (x: ResolvedOutput | undefined): ComparedOutputSide | null =>
    x ? { type: x.type, status: x.status, ...(x.reason ? { reason: x.reason } : {}), ...(x.text !== undefined ? { text: x.text } : {}), ...(x.artifacts ? { images: files(x) } : {}) } : null;
  const outputs = keys.map((k): ComparedOutput => {
    const oa = A.outputs.find((o) => key(o) === k);
    const ob = B.outputs.find((o) => key(o) === k);
    const o = (oa ?? ob) as ResolvedOutput;
    const reused = reusedBy(B, ob, A) ? "B reused A's" : reusedBy(A, oa, B) ? "A reused B's" : undefined;
    const mixed = Boolean(oa && ob && oa.type !== ob.type);
    const diff = !mixed && o.type === "text" && oa?.text !== undefined && ob?.text !== undefined && oa.text !== ob.text ? lineDiff(oa.text, ob.text) : undefined;
    const same = mixed
      ? false
      : o.type === "text"
        ? oa?.text !== undefined && oa.text === ob?.text
        : Boolean(reused) || (files(oa).length > 0 && JSON.stringify(oa?.artifacts?.map((f) => f.path)) === JSON.stringify(ob?.artifacts?.map((f) => f.path)));
    return { label: o.label ?? o.node, node: o.node, type: o.type, a: state(oa), b: state(ob), same, ...(reused ? { reused } : {}), ...(diff ? { diff } : {}) };
  });
  return {
    a: A.run,
    b: B.run,
    ...(recorded ? { settingsDiffer: nodes.filter((n) => setting(A, n) !== setting(B, n)).map((n) => `${n}: ${setting(A, n) || "—"} → ${setting(B, n) || "—"}`) } : {}),
    outputs,
  };
}
