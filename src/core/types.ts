/**
 * Core domain types shared by every module.
 *
 * Erasable TypeScript only (no enums / parameter properties): the sources run
 * directly under Node's type stripping, with no build step.
 */

/** What an agent is for. Routing (runtime, model, effort) keys off the role. */
export type Role =
  | 'planner'
  | 'explorer'
  | 'implementer'
  | 'reviewer'
  | 'verifier'
  | 'synthesizer'
  | 'generalist';

export const ROLES: readonly Role[] = [
  'planner',
  'explorer',
  'implementer',
  'reviewer',
  'verifier',
  'synthesizer',
  'generalist',
];

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Token accounting for one model call or an aggregate of calls. */
export interface Usage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache. */
  cacheReadTokens: number;
  /** Input tokens written to the provider's prompt cache. */
  cacheWriteTokens: number;
  /** Cost in USD. Reported by the runtime when it knows; otherwise priced by the ledger. */
  costUsd: number;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

/** All input the model had to read, cached or not. */
export function totalInputTokens(u: Usage): number {
  return u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}

/** A spending limit. Any field left undefined is unlimited. */
export interface Budget {
  /** Max total tokens (input incl. cache + output). */
  maxTokens?: number;
  maxCostUsd?: number;
  /** Max agent turns per task (passed to runtimes that support it). */
  maxTurns?: number;
}

/** A configured worker: which runtime runs it, with which model and instructions. */
export interface AgentSpec {
  name: string;
  role: Role;
  /** Runtime id, e.g. `claude`, `codex`, `gemini`, `mock`. */
  runtime: string;
  model?: string;
  effort?: Effort;
  /** Extra role instructions appended to the stable prompt prefix. */
  instructions?: string;
  /** Skill names always offered to this agent, in addition to ranked matches. */
  skills?: string[];
  allowedTools?: string[];
  /** `read-only` agents must not modify the workspace. */
  access?: 'read-only' | 'workspace-write';
  budget?: Budget;
}

/** One unit of work handed to one agent. */
export interface TaskSpec {
  id: string;
  title: string;
  prompt: string;
  role?: Role;
  /** Explicit agent name; overrides role-based routing. */
  agent?: string;
  /** Task ids whose results this task needs. */
  dependsOn?: string[];
  /** How the result is judged; shown to the agent and to reviewers. */
  acceptance?: string;
  /** Working directory override (e.g. a git worktree). */
  cwd?: string;
}

export type TaskStatus = 'pending' | 'blocked' | 'running' | 'done' | 'failed' | 'skipped';

export interface TaskResult {
  taskId: string;
  agent: string;
  runtime: string;
  model?: string;
  ok: boolean;
  /** The agent's final answer (full text; also saved as an artifact file). */
  output: string;
  /** Path of the artifact file holding `output`, relative to the run dir. */
  artifact?: string;
  usage: Usage;
  durationMs: number;
  turns?: number;
  error?: string;
}

/** Event kinds written to a run's append-only log. */
export type ForgeEventType =
  | 'run.start'
  | 'run.end'
  | 'task.queued'
  | 'task.start'
  | 'task.end'
  | 'agent.text'
  | 'agent.tool'
  | 'usage'
  | 'budget.warn'
  | 'budget.stop'
  | 'context.saved'
  | 'note';

export interface ForgeEvent {
  /** ISO timestamp. */
  ts: string;
  runId: string;
  type: ForgeEventType;
  taskId?: string;
  agent?: string;
  data: Record<string, unknown>;
}

export interface RunSummary {
  runId: string;
  title: string;
  pattern: string;
  startedAt: string;
  endedAt?: string;
  ok?: boolean;
  usage: Usage;
  tasks: Array<{
    id: string;
    title: string;
    status: TaskStatus;
    agent?: string;
    runtime?: string;
    model?: string;
    usage: Usage;
    durationMs?: number;
    error?: string;
  }>;
  /** Tokens kept out of model context by compression / handoff digests. */
  tokensSaved: number;
}
