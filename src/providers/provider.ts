import type { ModelRequest, ModelResponse } from "../core/types.js";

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

/**
 * Minimal contract every model backend implements. Everything else in
 * agent-forge (runner, context, budgets, tracing) is provider-agnostic.
 */
export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse>;
  /** Exact prompt token count, when the backend supports it. */
  countTokens?(req: Omit<ModelRequest, "maxTokens">): Promise<number>;
}
