import { ValidationError } from "../core/errors.js";
import type { EventOf, ForgeEvent } from "../core/events.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { findWorkflowTraces, readTrace } from "../tracing/recorder.js";
import { resolveOutputs, type DeclaredOutput, type NodeResult, type ResolvedOutput, type WorkflowCheckpoint } from "./workflow.js";

/**
 * Running steps of a finished workflow run again: the run's trace holds every step's outcome, so the
 * steps that stay as they were are restored from it (as a resume restores them from a checkpoint) and
 * only the chosen steps — and the steps after them, whose inputs change — run again.
 */

/** A workflow run as its trace recorded it. */
export interface RecordedWorkflowRun {
  workflow: string;
  task: string;
  /** Steps that ended ok and whose output the trace has, as a checkpoint holds them. */
  nodes: Record<string, NodeResult>;
  /** The model settings the run started with (absent in traces from before they were recorded). */
  settings?: Record<string, unknown>;
  /** The run logged its end: it is not still going (or died without a word). */
  ended: boolean;
}

/**
 * Reads a workflow run back from its trace; undefined when the trace is not one. A step's output
 * comes from its event, or in full from its run's `run.end` when the event's copy was cut; a step
 * whose output the trace does not have (an older trace) is left out, so it runs again.
 */
export function recordedWorkflowRun(events: readonly ForgeEvent[]): RecordedWorkflowRun | undefined {
  const start = events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");
  if (!start) return undefined;
  const runOutputs = new Map<string, string>();
  for (const e of events) if (e.type === "run.end" && e.runId && typeof e.output === "string") runOutputs.set(e.runId, e.output);
  const last = new Map<string, EventOf<"workflow.node">>();
  for (const e of events) if (e.type === "workflow.node" && e.workflow === start.workflow && e.status !== "start") last.set(e.node, e);
  const nodes: Record<string, NodeResult> = Object.create(null) as Record<string, NodeResult>;
  for (const [id, e] of last) {
    if (e.status !== "ok") continue;
    const full = e.nodeRunId ? runOutputs.get(e.nodeRunId) : undefined;
    const output = typeof e.output === "string" && !e.outputTruncated ? e.output : full;
    if (output === undefined) continue;
    nodes[id] = {
      status: "ok",
      output,
      attempts: 1,
      durationMs: 0,
      ...(e.nodeRunId ? { runId: e.nodeRunId } : {}),
      ...(e.artifacts?.length ? { artifacts: e.artifacts } : {}),
      ...(e.unattached?.length ? { unattached: e.unattached } : {}),
    };
  }
  return {
    workflow: start.workflow,
    task: start.task,
    nodes,
    ...(start.settings ? { settings: start.settings as Record<string, unknown> } : {}),
    ended: events.some((e) => e.type === "workflow.end"),
  };
}

/**
 * A workflow trace's declared outputs, resolved as they were when the run ended (or as far as it got):
 * the same rules as at the end of a run — fallbacks stand in, marked partial; a step skipped by its
 * condition is left out. Undefined when the trace is not a workflow run that declares outputs.
 */
export function recordedOutputs(events: readonly ForgeEvent[]): { workflow: string; task: string; ended: boolean; outputs: ResolvedOutput[] } | undefined {
  const start = events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");
  if (!start?.outputs?.length) return undefined;
  const runOutputs = new Map<string, string>();
  for (const e of events) if (e.type === "run.end" && e.runId && typeof e.output === "string") runOutputs.set(e.runId, e.output);
  const results: Record<string, NodeResult> = Object.create(null) as Record<string, NodeResult>;
  for (const e of events) {
    if (e.type !== "workflow.node" || e.workflow !== start.workflow || e.status === "start") continue;
    const full = e.nodeRunId ? runOutputs.get(e.nodeRunId) : undefined;
    const output = typeof e.output === "string" && !e.outputTruncated ? e.output : full;
    results[e.node] =
      e.status === "ok"
        ? { status: "ok", attempts: 1, durationMs: 0, ...(output !== undefined ? { output } : {}), ...(e.artifacts?.length ? { artifacts: e.artifacts } : {}), ...(e.unattached?.length ? { unattached: e.unattached } : {}) }
        : e.status === "error"
          ? { status: "error", attempts: 1, durationMs: 0, ...(e.detail ? { error: e.detail } : {}), ...(e.errorCode ? { errorCode: e.errorCode } : {}) }
          : // skipped: by its condition (no error, left out of the outputs) or because a step before it failed
            { status: "skipped", attempts: 0, durationMs: 0, ...(e.detail === "condition false" ? {} : { error: e.detail ?? "dependency did not succeed" }) };
  }
  const declared: DeclaredOutput[] = start.outputs.map((o) => ({ node: o.node, type: o.type, fallback: [...o.fallback], ...(o.label ? { label: o.label } : {}) }));
  return { workflow: start.workflow, task: start.task, ended: events.some((e) => e.type === "workflow.end"), outputs: resolveOutputs(declared, results) };
}

/**
 * The newest finished run of `workflow` with exactly `task`: runs whose trace never logged its end
 * (still going, or their process died) are passed over — that is what resuming is for.
 */
export async function latestFinishedRun(paths: WorkspacePaths, workflow: string, task: string): Promise<{ traceId: string; recorded: RecordedWorkflowRun } | undefined> {
  for (const traceId of await findWorkflowTraces(paths, workflow, task)) {
    const recorded = recordedWorkflowRun(await readTrace(paths, traceId));
    if (recorded?.ended && recorded.workflow === workflow && recorded.task === task) return { traceId, recorded };
  }
  return undefined;
}

/**
 * The steps a re-run reuses, as the engine restores them: recorded ok with their output, not asked for,
 * and every step they depend on reused as well. The rest run again.
 */
export function stepsReused(nodes: readonly { id: string; deps?: readonly string[] }[], recorded: RecordedWorkflowRun, again: readonly string[]): string[] {
  const reused = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of nodes) {
      if (reused.has(n.id) || again.includes(n.id) || !recorded.nodes[n.id] || !(n.deps ?? []).every((d) => reused.has(d))) continue;
      reused.add(n.id);
      grew = true;
    }
  }
  return nodes.filter((n) => reused.has(n.id)).map((n) => n.id);
}

/** The steps a re-run of `steps` runs: those, and every step that depends on them (directly or not), in the definition's order. */
export function stepsToRerun(nodes: readonly { id: string; deps?: readonly string[] }[], steps: readonly string[]): string[] {
  const known = new Set(nodes.map((n) => n.id));
  if (!steps.length) throw new ValidationError("name at least one step to run again");
  for (const s of steps) if (!known.has(s)) throw new ValidationError(`no step "${s}" in this workflow (its steps: ${[...known].join(", ")})`);
  const again = new Set(steps);
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of nodes) {
      if (!again.has(n.id) && (n.deps ?? []).some((d) => again.has(d))) {
        again.add(n.id);
        grew = true;
      }
    }
  }
  return nodes.filter((n) => again.has(n.id)).map((n) => n.id);
}

/**
 * The checkpoint a re-run starts from: the recorded steps that do not run again. It saves to `saveTo`
 * as the run goes, so a re-run that fails or is stopped part-way resumes like any other run.
 */
export function rerunCheckpoint(recorded: RecordedWorkflowRun, again: readonly string[], saveTo: WorkflowCheckpoint): WorkflowCheckpoint {
  const kept: Record<string, NodeResult> = {};
  for (const [id, r] of Object.entries(recorded.nodes)) if (!again.includes(id)) kept[id] = r;
  return { load: async () => structuredClone(kept), save: (nodes) => saveTo.save(nodes) };
}

export const NOTE_MAX = 2000;

/** Notes for steps' prompts (`{ step: text }`): only for agent steps that run, plain text up to NOTE_MAX characters each. */
export function parseStepNotes(raw: unknown, running: readonly string[], agentSteps: ReadonlySet<string>): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("notes must be an object of { step: text }");
  const out: Record<string, string> = {};
  for (const [step, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new ValidationError(`the note for ${step} must be text`);
    const note = value.trim();
    if (!note) continue;
    if (!agentSteps.has(step)) throw new ValidationError(`${step} is not an agent step of this workflow: it has no prompt to add a note to`);
    if (!running.includes(step)) throw new ValidationError(`${step} does not run again in this re-run: a note for it would not be read`);
    if (note.length > NOTE_MAX) throw new ValidationError(`the note for ${step} is longer than ${NOTE_MAX} characters`);
    out[step] = note;
  }
  return out;
}
