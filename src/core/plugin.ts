import type { ContextEmitter } from "./events.js";
import type { Tool } from "./tool.js";
import type { Message, ModelResponse, SystemBlock, ToolSpec, Usage } from "./types.js";

/**
 * Extension points used by the AgentRunner. Feature modules (skills, memory,
 * context, budget) implement these so the runner never depends on them
 * directly — they compose through these small interfaces.
 */

export interface RunInfo {
  traceId: string;
  runId: string;
  parentRunId?: string;
  agent: string;
  task: string;
  model: string;
  events: ContextEmitter;
  signal?: AbortSignal;
  /** The run's budget gate: helper model calls made for the run (memory extraction, compaction summaries) check it too. */
  budget?: BudgetGate;
  /** Messages of an earlier conversation this run continues (a chat turn, a multi-turn eval case); absent when it starts one. */
  history?: number;
}

export interface RunOutcome {
  status: "ok" | "error" | "budget_exceeded" | "max_turns" | "aborted";
  output: string;
  messages: Message[];
  usage: Usage;
  costUsd: number;
  turns: number;
}

/**
 * A plugin contributes system-prompt blocks (computed once at run start, so
 * the prompt prefix stays cache-stable) and tools, and may react to run end.
 */
export interface AgentPlugin {
  readonly name: string;
  systemBlocks?(run: RunInfo): Promise<SystemBlock[]> | SystemBlock[];
  tools?(run: RunInfo): Tool[];
  onRunEnd?(run: RunInfo, outcome: RunOutcome): Promise<void> | void;
}

export interface ContextPrepareInfo {
  run: RunInfo;
  system: SystemBlock[];
  tools: ToolSpec[];
  turn: number;
}

/**
 * Called before every model call with the working history; returns the
 * (possibly compacted) history to send AND keep. Implementations should only
 * rewrite history when a threshold is crossed so the prompt prefix stays
 * stable between compactions (prompt-cache friendly).
 */
export interface ContextPolicy {
  prepare(messages: Message[], info: ContextPrepareInfo): Promise<Message[]>;
}

export interface BudgetScope {
  traceId: string;
  runId: string;
  agent: string;
}

/**
 * Checked before every model call. Throws `BudgetExceededError` when a hard
 * limit is reached. Spend is tracked from `model.response` events on the bus.
 */
export interface BudgetGate {
  check(scope: BudgetScope, estInputTokens: number, model: string): void;
}

/** Hooks for observing/steering a run without subclassing the runner. */
export interface RunnerHooks {
  beforeModel?(req: { system: SystemBlock[]; messages: Message[]; tools: ToolSpec[]; turn: number }, run: RunInfo): void | Promise<void>;
  afterModel?(res: ModelResponse, run: RunInfo): void | Promise<void>;
  /** Return a string to short-circuit the tool (e.g. deny) with that result. */
  beforeTool?(call: { name: string; input: Record<string, unknown>; id: string }, run: RunInfo): void | string | Promise<void | string>;
  afterTool?(call: { name: string; id: string; content: string; isError: boolean }, run: RunInfo): void | Promise<void>;
}
