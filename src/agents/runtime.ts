import { BudgetExceededError, errorMessage, ForgeError, ModelCallError } from "../core/errors.js";
import { EventBus, type ContextEmitter, type RunStatus } from "../core/events.js";
import { newId } from "../core/ids.js";
import type { BudgetGate, ContextPolicy, RunInfo, RunOutcome, RunnerHooks } from "../core/plugin.js";
import { normalizeToolOutput, type Tool, type ToolContext, type ToolControl } from "../core/tool.js";
import {
  addUsage,
  emptyUsage,
  textOf,
  toolUsesOf,
  userMessage,
  type ContentBlock,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type SystemBlock,
  type ToolResultBlock,
  type ToolSpec,
  type ToolUseBlock,
  type Usage,
} from "../core/types.js";
import { callCost, DEFAULT_MODEL } from "../pricing/models.js";
import type { ModelProvider } from "../providers/provider.js";
import { estimatePrompt, estimateTokens } from "../tokens/estimate.js";
import type { AgentSpec } from "./agent.js";

export interface RuntimeOptions {
  provider: ModelProvider;
  bus?: EventBus;
  budget?: BudgetGate;
  /** Default context policy (agents may override). */
  context?: ContextPolicy;
  hooks?: RunnerHooks;
  defaultModel?: string;
  /** System-block labels that vary between runs; placed after the cached prefix. */
  volatileLabels?: string[];
}

export interface RunOptions {
  /** Pre-assigned run id (lets callers reference the run before it starts). */
  runId?: string;
  traceId?: string;
  parentRunId?: string;
  /** Prior conversation to continue (multi-turn chat, handoffs). */
  history?: Message[];
  signal?: AbortSignal;
  /** Abort the run after this many milliseconds (status "aborted"). */
  timeoutMs?: number;
  onText?: (delta: string) => void;
}

export interface RunResult extends RunOutcome {
  runId: string;
  traceId: string;
  agent: string;
  durationMs: number;
  error?: string;
  /**
   * The error's code when the run ended in an error, e.g. `backend_transient`: a temporary failure on
   * the model API's side, reported by an agent CLI, that is worth running again.
   */
  errorCode?: string;
  /** Set when a tool requested a handoff to another agent. */
  handoff?: { to: string; reason?: string };
}

const DEFAULT_MAX_TOKENS = 16_000;
const DEFAULT_MAX_TURNS = 20;
const PREVIEW_CHARS = 240;

/**
 * Executes agents: the model ↔ tool loop with plugins (skills, memory),
 * context policy, budget gate, hooks and full event tracing.
 */
/** Largest delay setTimeout accepts. */
const MAX_TIMER_MS = 2_147_483_647;

export class AgentRuntime {
  readonly provider: ModelProvider;
  readonly bus: EventBus;
  readonly budget: BudgetGate | undefined;
  readonly context: ContextPolicy | undefined;
  readonly hooks: RunnerHooks;
  readonly defaultModel: string;
  private readonly volatileLabels: Set<string>;
  /** Models already reported as having no price (one warning each). */
  private readonly warnedUnpriced = new Set<string>();

  constructor(opts: RuntimeOptions) {
    this.provider = opts.provider;
    this.bus = opts.bus ?? new EventBus();
    this.budget = opts.budget;
    this.context = opts.context;
    this.hooks = opts.hooks ?? {};
    this.defaultModel = opts.defaultModel ?? DEFAULT_MODEL;
    this.volatileLabels = new Set(opts.volatileLabels ?? ["memory"]);
  }

  async run(agent: AgentSpec, task: string, runOpts: RunOptions = {}): Promise<RunResult> {
    let timer: NodeJS.Timeout | undefined;
    let opts = runOpts;
    if (runOpts.timeoutMs !== undefined && runOpts.timeoutMs > 0) {
      const controller = new AbortController();
      // setTimeout overflows above 2^31-1 ms (~24.8 days) and would fire at once.
      const ms = Math.min(runOpts.timeoutMs, MAX_TIMER_MS);
      timer = setTimeout(() => controller.abort(new Error(`run timed out after ${runOpts.timeoutMs}ms`)), ms);
      const signal = runOpts.signal ? AbortSignal.any([runOpts.signal, controller.signal]) : controller.signal;
      opts = { ...runOpts, signal };
    }
    try {
      return await this.runInner(agent, task, opts);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runInner(agent: AgentSpec, task: string, opts: RunOptions): Promise<RunResult> {
    const started = Date.now();
    const runId = opts.runId ?? newId("run");
    const traceId = opts.traceId ?? runId;
    const model = agent.model ?? this.defaultModel;
    const events = this.bus.withContext({
      traceId,
      runId,
      agent: agent.name,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
    });
    const run: RunInfo = {
      traceId,
      runId,
      agent: agent.name,
      task,
      model,
      events,
      ...(opts.parentRunId ? { parentRunId: opts.parentRunId } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(this.budget ? { budget: this.budget } : {}),
      ...(opts.history?.length ? { history: opts.history.length } : {}),
    };
    events.emit({ type: "run.start", task, model, history: opts.history?.length ?? 0, ...(agent.effort ? { effort: agent.effort } : {}) });

    let usage: Usage = emptyUsage();
    let costUsd = 0;
    let turns = 0;
    let status: RunStatus = "ok";
    let output = "";
    let error: string | undefined;
    let errorCode: string | undefined;
    let handoff: RunResult["handoff"];
    // Thinking blocks are bound to the exact system prompt, tools and prefix that
    // produced them. A new run rebuilds system/tools (memory recall, another
    // agent after a handoff), so replaying earlier thinking could be rejected by
    // the API's history-editing check. Dropping all of them is always valid.
    let messages: Message[] = [...withoutThinking(opts.history ?? []), userMessage(task)];

    try {
      const system = await this.collectSystem(agent, run);
      const tools = this.collectTools(agent, run, events);
      const toolSpecs: ToolSpec[] = [...tools.values()].map((t) => t.spec);
      // For providers that are whole agents (CLI backends): one tool call made
      // inside the provider's run goes through the same path as a tool_use —
      // hooks, approvals and tool.call/tool.result events in this run's trace.
      // Control results (handoff, stop) cannot apply mid-call and are ignored.
      // `signal` ends calls still running when the provider's own run ends.
      const bridgeCall = async (name: string, input: Record<string, unknown>, signal?: AbortSignal) => {
        const use: ToolUseBlock = { type: "tool_use", id: newId("toolu_bridge"), name, input };
        const callRun = signal ? { ...run, signal: run.signal ? AbortSignal.any([run.signal, signal]) : signal } : run;
        const { blocks } = await this.executeTools([use], tools, callRun, events, undefined, false);
        const block = blocks[0];
        return { content: block?.content ?? "(no output)", isError: block?.isError ?? false };
      };
      const policy = agent.context ?? this.context;
      const caching = agent.promptCaching ?? true;
      const maxTurns = agent.maxTurns !== undefined && Number.isInteger(agent.maxTurns) && agent.maxTurns > 0 ? agent.maxTurns : DEFAULT_MAX_TURNS;

      for (;;) {
        if (opts.signal?.aborted) {
          status = "aborted";
          const reason: unknown = opts.signal.reason;
          error = reason instanceof Error ? reason.message : "aborted";
          output = lastAssistantText(messages);
          break;
        }
        if (turns >= maxTurns) {
          status = "max_turns";
          output = lastAssistantText(messages);
          break;
        }
        turns++;
        if (policy) messages = await policy.prepare(messages, { run, system, tools: toolSpecs, turn: turns });

        const req: ModelRequest = {
          model,
          system: caching ? markCachePrefix(system, this.volatileLabels, agent.cacheTtl) : system,
          messages,
          maxTokens: agent.maxTokens ?? DEFAULT_MAX_TOKENS,
          ...(toolSpecs.length > 0 ? { tools: toolSpecs } : {}),
          ...(agent.effort ? { effort: agent.effort } : {}),
          ...(caching ? { cacheTail: true } : {}),
          ...(caching && agent.cacheTtl === "1h" ? { cacheTtl: "1h" as const } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
          metadata: { runId, traceId, agent: agent.name, ...(agent.access ? { access: agent.access } : {}), ...(agent.nativeTools === false ? { nativeTools: "none" } : {}) },
        };
        const estimate = estimatePrompt(req);
        events.emit({ type: "model.request", model, turn: turns, segments: estimate.segments, estInputTokens: estimate.total, ...(req.effort ? { effort: req.effort } : {}) });
        this.budget?.check({ traceId, runId, agent: agent.name }, estimate.total, model);
        await this.hooks.beforeModel?.({ system: req.system, messages, tools: toolSpecs, turn: turns }, run);

        let res: ModelResponse;
        try {
          res = await this.provider.complete(req, {
            ...(opts.onText ? { onText: opts.onText } : {}),
            ...(tools.size > 0 ? { callTool: bridgeCall } : {}),
          });
        } catch (err) {
          if (err instanceof ModelCallError) {
            // The call failed but spent tokens: book them (ledger, budgets, run totals), then fail as before.
            const spent = err.spent;
            const priced = callCost(spent, model);
            if (priced.unpriced) this.warnUnpriced(events, spent.model || model);
            const spentCost = priced.costUsd;
            usage = addUsage(usage, spent.usage);
            costUsd += spentCost;
            events.emit({
              type: "model.response",
              model: spent.model || model,
              turn: turns,
              usage: spent.usage,
              costUsd: spentCost,
              stopReason: "error",
              latencyMs: spent.latencyMs ?? 0,
              ...(priced.unpriced ? { unpriced: true as const } : {}),
            });
          }
          throw err;
        }
        // A provider-reported cost wins; otherwise the price table (see pricedModelId for which id).
        const priced = callCost(res, model);
        if (priced.unpriced) this.warnUnpriced(events, res.model || model);
        usage = addUsage(usage, res.usage);
        costUsd += priced.costUsd;
        const replyText = textOf(res.content);
        events.emit({
          type: "model.response",
          model: res.model || model,
          turn: turns,
          usage: res.usage,
          costUsd: priced.costUsd,
          stopReason: res.stopReason,
          latencyMs: res.latencyMs ?? 0,
          ...(replyText ? { text: replyText.slice(0, 2000) } : {}),
          ...(priced.unpriced ? { unpriced: true as const } : {}),
          ...(res.simulated ? { simulated: true as const } : {}),
          ...(res.effortSent !== undefined ? { effortSent: res.effortSent } : {}),
          ...(res.reportedModel ? { reportedModel: res.reportedModel } : {}),
        });
        await this.hooks.afterModel?.(res, run);

        if (res.content.length > 0) messages = [...messages, { role: "assistant", content: res.content }];

        const toolUses = toolUsesOf(res.content);
        if (res.stopReason === "refusal") {
          status = "error";
          error = "model refused the request";
          output = replyText;
          break;
        }
        if (res.stopReason === "pause_turn") continue;
        // A reply cut off by max_tokens or by a full context window: its last tool input may be partial.
        const cutOff = res.stopReason === "max_tokens" || res.stopReason === "model_context_window_exceeded" ? res.stopReason : undefined;
        if (toolUses.length === 0) {
          output = replyText;
          if (cutOff === "max_tokens") {
            events.emit({ type: "log", level: "warn", message: "response hit max_tokens; output may be truncated" });
          } else if (cutOff) {
            events.emit({
              type: "log",
              level: "warn",
              message: "the conversation filled the model's context window; output may be truncated — shorten it (a stronger --context preset, or a new conversation)",
            });
          }
          break;
        }

        const truncatedInputs = cutOff;
        const results = await this.executeTools(toolUses, tools, run, events, truncatedInputs, agent.parallelTools ?? true);
        messages = [...messages, { role: "user", content: results.blocks }];
        const control = results.controls[0];
        if (control) {
          output = control.reason ?? replyText;
          if (control.type === "handoff") handoff = control.reason !== undefined ? { to: control.to, reason: control.reason } : { to: control.to };
          break;
        }
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        status = "budget_exceeded";
        error = err.message;
        output = lastAssistantText(messages);
      } else if (opts.signal?.aborted) {
        status = "aborted";
        error = opts.signal.reason instanceof Error ? opts.signal.reason.message : errorMessage(err);
      } else {
        status = "error";
        error = errorMessage(err);
        if (err instanceof ForgeError) errorCode = err.code;
      }
    }

    const outcome: RunOutcome = { status, output, messages, usage, costUsd, turns };
    for (const plugin of agent.plugins ?? []) {
      if (!plugin.onRunEnd) continue;
      try {
        await plugin.onRunEnd(run, outcome);
      } catch (err) {
        events.emit({ type: "log", level: "warn", message: `plugin ${plugin.name} onRunEnd failed: ${errorMessage(err)}` });
      }
    }
    const durationMs = Date.now() - started;
    events.emit({
      type: "run.end",
      status,
      output,
      usage,
      costUsd,
      turns,
      durationMs,
      ...(error !== undefined ? { error } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
    const result: RunResult = { ...outcome, runId, traceId, agent: agent.name, durationMs };
    if (error !== undefined) result.error = error;
    if (errorCode !== undefined) result.errorCode = errorCode;
    if (handoff) result.handoff = handoff;
    return result;
  }

  /** Once per model: its calls count as $0, which USD budgets and cost checks cannot vouch for. */
  private warnUnpriced(events: ContextEmitter, model: string): void {
    if (this.warnedUnpriced.has(model)) return;
    this.warnedUnpriced.add(model);
    events.emit({
      type: "log",
      level: "warn",
      message:
        `no price for model "${model}" (not in forge's table or .forge/pricing.json): its calls are recorded as $0 and USD budgets do not limit them. ` +
        `Add its price to .forge/pricing.json (0 for a free local model) or use token budgets.`,
    });
  }

  private async collectSystem(agent: AgentSpec, run: RunInfo): Promise<SystemBlock[]> {
    const blocks: SystemBlock[] = [{ text: agent.instructions, label: "instructions" }];
    for (const plugin of agent.plugins ?? []) {
      if (!plugin.systemBlocks) continue;
      const contributed = await plugin.systemBlocks(run);
      for (const b of contributed) if (b.text.trim()) blocks.push(b);
    }
    return blocks;
  }

  private collectTools(agent: AgentSpec, run: RunInfo, events: ContextEmitter): Map<string, Tool> {
    const tools = new Map<string, Tool>();
    const add = (t: Tool, origin: string) => {
      if (tools.has(t.spec.name)) {
        events.emit({ type: "log", level: "warn", message: `tool "${t.spec.name}" from ${origin} overrides an earlier tool` });
      }
      tools.set(t.spec.name, t);
    };
    for (const t of agent.tools ?? []) add(t, "agent");
    for (const plugin of agent.plugins ?? []) for (const t of plugin.tools?.(run) ?? []) add(t, `plugin ${plugin.name}`);
    return tools;
  }

  private async executeTools(
    uses: ToolUseBlock[],
    tools: Map<string, Tool>,
    run: RunInfo,
    events: ContextEmitter,
    truncatedInputs: "max_tokens" | "model_context_window_exceeded" | undefined,
    parallel: boolean,
  ): Promise<{ blocks: ToolResultBlock[]; controls: ToolControl[] }> {
    const ctx: ToolContext = {
      traceId: run.traceId,
      runId: run.runId,
      agent: run.agent,
      events,
      ...(run.signal ? { signal: run.signal } : {}),
    };
    const one = async (use: ToolUseBlock): Promise<{ block: ToolResultBlock; control?: ToolControl }> => {
      const started = Date.now();
      events.emit({ type: "tool.call", tool: use.name, toolUseId: use.id, input: use.input });
      let content: string;
      let isError = false;
      let executed = false;
      let control: ToolControl | undefined;
      // Hooks may throw (e.g. an approval prompt whose input closed): that must
      // still produce a tool_result for this tool_use, or the conversation
      // becomes invalid for the next request.
      let denied: void | string = undefined;
      let hookError: string | undefined;
      if (!truncatedInputs) {
        try {
          denied = await this.hooks.beforeTool?.({ name: use.name, input: use.input, id: use.id }, run);
        } catch (err) {
          hookError = `Tool call blocked: the beforeTool hook failed (${errorMessage(err)})`;
        }
      }
      if (truncatedInputs) {
        content =
          truncatedInputs === "max_tokens"
            ? "Tool input was cut off (max_tokens reached). Retry with a smaller input."
            : "Tool input was cut off: the conversation filled the context window. Finish with what you have, or ask for less at a time.";
        isError = true;
      } else if (hookError !== undefined) {
        content = hookError;
        isError = true;
      } else if (typeof denied === "string") {
        content = denied;
        isError = true;
      } else {
        const tool = tools.get(use.name);
        if (!tool) {
          content = `Unknown tool "${use.name}". Available tools: ${[...tools.keys()].join(", ") || "(none)"}`;
          isError = true;
        } else {
          executed = true;
          try {
            const out = normalizeToolOutput(await tool.run(use.input ?? {}, ctx));
            // Empty text is rejected by the Messages API; keep results non-empty.
            content = out.content === "" ? "(no output)" : out.content;
            isError = out.isError ?? false;
            control = out.control;
          } catch (err) {
            content = `Error: ${errorMessage(err)}`;
            isError = true;
          }
        }
      }
      const durationMs = Date.now() - started;
      events.emit({
        type: "tool.result",
        tool: use.name,
        toolUseId: use.id,
        isError,
        executed,
        estTokens: estimateTokens(content),
        durationMs,
        preview: content.slice(0, PREVIEW_CHARS),
      });
      try {
        await this.hooks.afterTool?.({ name: use.name, id: use.id, content, isError }, run);
      } catch (err) {
        events.emit({ type: "log", level: "warn", message: `afterTool hook failed for ${use.name}: ${errorMessage(err)}` });
      }
      const block: ToolResultBlock = isError
        ? { type: "tool_result", toolUseId: use.id, content, isError: true }
        : { type: "tool_result", toolUseId: use.id, content };
      return control ? { block, control } : { block };
    };

    const results: { block: ToolResultBlock; control?: ToolControl }[] = [];
    if (parallel) {
      results.push(...(await Promise.all(uses.map(one))));
    } else {
      for (const u of uses) results.push(await one(u));
    }
    return {
      blocks: results.map((r) => r.block),
      controls: results.flatMap((r) => (r.control ? [r.control] : [])),
    };
  }
}

/**
 * Order blocks as stable prefix then volatile blocks, and put one cache
 * breakpoint on the last stable block. Pure; returns new objects.
 */
export function markCachePrefix(system: SystemBlock[], volatileLabels: Set<string>, ttl?: "5m" | "1h"): SystemBlock[] {
  const stable = system.filter((b) => !volatileLabels.has(b.label ?? ""));
  const volatile = system.filter((b) => volatileLabels.has(b.label ?? ""));
  const ordered = [...stable, ...volatile].map((b) => ({ ...b }));
  const lastStable = stable.length - 1;
  const target = ordered[lastStable];
  if (target && !ordered.some((b) => b.cacheControl)) target.cacheControl = ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  return ordered;
}

/** Remove thinking blocks from every message (keeps a placeholder for emptied turns). */
export function withoutThinking(messages: readonly Message[]): Message[] {
  return messages.map((m) => {
    if (!m.content.some((b) => b.type === "thinking")) return m;
    const content = m.content.filter((b) => b.type !== "thinking");
    return { ...m, content: content.length ? content : [{ type: "text" as const, text: "(reasoning omitted)" }] };
  });
}

function lastAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "assistant") {
      const t = textOf(m.content as ContentBlock[]);
      if (t) return t;
    }
  }
  return "";
}
