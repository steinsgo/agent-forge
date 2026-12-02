import type { ModelRequest, ModelResponse } from "../core/types.js";

export interface CompleteOptions {
  /** Called with text deltas as they stream (providers that cannot stream call it once). */
  onText?: (delta: string) => void;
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
