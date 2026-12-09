import { join } from "node:path";
import { errorMessage, ForgeError, ValidationError } from "../core/errors.js";
import type { ContextEmitter } from "../core/events.js";
import { newId } from "../core/ids.js";
import type { AgentSpec } from "../agents/agent.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { ArtifactRef, ArtifactStore } from "./artifacts.js";
import type { ResolvedNodeSettings } from "./node-settings.js";
import { TraceMeter } from "./meter.js";
import type { PatternTotals } from "./patterns.js";

/** An agent node whose run did not end ok, with the run's error code (if any) kept for the node result. */
class NodeRunError extends Error {
  constructor(
    message: string,
    readonly errorCode: string | undefined,
  ) {
    super(message);
    this.name = "NodeRunError";
  }
}

/** Longest node output a `workflow.node` event carries (a declared output's text; the run keeps all of it). */
const EVENT_OUTPUT_MAX = 200_000;

/** Inputs of a node: outputs of its dependencies keyed by node id. */
export type NodeInputs = Record<string, string>;

export interface WorkflowNode {
  id: string;
  deps?: string[];
  /** Agent node: runs this agent with `prompt(inputs, task)` (default: task + dep outputs). */
  agent?: AgentSpec;
  prompt?: (inputs: NodeInputs, task: string) => string;
  /** Function node (deterministic glue: parsing, routing, formatting, rendering an image). */
  fn?: (inputs: NodeInputs, ctx: WorkflowFnContext) => string | WorkflowFnResult | Promise<string | WorkflowFnResult>;
  /**
   * Agent node: images the agent writes in the workspace (paths relative to its root), kept with
   * the trace when the node succeeds. A file missing, not an image, or older than the step fails it.
   */
  collect?: string[];
  /**
   * Checked before the run starts any step, when this node is to run (not restored): a throw fails the run
   * there and then, naming the reason — before the steps ahead of it spend anything (a render step's logo
   * file that is missing).
   */
  preflight?: (ctx: Pick<WorkflowFnContext, "task" | "traceId"> & { artifacts?: Pick<NonNullable<WorkflowFnContext["artifacts"]>, "read"> }) => Promise<void>;
  /** Skip the node (and propagate "skipped") when this returns false. */
  when?: (inputs: NodeInputs) => boolean;
  /** Extra attempts after a failure (default 0). */
  retries?: number;
}

/** What a function node gets besides its inputs. */
export interface WorkflowFnContext {
  task: string;
  events: ContextEmitter;
  traceId: string;
  /** The run's stop signal: a long node function checks it (and yields) between pieces of work. */
  signal?: AbortSignal;
  /** Keeps files the node makes (images) with the trace; set when the run has an artifacts store. */
  artifacts?: {
    save(name: string, data: Uint8Array | string, meta?: { width?: number; height?: number }): Promise<ArtifactRef>;
    /** Copy an image the workspace has (a path relative to its root) into the trace; see ArtifactStore.collect. */
    collect(workspacePath: string, opts: { name: string; notBefore?: number }): Promise<ArtifactRef>;
    /** Read an image the workspace has, by the same rules, without keeping it (a render step's logo). */
    read?(workspacePath: string, opts?: { maxBytes?: number }): Promise<{ data: Buffer; mime: "image/svg+xml" | "image/png" }>;
  };
}

/** A file a step was asked to hand over but could not (missing, not an image, too large…), and why. */
export interface UnattachedFile {
  file: string;
  reason: string;
}

/** A function node's result when it made files besides its text output. */
export interface WorkflowFnResult {
  output: string;
  artifacts?: ArtifactRef[];
  /** Files it could not take in; the node still succeeds with the rest. */
  unattached?: UnattachedFile[];
}

export type OutputType = "text" | "image";

/** A result the workflow is for: shown first (the dashboard's "Final outputs"), in the order declared. */
export interface WorkflowOutput {
  node: string;
  /** "text" (default): the node's output; "image": the images it made. */
  type?: OutputType;
  label?: string;
  /** Nodes whose results stand in, marked partial, when `node` does not succeed (default: the nodes it depends on). */
  fallback?: string[];
}

/** A declared output with its defaults filled in. */
export interface DeclaredOutput {
  node: string;
  type: OutputType;
  label?: string;
  fallback: string[];
}

/** A declared output once the run is over. */
export interface ResolvedOutput {
  /** The node the output was declared for. */
  node: string;
  label?: string;
  /** What the entry holds: text, or images. */
  type: OutputType;
  /** final: the node's own result; partial: a stand-in's, because the node did not succeed; missing: nothing to show. */
  status: "final" | "partial" | "missing";
  /** The node the content comes from (the declared node itself when final). */
  from?: string;
  text?: string;
  artifacts?: ArtifactRef[];
  /** Files the step could not take in (an attach step): the entry shows the rest. */
  unattached?: UnattachedFile[];
  /** Why the declared node has no result of its own (partial, missing). */
  reason?: string;
}

export type NodeStatus = "ok" | "error" | "skipped";

export interface NodeResult {
  status: NodeStatus;
  /** True when the result came from a checkpoint instead of a fresh run. */
  restored?: boolean;
  /** The output was written by hand, not by the step: edited in a re-run, or given for a new run. */
  byHand?: "edited" | "given";
  output?: string;
  error?: string;
  /** With "error": the error's code; `backend_transient` means running the node again usually works. */
  errorCode?: string;
  runId?: string;
  /** Files the node made (images), kept in `.forge/artifacts/<traceId>/`. */
  artifacts?: ArtifactRef[];
  /** Files an attach step could not take in, and why (the ones it could are in `artifacts`). */
  unattached?: UnattachedFile[];
  attempts: number;
  durationMs: number;
}

export interface WorkflowResult {
  status: "ok" | "error";
  /**
   * The declared text outputs that finished (in the order declared), joined; for a workflow
   * that declares none, the outputs of its sink nodes (nodes nobody depends on).
   */
  output: string;
  /** The declared outputs, in the order declared (absent when the workflow declares none). */
  outputs?: ResolvedOutput[];
  nodes: Record<string, NodeResult>;
  order: string[][];
  /** Set when the last checkpoint save failed: progress on disk is stale or missing. */
  checkpointError?: string;
  /** The run was stopped (its signal aborted): steps not yet started did not run, the one in flight ended early. */
  stopped?: true;
}

export interface WorkflowRunOptions {
  traceId?: string;
  concurrency?: number;
  signal?: AbortSignal;
  /** Keep running independent branches after a node fails (default true). */
  continueOnError?: boolean;
  /** Persist node results as they finish; on resume, successful nodes are not re-run. */
  checkpoint?: WorkflowCheckpoint;
  /** Where nodes keep the files they make (render nodes, agent nodes that `collect` images). */
  artifacts?: ArtifactStore;
  /** The model settings each agent node runs with (see node-settings.ts): recorded on `workflow.start`. */
  nodeSettings?: Record<string, ResolvedNodeSettings>;
  /** A note added to an agent step's prompt for this run only ("Note for this run: …"), by node id. */
  notes?: Record<string, string>;
  /** Recorded on `workflow.start` when this run re-runs steps of an earlier one (see rerun.ts). */
  rerunOf?: { traceId: string; steps: string[]; edited?: string[] };
  /**
   * Agent steps whose text is given for this run (a writer's own draft): when its turn comes, such a step
   * does not run — its output is this text (`byHand: "given"`), whatever its inputs did. Recorded on
   * `workflow.start` and saved with the run's progress, so a resume gives it again.
   */
  given?: Record<string, string>;
}

/** Storage for node results so an interrupted or failed workflow can resume. */
export interface WorkflowCheckpoint {
  load(): Promise<Record<string, NodeResult> | undefined>;
  save(nodes: Record<string, NodeResult>): Promise<void>;
}

/**
 * DAG of agent and function nodes (LangGraph-style, minus the ceremony).
 * Nodes run as soon as their dependencies finish, up to `concurrency` at once.
 */
export class Workflow {
  readonly nodes: Map<string, WorkflowNode>;
  /** Topological layers; nodes in a layer are independent. */
  readonly layers: string[][];
  /** The results the workflow is for, in the order declared. */
  readonly outputs: DeclaredOutput[];

  constructor(
    readonly name: string,
    nodes: WorkflowNode[],
    opts: { outputs?: WorkflowOutput[] } = {},
  ) {
    this.nodes = new Map();
    for (const n of nodes) {
      if (this.nodes.has(n.id)) throw new ValidationError(`workflow ${name}: duplicate node id "${n.id}"`);
      if (!n.agent === !n.fn) throw new ValidationError(`workflow ${name}: node "${n.id}" needs exactly one of agent or fn`);
      this.nodes.set(n.id, n);
    }
    for (const n of nodes) {
      for (const d of n.deps ?? []) {
        if (!this.nodes.has(d)) throw new ValidationError(`workflow ${name}: node "${n.id}" depends on unknown "${d}"`);
      }
    }
    this.layers = topoLayers(nodes, name);
    this.outputs = (opts.outputs ?? []).map((o): DeclaredOutput => {
      const node = this.nodes.get(o.node);
      if (!node) throw new ValidationError(`workflow ${name}: an output names unknown node "${o.node}"`);
      if (o.type !== undefined && o.type !== "text" && o.type !== "image") throw new ValidationError(`workflow ${name}: output ${o.node}: type must be text or image`);
      const fallback = [...(o.fallback ?? node.deps ?? [])];
      for (const f of fallback) {
        if (f === o.node || !this.nodes.has(f)) throw new ValidationError(`workflow ${name}: output ${o.node}: fallback "${f}" is not another node of the workflow`);
      }
      return { node: o.node, type: o.type ?? "text", ...(o.label ? { label: o.label } : {}), fallback };
    });
  }

  run(runtime: AgentRuntime, task: string, opts: WorkflowRunOptions = {}): Promise<WorkflowResult & PatternTotals> {
    const traceId = opts.traceId ?? newId("trace");
    const meter = new TraceMeter(runtime.bus, traceId);
    const events = runtime.bus.withContext({ traceId, agent: `workflow:${this.name}` });
    // Carries the task the user gave: node runs only see their rendered prompts.
    events.emit({
      type: "workflow.start",
      workflow: this.name,
      task,
      nodes: [...this.nodes.keys()],
      ...(this.outputs.length ? { outputs: structuredClone(this.outputs) } : {}),
      ...(opts.nodeSettings && Object.keys(opts.nodeSettings).length ? { settings: structuredClone(opts.nodeSettings) } : {}),
      ...(opts.rerunOf ? { rerunOf: { traceId: opts.rerunOf.traceId, steps: [...opts.rerunOf.steps], ...(opts.rerunOf.edited?.length ? { edited: [...opts.rerunOf.edited] } : {}) } } : {}),
      ...(opts.notes && Object.keys(opts.notes).length ? { notes: { ...opts.notes } } : {}),
      ...(opts.given && Object.keys(opts.given).length ? { given: Object.keys(opts.given) } : {}),
    });
    const started = Date.now();
    return this.execute(runtime, task, traceId, events, opts).then(
      (r) => {
        events.emit({ type: "workflow.end", workflow: this.name, status: r.stopped ? "stopped" : r.status, durationMs: Date.now() - started });
        const t = meter.stop();
        return { ...r, traceId, totalCostUsd: t.costUsd, totalUsage: t.usage, modelCalls: t.calls, ...(t.simulated ? { simulatedCalls: t.simulated, simulatedCostUsd: t.simulatedCostUsd } : {}) };
      },
      (err: unknown) => {
        events.emit({ type: "workflow.end", workflow: this.name, status: "error", durationMs: Date.now() - started });
        meter.stop();
        throw err;
      },
    );
  }

  private async execute(
    runtime: AgentRuntime,
    task: string,
    traceId: string,
    events: ContextEmitter,
    opts: WorkflowRunOptions,
  ): Promise<WorkflowResult> {
    // Null-prototype maps: node ids such as "constructor" must not read inherited properties.
    const results: Record<string, NodeResult> = Object.create(null) as Record<string, NodeResult>;
    const pending = new Set(this.nodes.keys());
    // Nodes whose output a declared output shows (the node itself or a stand-in) carry it in their events, and so
    // do function nodes (render, attach: no run of their own) and restored nodes (their runs are in an earlier
    // trace) — a later re-run reads their outputs from this one; a restored node's in full, whatever its length.
    const shown = new Set(this.outputs.flatMap((o) => [o.node, ...o.fallback]));
    const emit = (node: string, status: "start" | "ok" | "error" | "skipped", extra: { detail?: string; errorCode?: string; nodeRunId?: string; result?: NodeResult } = {}) => {
      const r = extra.result;
      const output = r && (shown.has(node) || r.restored || r.byHand || this.nodes.get(node)?.fn !== undefined) ? r.output : undefined;
      // Restored and hand-written outputs are kept whole: a later re-run reads them from this trace.
      const cap = r?.restored || r?.byHand ? Number.POSITIVE_INFINITY : EVENT_OUTPUT_MAX;
      events.emit({
        type: "workflow.node",
        workflow: this.name,
        node,
        status,
        ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
        ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
        ...(extra.nodeRunId !== undefined ? { nodeRunId: extra.nodeRunId } : {}),
        ...(output !== undefined ? { output: output.slice(0, cap), ...(output.length > cap ? { outputTruncated: true as const } : {}) } : {}),
        ...(r?.artifacts?.length ? { artifacts: r.artifacts } : {}),
        ...(r?.unattached?.length ? { unattached: r.unattached } : {}),
      });
    };
    // Restore successful nodes from a checkpoint (their dependencies must be restored too). The files a
    // restored node made are copied into this trace; a node whose files are gone runs again.
    const restored: Record<string, NodeResult> = Object.assign(Object.create(null) as Record<string, NodeResult>, await opts.checkpoint?.load());
    for (const layer of this.layers) {
      for (const id of layer) {
        const prev = restored[id];
        const deps = this.nodes.get(id)?.deps ?? [];
        if (prev?.status !== "ok" || !deps.every((d) => results[d]?.status === "ok")) continue;
        let artifacts = prev.artifacts;
        if (artifacts?.length && opts.artifacts) {
          const store = opts.artifacts;
          artifacts = await Promise.all(artifacts.map((a) => store.adopt(traceId, a))).catch(() => undefined);
          if (!artifacts) continue;
        }
        results[id] = { ...prev, ...(artifacts ? { artifacts } : {}), restored: true };
        pending.delete(id);
        emit(id, "ok", { detail: prev.byHand ? `${prev.byHand} by hand` : "restored from checkpoint", ...(prev.runId ? { nodeRunId: prev.runId } : {}), result: results[id] });
      }
    }
    let saving: Promise<void> = Promise.resolve();
    let checkpointError: string | undefined;
    const persist = () => {
      if (!opts.checkpoint) return;
      const snapshot = structuredClone(results);
      const cp = opts.checkpoint;
      saving = saving
        .then(() => cp.save(snapshot))
        .then(
          () => {
            checkpointError = undefined;
          },
          (err: unknown) => {
            checkpointError = errorMessage(err);
            events.emit({ type: "log", level: "warn", message: `workflow ${this.name}: checkpoint save failed: ${checkpointError}` });
          },
        );
    };
    // What would fail later is said now, before any step spends anything: the run ends here, every step to
    // run marked (the failing ones with the reason, the others not started). The progress is saved like any
    // failed run's, so a resume (once the cause is fixed) reuses what was restored.
    const problems: [string, string][] = [];
    const store = opts.artifacts;
    for (const id of pending) {
      if (opts.given && Object.hasOwn(opts.given, id)) continue; // it will not run
      const check = this.nodes.get(id)?.preflight;
      if (!check) continue;
      try {
        await check({ task, traceId, ...(store?.read ? { artifacts: { read: store.read.bind(store) } } : {}) });
      } catch (err) {
        problems.push([id, errorMessage(err)]);
      }
    }
    if (problems.length) {
      const failing = problems.map(([id]) => id).join(", ");
      for (const id of [...pending]) {
        const problem = problems.find(([p]) => p === id);
        results[id] = problem
          ? { status: "error", error: `${problem[1]} (checked before the run started: no step ran)`, attempts: 0, durationMs: 0 }
          : { status: "skipped", attempts: 0, durationMs: 0, error: `not started: ${failing} cannot run` };
        emit(id, problem ? "error" : "skipped", { detail: results[id]?.error as string });
      }
      pending.clear();
      persist();
    }
    const running = new Map<string, Promise<void>>();
    const limit = Math.max(1, opts.concurrency ?? 4);
    const continueOnError = opts.continueOnError ?? true;
    let failed = false;

    const ready = (id: string) => (this.nodes.get(id)?.deps ?? []).every((d) => results[d] !== undefined);

    const runNode = async (id: string): Promise<void> => {
      try {
        await runNodeInner(id);
      } finally {
        persist();
      }
    };
    const runNodeInner = async (id: string): Promise<void> => {
      const node = this.nodes.get(id) as WorkflowNode;
      const deps = node.deps ?? [];
      const started = Date.now();
      const inputs: NodeInputs = Object.create(null) as NodeInputs;
      for (const d of deps) inputs[d] = results[d]?.output ?? "";
      // Given text: the step does not run, its output is what was given for it — whatever its inputs did.
      if (opts.given && Object.hasOwn(opts.given, id)) {
        results[id] = { status: "ok", output: opts.given[id] as string, byHand: "given", attempts: 0, durationMs: 0 };
        emit(id, "ok", { detail: "given by hand", result: results[id] });
        return;
      }
      if (deps.some((d) => results[d]?.status !== "ok") || (failed && !continueOnError)) {
        results[id] = { status: "skipped", attempts: 0, durationMs: 0, error: "dependency did not succeed" };
        emit(id, "skipped", { detail: "dependency did not succeed" });
        return;
      }
      if (node.when && !node.when(inputs)) {
        results[id] = { status: "skipped", attempts: 0, durationMs: 0 };
        emit(id, "skipped", { detail: "condition false" });
        return;
      }
      emit(id, "start");
      const attemptsAllowed = 1 + Math.max(0, node.retries ?? 0);
      let lastError = "";
      let lastCode: string | undefined;
      let lastRunId: string | undefined;
      const store = opts.artifacts;
      for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
        if (opts.signal?.aborted) {
          // Stopped: no (further) attempt. An attempt that ran keeps its own message.
          if (!lastError) lastError = opts.signal.reason instanceof Error ? opts.signal.reason.message : "stopped";
          lastCode ??= "aborted";
          break;
        }
        const attemptStarted = Date.now();
        try {
          if (node.fn) {
            const ctx: WorkflowFnContext = {
              task,
              events,
              traceId,
              ...(opts.signal ? { signal: opts.signal } : {}),
              ...(store ? { artifacts: { save: (name, data, meta) => store.save(traceId, name, data, meta), collect: (path, o) => store.collect(traceId, path, o), ...(store.read ? { read: store.read.bind(store) } : {}) } } : {}),
            };
            const out = fnResult(id, await node.fn(inputs, ctx));
            results[id] = {
              status: "ok",
              output: out.output,
              ...(out.artifacts?.length ? { artifacts: out.artifacts } : {}),
              ...(out.unattached?.length ? { unattached: out.unattached } : {}),
              attempts: attempt,
              durationMs: Date.now() - started,
            };
          } else {
            const agent = node.agent as AgentSpec;
            const base = node.prompt ? node.prompt(inputs, task) : defaultPrompt(task, inputs);
            const note = opts.notes && Object.hasOwn(opts.notes, id) ? opts.notes[id] : undefined;
            const prompt = note ? `${base}\n\nNote for this run: ${note}` : base;
            const r = await runtime.run(agent, prompt, { traceId, ...(opts.signal ? { signal: opts.signal } : {}) });
            lastRunId = r.runId;
            if (r.status !== "ok") throw new NodeRunError(`${agent.name} ended with ${r.status}${r.error ? `: ${r.error}` : ""}`, r.errorCode ?? (r.status === "error" ? undefined : r.status));
            const artifacts: ArtifactRef[] = [];
            for (const file of node.collect ?? []) {
              if (!store) throw new ValidationError(`node ${id} keeps ${file} as an output: run the workflow with an artifacts store`);
              artifacts.push(await store.collect(traceId, file, { name: `${id}-${file.split(/[\\/]/).pop() ?? file}`, notBefore: attemptStarted }));
            }
            results[id] = { status: "ok", output: r.output, runId: r.runId, ...(artifacts.length ? { artifacts } : {}), attempts: attempt, durationMs: Date.now() - started };
          }
          emit(id, "ok", { ...(lastRunId ? { nodeRunId: lastRunId } : {}), result: results[id] });
          return;
        } catch (err) {
          lastError = errorMessage(err);
          lastCode = err instanceof NodeRunError ? err.errorCode : err instanceof ForgeError ? err.code : undefined;
        }
      }
      failed = true;
      results[id] = { status: "error", error: lastError, ...(lastCode !== undefined ? { errorCode: lastCode } : {}), ...(lastRunId ? { runId: lastRunId } : {}), attempts: attemptsAllowed, durationMs: Date.now() - started };
      emit(id, "error", { detail: lastError, ...(lastCode !== undefined ? { errorCode: lastCode } : {}), ...(lastRunId ? { nodeRunId: lastRunId } : {}) });
    };

    while (pending.size > 0 || running.size > 0) {
      for (const id of [...pending]) {
        // Stopped: nothing new starts; the steps in flight end (their runs see the same signal).
        if (opts.signal?.aborted) break;
        if (running.size >= limit) break;
        if (!ready(id)) continue;
        pending.delete(id);
        const p = runNode(id).finally(() => running.delete(id));
        running.set(id, p);
      }
      if (running.size === 0) break; // nothing runnable (should not happen for a valid DAG)
      await Promise.race(running.values());
    }

    await saving;
    // A stop that came after every step had finished changes nothing.
    const stopped = opts.signal?.aborted === true && (pending.size > 0 || Object.values(results).some((r) => r.status === "error" && r.errorCode === "aborted"));
    const status = stopped || Object.values(results).some((r) => r.status === "error") ? "error" : "ok";
    const end = { ...(checkpointError !== undefined ? { checkpointError } : {}), ...(stopped ? { stopped: true as const } : {}) };
    if (this.outputs.length) {
      const outputs = resolveOutputs(this.outputs, results);
      const output = outputs
        .filter((o) => o.status === "final" && o.type === "text")
        .map((o) => o.text ?? "")
        .join("\n\n");
      return { status, output, outputs, nodes: results, order: this.layers, ...end };
    }
    const dependedOn = new Set([...this.nodes.values()].flatMap((n) => n.deps ?? []));
    const sinks = [...this.nodes.keys()].filter((id) => !dependedOn.has(id));
    const output = sinks
      .map((id) => results[id])
      .filter((r): r is NodeResult => r?.status === "ok")
      .map((r) => r.output ?? "")
      .join("\n\n");
    return { status, output, nodes: results, order: this.layers, ...end };
  }
}

/**
 * The declared outputs of a finished run, in the order declared (never in the order nodes
 * finished). A node that did not succeed is stood in for by its fallbacks' results, marked
 * partial; one skipped because its condition was false is left out (it was not this run's
 * path). A stand-in that is itself declared for the same kind of content is not repeated.
 */
export function resolveOutputs(outputs: readonly DeclaredOutput[], results: Record<string, NodeResult>): ResolvedOutput[] {
  const declared = new Set(outputs.map((o) => `${o.type}:${o.node}`));
  const resolved: ResolvedOutput[] = [];
  for (const o of outputs) {
    const base = { node: o.node, ...(o.label ? { label: o.label } : {}) };
    const r = results[o.node];
    if (r?.status === "skipped" && r.error === undefined) continue;
    if (r?.status === "ok") {
      const unattached = r.unattached?.length ? { unattached: r.unattached } : {};
      if (o.type === "text") resolved.push({ ...base, type: "text", status: "final", from: o.node, text: r.output ?? "" });
      else if (r.artifacts?.length) resolved.push({ ...base, type: "image", status: "final", from: o.node, artifacts: r.artifacts, ...unattached });
      else resolved.push({ ...base, type: "image", status: "missing", reason: `${o.node} finished without saving an image`, ...unattached });
      continue;
    }
    const reason = !r
      ? `${o.node} did not run`
      : r.status === "error" && r.errorCode === "aborted"
        ? `${o.node} was stopped before it finished`
        : r.status === "error"
          ? `${o.node} failed${r.error ? `: ${r.error}` : ""}`
          : `${o.node} was skipped: ${r.error ?? "dependency did not succeed"}`;
    let stoodIn = false;
    for (const f of o.fallback) {
      const rf = results[f];
      if (rf?.status !== "ok") continue;
      const images = o.type === "image" && Boolean(rf.artifacts?.length);
      if (declared.has(`${images ? "image" : "text"}:${f}`)) continue;
      resolved.push(
        images
          ? { ...base, type: "image", status: "partial", from: f, artifacts: rf.artifacts ?? [], ...(rf.unattached?.length ? { unattached: rf.unattached } : {}), reason }
          : { ...base, type: "text", status: "partial", from: f, text: rf.output ?? "", reason },
      );
      stoodIn = true;
    }
    if (!stoodIn) resolved.push({ ...base, type: o.type, status: "missing", reason });
  }
  return resolved;
}

/**
 * Declared outputs as text for people and agents: a heading per output, then its text or its
 * image files (as paths under `artifactsRoot`, the workspace's `.forge/artifacts`).
 */
export function describeOutputs(outputs: readonly ResolvedOutput[], artifactsRoot: string): string {
  return outputs
    .map((o) => {
      const name = o.label ? `${o.label} (${o.node})` : o.node;
      const head = o.status === "final" ? `## ${name}` : o.status === "partial" ? `## ${name} — partial: ${o.reason}; this is ${o.from}'s result` : `## ${name} — missing: ${o.reason}`;
      const body = [
        ...(o.artifacts?.length
          ? o.artifacts.map((a) => `${join(artifactsRoot, ...a.path.split("/"))} (${a.mime === "image/png" ? "PNG" : "SVG"}${a.width && a.height ? `, ${a.width}×${a.height}` : ""})`)
          : o.text
            ? [o.text]
            : []),
        ...(o.unattached ?? []).map((u) => `not attached: ${u.file} — ${u.reason}`),
      ].join("\n");
      return body ? `${head}\n${body}` : head;
    })
    .join("\n\n");
}

function fnResult(id: string, out: unknown): WorkflowFnResult {
  if (typeof out === "string") return { output: out };
  if (out && typeof out === "object" && typeof (out as WorkflowFnResult).output === "string") {
    const { artifacts, unattached } = out as WorkflowFnResult;
    if (artifacts !== undefined && !Array.isArray(artifacts)) throw new ValidationError(`node ${id}: artifacts must be a list`);
    if (unattached !== undefined && !Array.isArray(unattached)) throw new ValidationError(`node ${id}: unattached must be a list`);
    return { output: (out as WorkflowFnResult).output, ...(artifacts?.length ? { artifacts } : {}), ...(unattached?.length ? { unattached } : {}) };
  }
  throw new ValidationError(`node ${id}: a function node returns a string or { output, artifacts }`);
}

function defaultPrompt(task: string, inputs: NodeInputs): string {
  const parts = Object.entries(inputs).map(([k, v]) => `### Result of ${k}\n${v}`);
  return parts.length ? `${task}\n\n${parts.join("\n\n")}` : task;
}

function topoLayers(nodes: WorkflowNode[], name: string): string[][] {
  const indeg = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    indeg.set(n.id, (n.deps ?? []).length);
    for (const d of n.deps ?? []) children.set(d, [...(children.get(d) ?? []), n.id]);
  }
  const layers: string[][] = [];
  let frontier = nodes.filter((n) => (n.deps ?? []).length === 0).map((n) => n.id);
  let seen = 0;
  while (frontier.length > 0) {
    layers.push(frontier);
    seen += frontier.length;
    const next: string[] = [];
    for (const id of frontier) {
      for (const c of children.get(id) ?? []) {
        const left = (indeg.get(c) ?? 0) - 1;
        indeg.set(c, left);
        if (left === 0) next.push(c);
      }
    }
    frontier = next;
  }
  if (seen !== nodes.length) throw new ValidationError(`workflow ${name}: dependency cycle detected`);
  return layers;
}
