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
      // Text written by hand stays marked as such when a later re-run reuses it.
      ...(e.detail === "edited by hand" ? { byHand: "edited" as const } : e.detail === "given by hand" ? { byHand: "given" as const } : {}),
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

/**
 * The steps that run in this run, for checking what is set for them (notes, a model or effort): in a re-run
 * every step not reused from the recorded run (a step that failed there runs again too), in a resume every
 * step whose saved result is not ok, else all — minus steps edited or given by hand.
 */
export function stepsRunning(
  nodes: readonly { id: string; deps?: readonly string[] }[],
  run: { recorded?: RecordedWorkflowRun; again?: readonly string[]; saved?: Readonly<Record<string, { status: string }>> },
  given: Readonly<Record<string, string>>,
  edited: readonly string[] = [],
): string[] {
  const reused = run.recorded ? new Set(stepsReused(nodes, run.recorded, run.again ?? [])) : new Set<string>();
  return nodes
    .map((n) => n.id)
    .filter((id) => !reused.has(id) && !edited.includes(id) && given[id] === undefined && (!run.saved || run.saved[id]?.status !== "ok"));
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
export function rerunCheckpoint(recorded: RecordedWorkflowRun, again: readonly string[], saveTo: WorkflowCheckpoint, edits: Readonly<Record<string, string>> = {}): WorkflowCheckpoint {
  const kept: Record<string, NodeResult> = Object.create(null) as Record<string, NodeResult>;
  for (const [id, r] of Object.entries(recorded.nodes)) if (!again.includes(id)) kept[id] = r;
  // An edited step is restored with the text written for it, as if it had answered that. One whose text
  // was given by hand stays given: it is still the writer's own, whatever comes before it.
  for (const [id, text] of Object.entries(edits)) {
    const prev = recorded.nodes[id];
    kept[id] = { status: "ok", output: text, byHand: prev?.byHand === "given" ? "given" : "edited", attempts: 0, durationMs: 0, ...(prev?.artifacts?.length ? { artifacts: prev.artifacts } : {}) };
  }
  return { load: async () => structuredClone(kept), save: (nodes) => saveTo.save(nodes) };
}

/**
 * An edited step is restored only when every step before it is: one that did not finish in the recorded
 * run would run again, and so would the edited step, its edit lost. Throws naming the step instead.
 */
export function checkEditsRestorable(edits: Readonly<Record<string, string>>, nodes: readonly { id: string; deps?: readonly string[] }[], recorded: RecordedWorkflowRun): void {
  for (const id of Object.keys(edits)) {
    const missing: string[] = [];
    const seen = new Set<string>();
    const walk = (ds: readonly string[]) => {
      for (const d of ds) {
        if (seen.has(d)) continue;
        seen.add(d);
        if (recorded.nodes[d]?.status !== "ok") missing.push(d);
        walk(nodes.find((n) => n.id === d)?.deps ?? []);
      }
    };
    walk(nodes.find((n) => n.id === id)?.deps ?? []);
    if (missing.length) throw new ValidationError(`${id} is edited, but ${missing.join(", ")} before it did not finish in that run: run those again first (--rerun), then edit`);
  }
}

/** Longest text an edit may give a step (a long post is a few thousand characters). */
export const EDIT_MAX = 100_000;

/**
 * Text given by hand in the recorded run, given again in a re-run to every step not named to run again:
 * that text never depended on the step's inputs, so a step after one that runs again — or one whose
 * earlier step failed in that run, which cannot be reused — keeps it. A step named to run again is the
 * model's to write. (A step that can be reused is restored with the same text.)
 */
export function givenAgain(recorded: RecordedWorkflowRun, named: readonly string[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [id, r] of Object.entries(recorded.nodes)) {
    if (r.byHand === "given" && !named.includes(id) && typeof r.output === "string" && r.output.trim()) out[id] = r.output;
  }
  return out;
}

/**
 * Text saved with a run's progress for its steps, as a resume gives it again: kept only where the workflow,
 * as it is now, still has that agent step (a step renamed or turned into a render step since runs instead).
 */
export function givenStillFits(saved: Readonly<Record<string, string>> | undefined, nodes: readonly { id: string; agent?: string }[]): { given: Record<string, string>; dropped: string[] } {
  const given: Record<string, string> = Object.create(null) as Record<string, string>;
  const dropped: string[] = [];
  for (const [step, text] of Object.entries(saved ?? {})) {
    if (nodes.find((n) => n.id === step)?.agent && typeof text === "string" && text.trim()) given[step] = text;
    else dropped.push(step);
  }
  return { given, dropped };
}

/**
 * A task's saved progress that a re-run would replace, worth finishing first: the run stopped part-way
 * with a step finished, text given by hand or notes (what `--resume` gives again, and the CLI says so). A
 * run whose checks failed before it started, with none of those, holds nothing to keep.
 */
export function progressWorthKeeping(
  saved: Readonly<Record<string, NodeResult>> | undefined,
  given: Readonly<Record<string, string>> | undefined,
  notes?: Readonly<Record<string, string>>,
): boolean {
  if (!saved) return false;
  const results = Object.values(saved);
  return results.some((n) => n.status !== "ok") && (results.some((n) => n.status === "ok") || Object.keys(given ?? {}).length > 0 || Object.keys(notes ?? {}).length > 0);
}

/**
 * Text given for agent steps of a new run (`{ step: text }`, a writer's own draft): those steps do not
 * run, their output is that text. Agent steps only, not empty, at most EDIT_MAX characters each.
 */
export function parseGiven(raw: unknown, nodes: readonly { id: string; agent?: string }[]): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("given must be an object of { step: text }");
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [step, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new ValidationError(`the text given for ${step} must be text`);
    const node = nodes.find((n) => n.id === step);
    if (!node) throw new ValidationError(`no step "${step}" in this workflow`);
    if (!node.agent) throw new ValidationError(`${step} is not an agent step: only an agent's text can be given`);
    if (!value.trim()) throw new ValidationError(`the text given for ${step} is empty`);
    if (value.length > EDIT_MAX) throw new ValidationError(`the text given for ${step} is longer than ${EDIT_MAX} characters`);
    out[step] = value;
  }
  return out;
}

/**
 * Edits for a re-run (`{ step: text }`): agent steps' outputs written by hand. Each edited step keeps that
 * text and every step after it runs again; a step whose inputs run again cannot be edited (its edit would
 * be thrown away). Returns the edits and the steps to run again (`again`, the edited ones not among them).
 */
export function planEdits(
  raw: unknown,
  nodes: readonly { id: string; deps?: readonly string[]; agent?: string }[],
  rerunSteps: readonly string[],
): { edits: Record<string, string>; again: string[] } {
  // Nothing edited: the steps named run again (and at least one must be named).
  if (raw === undefined || raw === null) return { edits: {}, again: stepsToRerun(nodes, rerunSteps) };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("edits must be an object of { step: text }");
  const agentSteps = new Set(nodes.filter((n) => n.agent).map((n) => n.id));
  const edits: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [step, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new ValidationError(`the edit for ${step} must be text`);
    if (!nodes.some((n) => n.id === step)) throw new ValidationError(`no step "${step}" in this workflow`);
    if (!agentSteps.has(step)) throw new ValidationError(`${step} is not an agent step: only an agent's text can be edited`);
    if (!value.trim()) throw new ValidationError(`the edit for ${step} is empty`);
    if (value.length > EDIT_MAX) throw new ValidationError(`the edit for ${step} is longer than ${EDIT_MAX} characters`);
    edits[step] = value;
  }
  const edited = Object.keys(edits);
  if (!edited.length) return { edits, again: stepsToRerun(nodes, rerunSteps) };
  const explicit = rerunSteps.length ? stepsToRerun(nodes, rerunSteps) : [];
  for (const id of edited) {
    if (rerunSteps.includes(id)) throw new ValidationError(`${id} is edited: it cannot also run again (its edit would be replaced)`);
  }
  // The steps after an edited one: their inputs changed.
  const after = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of nodes) {
      if (after.has(n.id) || edits[n.id] !== undefined) continue;
      if ((n.deps ?? []).some((d) => edits[d] !== undefined || after.has(d))) {
        after.add(n.id);
        grew = true;
      }
    }
  }
  const again = nodes.filter((n) => explicit.includes(n.id) || after.has(n.id)).map((n) => n.id);
  // An edited step after one that runs again would be restored only if its inputs were: refuse instead of dropping the edit.
  for (const id of edited) {
    const deps = nodes.find((n) => n.id === id)?.deps ?? [];
    const upstream = new Set<string>();
    const walk = (ds: readonly string[]) => {
      for (const d of ds) {
        if (upstream.has(d)) continue;
        upstream.add(d);
        walk(nodes.find((n) => n.id === d)?.deps ?? []);
      }
    };
    walk(deps);
    const rerunning = [...upstream].filter((u) => again.includes(u));
    if (rerunning.length) throw new ValidationError(`${id} is edited, but ${rerunning.join(", ")} before it runs again: edit it after that run instead`);
  }
  return { edits, again };
}

export const NOTE_MAX = 2000;

/**
 * A model or effort set for steps that do not run in this run (reused or edited in a re-run, or given) is
 * refused, as a note for them is: it would not be used, yet the trace would record it as set for this run.
 */
export function checkSettingsRun(overrides: Readonly<Record<string, unknown>>, running: readonly string[]): void {
  const idle = Object.keys(overrides).filter((id) => !running.includes(id));
  if (idle.length) {
    throw new ValidationError(`${idle.join(", ")} ${idle.length === 1 ? "does" : "do"} not run in this run (reused, edited or given): a model or effort set for ${idle.length === 1 ? "it" : "them"} would not be used`);
  }
}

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
    if (!running.includes(step)) throw new ValidationError(`${step} does not run in this run (reused, edited or given): a note for it would not be read`);
    if (note.length > NOTE_MAX) throw new ValidationError(`the note for ${step} is longer than ${NOTE_MAX} characters`);
    out[step] = note;
  }
  return out;
}
