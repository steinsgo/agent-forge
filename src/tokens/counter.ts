import type { Message, SystemBlock, ToolSpec } from "../core/types.js";
import { estimatePrompt, estimateTokens } from "./estimate.js";

export interface CountableRequest {
  model: string;
  system?: SystemBlock[];
  messages: Message[];
  tools?: ToolSpec[];
}

/**
 * Pluggable token counting. `exact` tells callers whether numbers come from
 * the provider's tokenizer (true) or the offline heuristic (false).
 */
export interface TokenCounter {
  readonly exact: boolean;
  countText(text: string, model?: string): Promise<number>;
  countRequest(req: CountableRequest): Promise<number>;
}

export class HeuristicTokenCounter implements TokenCounter {
  readonly exact = false;
  async countText(text: string): Promise<number> {
    return estimateTokens(text);
  }
  async countRequest(req: CountableRequest): Promise<number> {
    return estimatePrompt(req).total;
  }
}
