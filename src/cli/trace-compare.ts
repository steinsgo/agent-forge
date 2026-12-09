import { ValidationError } from "../core/errors.js";
import type { EventOf, ForgeEvent } from "../core/events.js";
import { recordedOutputs } from "../orchestration/rerun.js";
import type { ResolvedOutput } from "../orchestration/workflow.js";
import { formatUsd } from "../pricing/models.js";
import { printJson } from "./commands.js";
import { style, truncate, type Io } from "./format.js";
import { terminalSafe } from "./session.js";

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

interface RunSide {
  traceId: string;
  start: EventOf<"workflow.start">;
  status: "ok" | "error" | "stopped" | "running";
  costUsd: number;
  /** Every model call was made up by an offline provider (echo, scripted). */
  simulated: boolean;
  outputs: ResolvedOutput[];
  /** Steps whose result this run took over from the run it re-ran (restored, not run again). */
  restored: Set<string>;
}

function side(traceId: string, events: readonly ForgeEvent[]): RunSide {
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
  return { traceId, start, status: end ? end.status : "running", costUsd, simulated: calls > 0 && simulated === calls, outputs: r.outputs, restored };
}

const setting = (s: RunSide, node: string): string => {
  const v = s.start.settings?.[node];
  return v ? `${v.model}${v.effort ? ` · effort ${v.effort}` : ""}` : "";
};

/**
 * `forge trace <id> --compare <id>`: two runs of a workflow, A the earlier, B the later — how each ended,
 * its cost, the steps whose model or effort differ (when both recorded them) and each declared output:
 * text as a line difference, images as the files each run has.
 */
export function compareTraces(io: Io, a: { traceId: string; events: readonly ForgeEvent[] }, b: { traceId: string; events: readonly ForgeEvent[] }, json: boolean): number {
  let [A, B] = [side(a.traceId, a.events), side(b.traceId, b.events)];
  if (Date.parse(A.start.ts) > Date.parse(B.start.ts)) [A, B] = [B, A];
  const nodes = [...new Set([...A.start.nodes, ...B.start.nodes])];
  const recorded = Boolean(A.start.settings && B.start.settings);
  const settingsDiffer = recorded ? nodes.filter((n) => setting(A, n) !== setting(B, n)).map((n) => `${n}: ${setting(A, n) || "—"} → ${setting(B, n) || "—"}`) : [];
  const key = (o: ResolvedOutput) => `${o.type}:${o.label ?? o.node}`;
  const keys = [...new Set([...A.outputs.map(key), ...B.outputs.map(key)])];
  const reusedBy = (s: RunSide, o: ResolvedOutput | undefined, other: RunSide) => Boolean(o?.from && s.restored.has(o.from) && s.start.rerunOf?.traceId === other.traceId);
  const rows = keys.map((k) => {
    const oa = A.outputs.find((o) => key(o) === k);
    const ob = B.outputs.find((o) => key(o) === k);
    const o = (oa ?? ob) as ResolvedOutput;
    const reused = reusedBy(B, ob, A) ? "B reused A's" : reusedBy(A, oa, B) ? "A reused B's" : undefined;
    const files = (x: ResolvedOutput | undefined) => (x?.artifacts ?? []).map((f) => f.path.split("/").pop() ?? f.path);
    const diff = o.type === "text" && oa?.text !== undefined && ob?.text !== undefined && oa.text !== ob.text ? lineDiff(oa.text, ob.text) : undefined;
    const same = o.type === "text" ? oa?.text !== undefined && oa.text === ob?.text : Boolean(reused) || (files(oa).length > 0 && JSON.stringify(oa?.artifacts?.map((f) => f.path)) === JSON.stringify(ob?.artifacts?.map((f) => f.path)));
    const state = (x: ResolvedOutput | undefined) => (x ? { status: x.status, ...(x.reason ? { reason: x.reason } : {}), ...(x.text !== undefined ? { text: x.text } : {}), ...(x.artifacts ? { images: files(x) } : {}) } : null);
    return { label: o.label ?? o.node, node: o.node, type: o.type, a: state(oa), b: state(ob), same, ...(reused ? { reused } : {}), ...(diff ? { diff } : {}) };
  });
  const summary = (s: RunSide) => ({ traceId: s.traceId, workflow: s.start.workflow, task: s.start.task, startedAt: s.start.ts, status: s.status, costUsd: s.costUsd, ...(s.simulated ? { simulated: true } : {}), ...(s.start.rerunOf ? { rerunOf: s.start.rerunOf.traceId } : {}) });
  if (json) {
    printJson(io, { a: summary(A), b: summary(B), ...(recorded ? { settingsDiffer } : { settingsNotRecorded: true }), outputs: rows });
    return 0;
  }
  const who = (s: RunSide, name: string) =>
    `${style(io, "bold", name)} ${s.traceId} · ${s.start.ts.slice(0, 16).replace("T", " ")} · ${s.status} · ${formatUsd(s.costUsd)}${s.simulated ? " simulated" : ""}${s.start.rerunOf ? ` · re-run of ${s.start.rerunOf.traceId}` : ""}`;
  io.out(style(io, "bold", A.start.workflow === B.start.workflow ? `compare two runs of ${A.start.workflow}` : `compare runs of ${A.start.workflow} and ${B.start.workflow} (outputs matched by label)`));
  io.out(`  ${who(A, "A")}`);
  io.out(`  ${who(B, "B")}`);
  if (A.start.task !== B.start.task) io.out(style(io, "gray", `  tasks: ${terminalSafe(truncate(A.start.task, 70))} → ${terminalSafe(truncate(B.start.task, 70))}`));
  else io.out(style(io, "gray", `  task: ${terminalSafe(truncate(A.start.task, 100))}`));
  if (!recorded) io.out(style(io, "gray", "  step settings: not recorded in both runs (a run started before forge recorded them): not compared"));
  else io.out(settingsDiffer.length ? `  settings that differ: ${settingsDiffer.join("; ")}` : style(io, "gray", "  every step ran with the same model and effort settings"));
  for (const r of rows) {
    const state = (name: string, x: (typeof r)["a"]) => (!x ? `${name}: not declared` : x.status === "final" ? "" : `${name}: ${x.status}${x.reason ? ` — ${x.reason}` : ""}`);
    const notes = [state("A", r.a), state("B", r.b)].filter(Boolean);
    let head: string;
    if (r.type === "image") head = r.same ? `the same images${r.reused ? ` (${r.reused}: not run again)` : ""}` : `${r.a?.images?.join(", ") || "no image"} → ${r.b?.images?.join(", ") || "no image"}`;
    else if (r.same) head = `same text${r.reused ? ` (${r.reused}: not run again)` : ""}`;
    else if (r.diff) head = `${r.diff.filter((d) => d.op === "+").length} lines added, ${r.diff.filter((d) => d.op === "-").length} removed`;
    else head = "not in both runs";
    io.out("");
    io.out(`${style(io, "bold", `── ${terminalSafe(r.label)}`)} (${r.type}): ${head}`);
    for (const n of notes) io.out(style(io, "yellow", `  ${terminalSafe(n)}`));
    for (const d of r.diff ? diffHunks(r.diff) : []) {
      if (!d) io.out(style(io, "gray", "  …"));
      else io.out(d.op === "+" ? style(io, "green", `+ ${terminalSafe(d.line)}`) : d.op === "-" ? style(io, "red", `- ${terminalSafe(d.line)}`) : `  ${terminalSafe(d.line)}`);
    }
  }
  return 0;
}
