import { newId, nowIso } from "./ids.js";
import type { Effort, StopReason, Usage } from "./types.js";

/**
 * Every observable thing in agent-forge is an event on an EventBus. Tracing,
 * the cost ledger, budget enforcement and the dashboard's live view are all
 * just subscribers, so features compose without knowing about each other.
 */
export interface EventContext {
  /** Root id shared by a top-level run and all of its sub-agent runs. */
  traceId?: string;
  runId?: string;
  parentRunId?: string;
  agent?: string;
}

export type RunStatus = "ok" | "error" | "budget_exceeded" | "max_turns" | "aborted";
export type BudgetMetric = "usd" | "tokens";

export type ForgeEventBody =
  | {
      type: "run.start";
      task: string;
      model: string;
      /** The reasoning effort the run asks for (absent: the provider's default). */
      effort?: Effort;
      /** Messages of an earlier conversation this run continues (a chat turn, a multi-turn eval case); 0 when it starts one. Absent in traces recorded before 2026-12-04. */
      history?: number;
    }
  | {
      type: "run.end";
      status: RunStatus;
      output?: string;
      error?: string;
      /** The error's code (e.g. `backend_transient`: a temporary failure on the model API's side). */
      errorCode?: string;
      usage: Usage;
      costUsd: number;
      turns: number;
      durationMs: number;
    }
  | {
      type: "model.request";
      model: string;
      turn: number;
      /** Estimated prompt tokens by segment label (system parts, history, tools). */
      segments: Record<string, number>;
      estInputTokens: number;
      /** The reasoning effort asked for (forge's level; what was sent is on the response). */
      effort?: Effort;
    }
  | {
      type: "model.response";
      model: string;
      turn: number;
      usage: Usage;
      costUsd: number;
      stopReason: StopReason;
      latencyMs: number;
      text?: string;
      /** The model has no price (none in forge's table or .forge/pricing.json, none reported): costUsd 0 means "unknown". */
      unpriced?: true;
      /** An offline provider (scripted, echo) made the reply up: usage and cost are simulated, not spent. */
      simulated?: true;
      /** This call's id (set by the bus when the emitter gives none): the ledger writes it, budget guards match it. */
      callId?: string;
      /** The effort value the provider sent (mapped to the backend's levels), or null when it sent none; absent: not reported. */
      effortSent?: string | null;
      /** The model the backend reports having used, when it reports one. */
      reportedModel?: string;
    }
  | { type: "tool.call"; tool: string; toolUseId: string; input: Record<string, unknown> }
  | {
      type: "tool.result";
      tool: string;
      toolUseId: string;
      isError: boolean;
      /** The tool's code ran (whatever it returned); false when the call was denied, blocked, unknown or cut off. */
      executed?: boolean;
      estTokens: number;
      durationMs: number;
      preview: string;
    }
  | {
      type: "context.compact";
      strategy: string;
      beforeTokens: number;
      afterTokens: number;
      detail?: string;
    }
  | { type: "skill.load"; skill: string; level: 2 | 3; resource?: string; estTokens: number }
  | { type: "memory.recall"; query: string; hits: number; estTokens: number }
  | { type: "memory.write"; memoryId: string; scope: string }
  | { type: "budget.warn"; scope: string; metric: BudgetMetric; used: number; limit: number }
  | { type: "budget.exceeded"; scope: string; metric: BudgetMetric; used: number; limit: number }
  | { type: "agent.delegate"; from: string; to: string; task: string; childRunId: string }
  | { type: "agent.handoff"; from: string; to: string; reason?: string }
  | {
      type: "workflow.start";
      workflow: string;
      task: string;
      nodes: string[];
      /** The results the workflow is for, in the order declared (absent when it declares none). */
      outputs?: { node: string; type: "text" | "image"; label?: string; fallback: string[] }[];
      /**
       * The model and effort each agent node runs with; `overridden` names what was set for this run,
       * `saved` marks settings a resumed run took from its saved progress. Absent in older traces.
       */
      settings?: Record<string, { model: string; effort?: Effort; overridden?: ("model" | "effort")[]; saved?: true }>;
      /** A re-run of steps of an earlier run: that run's trace and the steps asked for (the ones after them ran again too). */
      /** A re-run: the run it started from, the steps it ran again and the steps whose output was edited by hand. */
      rerunOf?: { traceId: string; steps: string[]; edited?: string[] };
      /** Steps whose text was given for this run instead of running them. */
      given?: string[];
      /** Notes added to steps' prompts for this run only. */
      notes?: Record<string, string>;
    }
  | {
      type: "workflow.node";
      workflow: string;
      node: string;
      status: "start" | "ok" | "error" | "skipped";
      detail?: string;
      /** With "error": the error's code (`backend_transient` means running the node again usually works). */
      errorCode?: string;
      /** With "ok"/"error" on an agent node: its (last) run. */
      nodeRunId?: string;
      /** With "ok", for nodes a declared output shows (the output itself or a stand-in): the node's output. */
      output?: string;
      /** Set when `output` was cut to fit the trace (the run's own output has it all). */
      outputTruncated?: true;
      /** With "ok": files the node made (images), under `.forge/artifacts/`. */
      artifacts?: { path: string; mime: "image/svg+xml" | "image/png"; bytes: number; width?: number; height?: number }[];
      /** With "ok", an attach step: files it could not take in, and why. */
      unattached?: { file: string; reason: string }[];
    }
  | {
      type: "workflow.end";
      workflow: string;
      /** "stopped": its signal aborted (a stop from the dashboard): steps not started did not run. */
      status: "ok" | "error" | "stopped";
      durationMs: number;
    }
  | {
      type: "log";
      level: "debug" | "info" | "warn" | "error";
      message: string;
      /**
       * Set when a vendor CLI agent reports using a tool (Claude Code `Read`, Codex `command_execution`, …);
       * `bridged` when the call went to forge's tool bridge and is also traced as a forge tool call.
       */
      activity?: { backend: string; tool: string; bridged?: boolean };
    };

export type ForgeEvent = ForgeEventBody & EventContext & { ts: string };
export type ForgeEventType = ForgeEvent["type"];
export type EventOf<T extends ForgeEventType> = Extract<ForgeEvent, { type: T }>;

/** Input accepted by `emit`: timestamp optional, context optional. */
export type ForgeEventInput = ForgeEventBody & EventContext & { ts?: string };

type AnyHandler = (event: ForgeEvent) => void;

export class EventBus {
  private readonly handlers = new Map<string, Set<AnyHandler>>();

  /** Subscribe to one event type, or "*" for all. Returns an unsubscribe fn. */
  on<T extends ForgeEventType>(type: T, handler: (event: EventOf<T>) => void): () => void;
  on(type: "*", handler: (event: ForgeEvent) => void): () => void;
  on(type: string, handler: AnyHandler): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  /**
   * Dispatch synchronously. A throwing subscriber never breaks the emitter:
   * the error is reported on stderr and other subscribers still run.
   */
  emit(input: ForgeEventInput): ForgeEvent {
    const event = { ...input, ts: input.ts ?? nowIso() } as ForgeEvent;
    // Each model call gets an id: its ledger line carries it, so a budget guard that counted the call
    // live (from this event) can skip exactly that line when it reads the ledger.
    // An id the emitter gave is kept if the ledger can carry it (1–64 characters), else replaced.
    if (event.type === "model.response" && !(typeof event.callId === "string" && event.callId.length > 0 && event.callId.length <= 64)) event.callId = newId("call");
    for (const key of [event.type, "*"]) {
      const set = this.handlers.get(key);
      if (!set) continue;
      for (const handler of [...set]) {
        try {
          handler(event);
        } catch (err) {
          process.stderr.write(`[agent-forge] event handler for ${event.type} threw: ${String(err)}\n`);
        }
      }
    }
    return event;
  }

  /** An emitter that stamps every event with the given context. */
  withContext(ctx: EventContext): ContextEmitter {
    return new ContextEmitter(this, ctx);
  }

  listenerCount(type?: string): number {
    if (type) return this.handlers.get(type)?.size ?? 0;
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }
}

export class ContextEmitter {
  constructor(
    readonly bus: EventBus,
    readonly ctx: EventContext,
  ) {}

  emit(input: ForgeEventInput): ForgeEvent {
    return this.bus.emit({ ...this.ctx, ...input } as ForgeEventInput);
  }

  child(extra: EventContext): ContextEmitter {
    return new ContextEmitter(this.bus, { ...this.ctx, ...extra });
  }
}
