import type { RunInfo, RunnerHooks } from "../core/plugin.js";

export interface ApprovalRequest {
  tool: string;
  input: Record<string, unknown>;
  agent: string;
  runId: string;
}

export interface ApprovalOptions {
  /** Tool names that need approval (default: ["write_file"]). */
  tools?: string[];
  /** Decide; return true to allow. */
  ask: (req: ApprovalRequest) => boolean | Promise<boolean>;
}

/**
 * Human-in-the-loop gate: before a listed tool runs, `ask` decides. A denial
 * becomes an error tool result the model can react to (the run continues).
 */
export function approvalHooks(opts: ApprovalOptions, base: RunnerHooks = {}): RunnerHooks {
  const gated = new Set(opts.tools ?? ["write_file"]);
  return {
    ...base,
    async beforeTool(call, run: RunInfo) {
      const prior = await base.beforeTool?.(call, run);
      if (typeof prior === "string") return prior;
      if (!gated.has(call.name)) return undefined;
      const ok = await opts.ask({ tool: call.name, input: call.input, agent: run.agent, runId: run.runId });
      return ok ? undefined : `The user denied ${call.name}. Do not retry it; explain what you wanted to change instead.`;
    },
  };
}
