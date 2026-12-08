import { ForgeError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import { validateConversation } from "../core/validate.js";
import type { ContentBlock, ModelRequest, ModelResponse, StopReason, Usage } from "../core/types.js";
import { estimateBlockTokens, estimatePrompt } from "../tokens/estimate.js";
import { PromptCacheSimulator } from "./cache-sim.js";
import { getPricing } from "../pricing/models.js";
import { NO_EFFORT, type CompleteOptions, type ModelProvider, type ModelRoute } from "./provider.js";

/** What a script step may return; omitted fields are derived. */
export interface ScriptedReply {
  content: string | ContentBlock[];
  stopReason?: StopReason;
  usage?: Partial<Usage>;
}

export type ScriptStep =
  | string
  | ScriptedReply
  | ((req: ModelRequest, callIndex: number) => string | ScriptedReply | Promise<string | ScriptedReply>);

export interface ScriptedProviderOptions {
  name?: string;
  /** When the script runs out: "repeat-last" (default), "loop" or "error". */
  onExhausted?: "repeat-last" | "loop" | "error";
  /** Simulate prompt caching to fill cacheRead/cacheWrite usage (default true). */
  simulateCache?: boolean;
  /** Fake latency per call in ms (default 0). */
  latencyMs?: number;
  /** Reject structurally invalid conversations like the real API would (default true). */
  validate?: boolean;
}

/**
 * Deterministic offline provider. Feed it a list of replies (or functions of
 * the request) and it plays them back, recording every request in `calls`.
 * Usage is estimated from the actual request so ledgers, budgets and
 * benchmarks behave realistically without network access.
 */
export class ScriptedProvider implements ModelProvider {
  readonly name: string;
  readonly calls: ModelRequest[] = [];
  private readonly steps: ScriptStep[];
  private readonly opts: Required<Omit<ScriptedProviderOptions, "name">>;
  private readonly cache = new PromptCacheSimulator();

  constructor(steps: ScriptStep[] | ((req: ModelRequest, callIndex: number) => string | ScriptedReply | Promise<string | ScriptedReply>), opts: ScriptedProviderOptions = {}) {
    this.steps = typeof steps === "function" ? [steps] : steps;
    if (this.steps.length === 0) throw new Error("ScriptedProvider needs at least one step");
    this.name = opts.name ?? "scripted";
    this.opts = {
      onExhausted: typeof steps === "function" ? "repeat-last" : (opts.onExhausted ?? "repeat-last"),
      simulateCache: opts.simulateCache ?? true,
      latencyMs: opts.latencyMs ?? 0,
      validate: opts.validate ?? true,
    };
  }

  /** Offline: whatever the model id, this provider answers and sends nothing anywhere. */
  describeModel(model: string): ModelRoute {
    return {
      backend: this.name,
      label: `offline (${this.name})`,
      model,
      known: getPricing(model) !== undefined,
      efforts: NO_EFFORT,
      effortNote: "an offline provider answers: nothing is sent to a model, so the level is only recorded",
      offline: true,
    };
  }

  async complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    const index = this.calls.length;
    this.calls.push(structuredClone({ ...req, signal: undefined }));
    if (req.signal?.aborted) throw new Error("aborted");
    if (this.opts.validate) {
      const issues = validateConversation(req.messages);
      if (issues.length) throw new ForgeError("invalid_conversation", `invalid conversation sent to the model: ${issues.map((i) => `messages[${i.index}]: ${i.message}`).join("; ")}`);
    }
    const step = this.pick(index);
    const raw = typeof step === "function" ? await step(req, index) : step;
    const reply: ScriptedReply = typeof raw === "string" ? { content: raw } : raw;
    const content: ContentBlock[] =
      typeof reply.content === "string" ? [{ type: "text", text: reply.content }] : reply.content;
    const stopReason: StopReason =
      reply.stopReason ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
    if (this.opts.latencyMs > 0) await new Promise((r) => setTimeout(r, this.opts.latencyMs));

    const outputTokens = content.reduce((n, b) => n + estimateBlockTokens(b), 0);
    const base: Usage = this.opts.simulateCache
      ? this.cache.usageFor(req, outputTokens)
      : { inputTokens: estimatePrompt(req).total, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const usage: Usage = { ...base, ...reply.usage };

    if (opts?.onText) {
      for (const b of content) if (b.type === "text") opts.onText(b.text);
    }
    return { id: newId("msg"), model: req.model, content, stopReason, usage, latencyMs: this.opts.latencyMs, simulated: true };
  }

  private pick(index: number): ScriptStep {
    const n = this.steps.length;
    if (index < n) return this.steps[index] as ScriptStep;
    switch (this.opts.onExhausted) {
      case "loop":
        return this.steps[index % n] as ScriptStep;
      case "error":
        throw new Error(`ScriptedProvider exhausted after ${n} steps`);
      default:
        return this.steps[n - 1] as ScriptStep;
    }
  }
}

/** Replies with the last user text — handy for smoke tests and CLI demos. */
export class EchoProvider extends ScriptedProvider {
  constructor() {
    super(
      (req) => {
        const last = [...req.messages].reverse().find((m) => m.role === "user");
        const t = last?.content.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : "")).join("") ?? "";
        return `echo: ${t}`;
      },
      { name: "echo" },
    );
  }
}
