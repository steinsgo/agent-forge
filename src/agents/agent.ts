import type { ContextPolicy, AgentPlugin } from "../core/plugin.js";
import type { Tool } from "../core/tool.js";
import type { AccessMode } from "../backends/types.js";
import type { Effort } from "../core/types.js";
import { ValidationError } from "../core/errors.js";

/** Declarative description of an agent. Runtime concerns live in AgentRuntime. */
export interface AgentSpec {
  /** Unique, tool-name-safe identifier: letters, digits, `_` and `-`. */
  name: string;
  /** One line on what the agent is good at (shown to supervisors/handoffs). */
  description?: string;
  /** Base system prompt. */
  instructions: string;
  model?: string;
  /** Max output tokens per model call (default 16000). */
  maxTokens?: number;
  effort?: Effort;
  /**
   * For agents run by a vendor CLI (model `claude-code`, `codex`, `gemini`):
   * what the CLI may do. It can only lower the ceiling the user granted
   * (ForgeOptions.cliAccess / --access), never raise it.
   */
  access?: AccessMode;
  /**
   * For agents run by a vendor CLI: false asks the CLI to offer none of its
   * own tools (Claude Code `--tools ""`), e.g. for a grader that must only
   * read the text it is given. CLIs without such a switch (Codex, Gemini CLI)
   * keep theirs. forge tools offered through the tool bridge are unaffected.
   */
  nativeTools?: boolean;
  tools?: Tool[];
  plugins?: AgentPlugin[];
  /** Max model calls per run (default 20). */
  maxTurns?: number;
  /** Overrides the runtime's context policy for this agent. */
  context?: ContextPolicy;
  /** Add prompt-cache breakpoints (default true). */
  promptCaching?: boolean;
  /** Cache entry lifetime: "5m" (default) or "1h" for sessions with long pauses. */
  cacheTtl?: "5m" | "1h";
  /** Execute multiple tool calls from one response concurrently (default true). */
  parallelTools?: boolean;
}

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function defineAgent(spec: AgentSpec): AgentSpec {
  if (!NAME_RE.test(spec.name)) {
    throw new ValidationError(`agent name "${spec.name}" must match ${NAME_RE}`);
  }
  if (!spec.instructions || !spec.instructions.trim()) {
    throw new ValidationError(`agent "${spec.name}" needs instructions`);
  }
  if (spec.maxTurns !== undefined && (!Number.isInteger(spec.maxTurns) || spec.maxTurns < 1)) {
    throw new ValidationError(`agent "${spec.name}": maxTurns must be a positive integer`);
  }
  return spec;
}
