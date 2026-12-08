import { errorMessage, ForgeError, ValidationError } from "../core/errors.js";
import type { ContextEmitter } from "../core/events.js";
import { newId } from "../core/ids.js";
import type { AgentSpec } from "../agents/agent.js";
import type { AgentRuntime } from "../agents/runtime.js";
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

/** Inputs of a node: outputs of its dependencies keyed by node id. */
export type NodeInputs = Record<string, string>;

export interface WorkflowNode {
  id: string;
  deps?: string[];
  /** Agent node: runs this agent with `prompt(inputs, task)` (default: task + dep outputs). */
  agent?: AgentSpec;
  prompt?: (inputs: NodeInputs, task: string) => string;
  /** Function node (deterministic glue: parsing, routing, formatting). */
  fn?: (inputs: NodeInputs, ctx: { task: string; events: ContextEmitter }) => string | Promise<string>;
  /** Skip the node (and propagate "skipped") when this returns false. */
  when?: (inputs: NodeInputs) => boolean;
  /** Extra attempts after a failure (default 0). */
  retries?: number;
}

export type NodeStatus = "ok" | "error" | "skipped";

export interface NodeResult {
  status: NodeStatus;
  /** True when the result came from a checkpoint instead of a fresh run. */
  restored?: boolean;
  output?: string;
  error?: string;
  /** With "error": the error's code; `backend_transient` means running the node again usually works. */
  errorCode?: string;
  runId?: string;
  attempts: number;
  durationMs: number;
}

export interface WorkflowResult {
  status: "ok" | "error";
  /** Output of the sink nodes (nodes nobody depends on), joined. */
  output: string;
  nodes: Record<string, NodeResult>;
  order: string[][];
  /** Set when the last checkpoint save failed: progress on disk is stale or missing. */
  checkpointError?: string;
}

export interface WorkflowRunOptions {
  traceId?: string;
  concurrency?: number;
  signal?: AbortSignal;
  /** Keep running independent branches after a node fails (default true). */
  continueOnError?: boolean;
  /** Persist node results as they finish; on resume, successful nodes are not re-run. */
  checkpoint?: WorkflowCheckpoint;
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

  constructor(
    readonly name: string,
    nodes: WorkflowNode[],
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
  }

  run(runtime: AgentRuntime, task: string, opts: WorkflowRunOptions = {}): Promise<WorkflowResult & PatternTotals> {
    const traceId = opts.traceId ?? newId("trace");
    const meter = new TraceMeter(runtime.bus, traceId);
    const events = runtime.bus.withContext({ traceId, agent: `workflow:${this.name}` });
    // Carries the task the user gave: node runs only see their rendered prompts.
    events.emit({ type: "workflow.start", workflow: this.name, task, nodes: [...this.nodes.keys()] });
    return this.execute(runtime, task, traceId, events, opts).then(
      (r) => {
        const t = meter.stop();
        return { ...r, traceId, totalCostUsd: t.costUsd, totalUsage: t.usage, modelCalls: t.calls, ...(t.simulated ? { simulatedCalls: t.simulated, simulatedCostUsd: t.simulatedCostUsd } : {}) };
      },
      (err: unknown) => {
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
    // Restore successful nodes from a checkpoint (their dependencies must be restored too).
    const restored: Record<string, NodeResult> = Object.assign(Object.create(null) as Record<string, NodeResult>, await opts.checkpoint?.load());
    for (const layer of this.layers) {
      for (const id of layer) {
        const prev = restored[id];
        const deps = this.nodes.get(id)?.deps ?? [];
        if (prev?.status === "ok" && deps.every((d) => results[d]?.status === "ok")) {
          results[id] = { ...prev, restored: true };
          pending.delete(id);
          events.emit({ type: "workflow.node", workflow: this.name, node: id, status: "ok", detail: "restored from checkpoint" });
        }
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
    const running = new Map<string, Promise<void>>();
    const limit = Math.max(1, opts.concurrency ?? 4);
    const continueOnError = opts.continueOnError ?? true;
    let failed = false;

    const ready = (id: string) => (this.nodes.get(id)?.deps ?? []).every((d) => results[d] !== undefined);
    const emit = (node: string, status: "start" | "ok" | "error" | "skipped", detail?: string, errorCode?: string) =>
      events.emit({ type: "workflow.node", workflow: this.name, node, status, ...(detail !== undefined ? { detail } : {}), ...(errorCode !== undefined ? { errorCode } : {}) });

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
      if (deps.some((d) => results[d]?.status !== "ok") || (failed && !continueOnError)) {
        results[id] = { status: "skipped", attempts: 0, durationMs: 0, error: "dependency did not succeed" };
        emit(id, "skipped", "dependency did not succeed");
        return;
      }
      if (node.when && !node.when(inputs)) {
        results[id] = { status: "skipped", attempts: 0, durationMs: 0 };
        emit(id, "skipped", "condition false");
        return;
      }
      emit(id, "start");
      const attemptsAllowed = 1 + Math.max(0, node.retries ?? 0);
      let lastError = "";
      let lastCode: string | undefined;
      for (let attempt = 1; attempt <= attemptsAllowed; attempt++) {
        if (opts.signal?.aborted) {
          lastError = "aborted";
          break;
        }
        try {
          if (node.fn) {
            const output = await node.fn(inputs, { task, events });
            results[id] = { status: "ok", output, attempts: attempt, durationMs: Date.now() - started };
          } else {
            const agent = node.agent as AgentSpec;
            const prompt = node.prompt ? node.prompt(inputs, task) : defaultPrompt(task, inputs);
            const r = await runtime.run(agent, prompt, { traceId, ...(opts.signal ? { signal: opts.signal } : {}) });
            if (r.status !== "ok") throw new NodeRunError(`${agent.name} ended with ${r.status}${r.error ? `: ${r.error}` : ""}`, r.errorCode ?? (r.status === "error" ? undefined : r.status));
            results[id] = { status: "ok", output: r.output, runId: r.runId, attempts: attempt, durationMs: Date.now() - started };
          }
          emit(id, "ok");
          return;
        } catch (err) {
          lastError = errorMessage(err);
          lastCode = err instanceof NodeRunError ? err.errorCode : err instanceof ForgeError ? err.code : undefined;
        }
      }
      failed = true;
      results[id] = { status: "error", error: lastError, ...(lastCode !== undefined ? { errorCode: lastCode } : {}), attempts: attemptsAllowed, durationMs: Date.now() - started };
      emit(id, "error", lastError, lastCode);
    };

    while (pending.size > 0 || running.size > 0) {
      for (const id of [...pending]) {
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
    const dependedOn = new Set([...this.nodes.values()].flatMap((n) => n.deps ?? []));
    const sinks = [...this.nodes.keys()].filter((id) => !dependedOn.has(id));
    const output = sinks
      .map((id) => results[id])
      .filter((r): r is NodeResult => r?.status === "ok")
      .map((r) => r.output ?? "")
      .join("\n\n");
    const status = Object.values(results).some((r) => r.status === "error") ? "error" : "ok";
    return { status, output, nodes: results, order: this.layers, ...(checkpointError !== undefined ? { checkpointError } : {}) };
  }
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
