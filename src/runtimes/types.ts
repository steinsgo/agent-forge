import type { Budget, Effort, Usage } from '../core/types.ts';

/** Everything a runtime needs to execute one task. */
export interface RuntimeRequest {
  /**
   * Stable instructions (role, skills catalog, memory index). Kept byte-identical
   * across tasks of the same agent so providers can serve it from prompt cache.
   */
  systemPrompt: string;
  /** The volatile part: the task itself plus upstream digests. */
  prompt: string;
  cwd: string;
  model?: string;
  effort?: Effort;
  allowedTools?: string[];
  access?: 'read-only' | 'workspace-write';
  budget?: Budget;
  signal?: AbortSignal;
}

/** Streamed while a task runs. */
export type RuntimeEvent =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; summary?: string }
  | { kind: 'usage'; usage: Usage };

export interface RuntimeResult {
  ok: boolean;
  /** Final answer text. */
  output: string;
  usage: Usage;
  /** Model that actually served the run, when the runtime reports it. */
  model?: string;
  turns?: number;
  error?: string;
  /** True when `usage.costUsd` came from the runtime rather than from estimation. */
  costReported?: boolean;
}

export interface RuntimeAvailability {
  ok: boolean;
  detail: string;
}

/**
 * A runtime wraps one way of executing an agent: a vendor CLI in headless mode,
 * an API loop, or a scripted mock. The orchestrator is runtime-agnostic.
 */
export interface Runtime {
  readonly id: string;
  /** Human-readable description for `forge doctor`. */
  readonly description: string;
  available(): Promise<RuntimeAvailability>;
  run(req: RuntimeRequest, onEvent?: (e: RuntimeEvent) => void): Promise<RuntimeResult>;
}
