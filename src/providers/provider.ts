import { EFFORT_LEVELS, type Effort, type ModelRequest, type ModelResponse } from "../core/types.js";

export interface CompleteOptions {
  /** Called with text deltas as they stream (providers that cannot stream call it once). */
  onText?: (delta: string) => void;
  /**
   * Runs one of the request's tools through the caller's normal tool path
   * (hooks, approvals, trace events). Providers that are whole agents (CLI
   * backends) use it to offer forge's tools to the agent inside one call;
   * API providers ignore it and return tool_use blocks as usual.
   */
  callTool?: (name: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: string; isError: boolean }>;
}

/** How a provider would serve a model id: shown before a run starts (the dashboard's model settings). */
export interface ModelRoute {
  /** Where the call goes: anthropic, openai, claude-code, codex, gemini, or an offline provider's name. */
  backend: string;
  /** For people: "Anthropic API", "Codex CLI", … */
  label: string;
  /** The model as the backend is asked for it; undefined: the backend's own default model. */
  model?: string;
  /** forge's model table lists the model (true); false: only the backend can tell whether it exists (unverified). */
  known: boolean;
  /** Set when the backend is known not to take this model id (the run would fail, or use another model). */
  rejects?: string;
  /** Set when the id does not look like one the backend runs (it may still work: a custom or local model). */
  warning?: string;
  /**
   * What each reasoning-effort level is sent as: the backend's value, or null when nothing is sent
   * (the backend or the model has no effort setting).
   */
  efforts: Record<Effort, string | null>;
  /** About effort on this route: why nothing is sent, or what decides which levels work. */
  effortNote?: string;
  /** An offline provider (echo, scripted) answers: nothing is sent to a model, effort included. */
  offline?: true;
}

/** An effort table from one mapping (identity: `(e) => e`). */
export function effortTable(map: (e: Effort) => string | null): Record<Effort, string | null> {
  return Object.fromEntries(EFFORT_LEVELS.map((e) => [e, map(e)])) as Record<Effort, string | null>;
}

/** No effort is sent on this route, whatever the level. */
export const NO_EFFORT: Readonly<Record<Effort, string | null>> = effortTable(() => null);

/**
 * Minimal contract every model backend implements. Everything else in
 * agent-forge (runner, context, budgets, tracing) is provider-agnostic.
 */
export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse>;
  /** Exact prompt token count, when the backend supports it. */
  countTokens?(req: Omit<ModelRequest, "maxTokens">): Promise<number>;
  /**
   * How `model` would be served and what each effort level becomes, from the same rules the
   * provider uses when it sends a request. Absent: the provider does not say.
   */
  describeModel?(model: string): ModelRoute | undefined;
}
