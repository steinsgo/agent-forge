import { newId } from "../core/ids.js";
import { defineTool, optionalString, requireString, type Tool } from "../core/tool.js";
import type { Message, Usage } from "../core/types.js";
import type { AgentSpec } from "../agents/agent.js";
import type { AgentRuntime, RunResult } from "../agents/runtime.js";
import { estimateTokens } from "../tokens/estimate.js";
import { TraceMeter } from "./meter.js";

export interface PatternOptions {
  traceId?: string;
  signal?: AbortSignal;
}

export interface PatternTotals {
  traceId: string;
  /** Cost/usage of every model call in the trace, sub-agents included. */
  totalCostUsd: number;
  totalUsage: Usage;
  modelCalls: number;
  /** How many of those calls an offline provider made up (scripted, echo), and their cost: simulated, not spent. */
  simulatedCalls?: number;
  simulatedCostUsd?: number;
}

async function metered<T>(runtime: AgentRuntime, opts: PatternOptions, fn: (traceId: string) => Promise<T>): Promise<T & PatternTotals> {
  const traceId = opts.traceId ?? newId("trace");
  const meter = new TraceMeter(runtime.bus, traceId);
  try {
    const value = await fn(traceId);
    const t = meter.stop();
    return { ...value, traceId, totalCostUsd: t.costUsd, totalUsage: t.usage, modelCalls: t.calls, ...(t.simulated ? { simulatedCalls: t.simulated, simulatedCostUsd: t.simulatedCostUsd } : {}) };
  } catch (err) {
    meter.stop();
    throw err;
  }
}

function runOpts(traceId: string, opts: PatternOptions, extra: { history?: Message[]; parentRunId?: string } = {}) {
  return { traceId, ...(opts.signal ? { signal: opts.signal } : {}), ...extra };
}

// ---------------------------------------------------------------------------
// Sequential pipeline
// ---------------------------------------------------------------------------

export interface PipelineStep {
  agent: AgentSpec;
  /** Build this step's task from the previous output (default: previous output verbatim). */
  prompt?: (previousOutput: string, originalInput: string, results: RunResult[]) => string;
}

export interface PipelineResult {
  status: "ok" | "error";
  output: string;
  steps: RunResult[];
}

/** Run agents one after another, feeding each output into the next step. */
export function runPipeline(
  runtime: AgentRuntime,
  steps: PipelineStep[],
  input: string,
  opts: PatternOptions = {},
): Promise<PipelineResult & PatternTotals> {
  return metered(runtime, opts, async (traceId) => {
    const results: RunResult[] = [];
    let current = input;
    for (const step of steps) {
      const task = step.prompt ? step.prompt(current, input, results) : current;
      const r = await runtime.run(step.agent, task, runOpts(traceId, opts));
      results.push(r);
      if (r.status !== "ok") return { status: "error" as const, output: r.output, steps: results };
      current = r.output;
    }
    return { status: "ok" as const, output: current, steps: results };
  });
}

// ---------------------------------------------------------------------------
// Parallel fan-out / fan-in
// ---------------------------------------------------------------------------

export interface ParallelBranch {
  agent: AgentSpec;
  task: string;
}

export interface ParallelOptions extends PatternOptions {
  concurrency?: number;
  /** Optional agent that merges the branch outputs. */
  aggregator?: AgentSpec;
  aggregatePrompt?: (results: RunResult[], branches: ParallelBranch[]) => string;
}

export interface ParallelResult {
  status: "ok" | "partial" | "error";
  output: string;
  branches: RunResult[];
  aggregate?: RunResult;
}

/** Run independent branches concurrently, then optionally aggregate. */
export function runParallel(
  runtime: AgentRuntime,
  branches: ParallelBranch[],
  opts: ParallelOptions = {},
): Promise<ParallelResult & PatternTotals> {
  return metered(runtime, opts, async (traceId) => {
    const results = await mapLimit(branches, opts.concurrency ?? 4, (b) => runtime.run(b.agent, b.task, runOpts(traceId, opts)));
    const okCount = results.filter((r) => r.status === "ok").length;
    const status = okCount === results.length ? "ok" : okCount === 0 ? "error" : "partial";
    const joined = results.map((r, i) => `## ${branches[i]?.agent.name ?? r.agent}\n${r.output}`).join("\n\n");
    if (!opts.aggregator) return { status, output: joined, branches: results } as ParallelResult;
    const prompt = opts.aggregatePrompt
      ? opts.aggregatePrompt(results, branches)
      : `Combine the following independent results into one coherent answer.\n\n${joined}`;
    const aggregate = await runtime.run(opts.aggregator, prompt, runOpts(traceId, opts));
    return {
      status: aggregate.status === "ok" ? status : "error",
      output: aggregate.output,
      branches: results,
      aggregate,
    } as ParallelResult;
  });
}

// ---------------------------------------------------------------------------
// Supervisor / sub-agent delegation (context isolation)
// ---------------------------------------------------------------------------

export interface DelegateOptions {
  toolName?: string;
  /** Results longer than this are cut (head + tail) before returning to the caller. */
  maxResultTokens?: number;
}

/**
 * A tool that lets an agent hand a self-contained sub-task to a worker agent.
 * The worker runs in a fresh, isolated context (its tool calls and file reads
 * never enter the caller's history); only its final answer comes back. This is
 * the main multi-agent token saver for exploration-heavy work.
 */
export function delegateTool(runtime: AgentRuntime, workers: AgentSpec[], opts: DelegateOptions = {}): Tool {
  const byName = new Map(workers.map((w) => [w.name, w]));
  const maxTokens = opts.maxResultTokens ?? 2000;
  const roster = workers.map((w) => `- ${w.name}: ${w.description ?? "(no description)"}`).join("\n");
  return defineTool(
    {
      name: opts.toolName ?? "delegate",
      description:
        "Delegate a self-contained sub-task to a specialist worker agent that works in its own fresh context and " +
        "returns only its final answer. Give complete instructions — the worker cannot see this conversation.\n" +
        `Workers:\n${roster}`,
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", enum: workers.map((w) => w.name), description: "Worker name" },
          task: { type: "string", description: "Complete, standalone instructions for the worker" },
          context: { type: "string", description: "Optional extra facts the worker needs" },
        },
        required: ["agent", "task"],
      },
    },
    async (input, ctx) => {
      const name = requireString(input, "agent");
      const task = requireString(input, "task");
      const extra = optionalString(input, "context");
      const worker = byName.get(name);
      if (!worker) return { content: `Unknown worker "${name}". Available: ${[...byName.keys()].join(", ")}`, isError: true };
      const childTask = extra ? `${task}\n\nContext:\n${extra}` : task;
      const childRunId = newId("run");
      ctx.events.emit({ type: "agent.delegate", from: ctx.agent, to: name, task: childTask.slice(0, 500), childRunId });
      const result = await runtime.run(worker, childTask, {
        runId: childRunId,
        traceId: ctx.traceId,
        parentRunId: ctx.runId,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const body = clipTokens(result.output || "(worker returned no output)", maxTokens);
      if (result.status !== "ok") {
        return { content: `Worker ${name} ended with status ${result.status}${result.error ? `: ${result.error}` : ""}.\n${body}`, isError: true };
      }
      return body;
    },
  );
}

export interface SupervisorOptions extends PatternOptions, DelegateOptions {}

/** Run a lead agent that can delegate to the given workers. */
export function runSupervisor(
  runtime: AgentRuntime,
  lead: AgentSpec,
  workers: AgentSpec[],
  task: string,
  opts: SupervisorOptions = {},
): Promise<{ result: RunResult } & PatternTotals> {
  const tool = delegateTool(runtime, workers, opts);
  const leadWithTool: AgentSpec = { ...lead, tools: [...(lead.tools ?? []), tool] };
  return metered(runtime, opts, async (traceId) => ({ result: await runtime.run(leadWithTool, task, runOpts(traceId, opts)) }));
}

// ---------------------------------------------------------------------------
// Handoffs (OpenAI Agents SDK style)
// ---------------------------------------------------------------------------

/** Tool `transfer_to_<agent>` that ends the current run and hands the conversation over. */
export function handoffTool(target: AgentSpec): Tool {
  return defineTool(
    {
      name: `transfer_to_${target.name}`,
      description: `Hand the conversation to ${target.name}${target.description ? ` — ${target.description}` : ""}. Use when the request is better handled by that agent.`,
      inputSchema: { type: "object", properties: { reason: { type: "string", description: "Why you are handing off" } } },
    },
    (input) => {
      const reason = optionalString(input, "reason");
      return {
        content: `Transferred to ${target.name}.`,
        control: reason !== undefined ? { type: "handoff", to: target.name, reason } : { type: "handoff", to: target.name },
      };
    },
  );
}

export interface HandoffOptions extends PatternOptions {
  maxHandoffs?: number;
  /** Allowed targets per agent name (default: every other agent). */
  routes?: Record<string, string[]>;
}

export interface HandoffResult {
  status: RunResult["status"] | "handoff_limit";
  output: string;
  finalAgent: string;
  path: string[];
  runs: RunResult[];
}

/**
 * Start with `entry`; whenever an agent calls a transfer tool, continue the
 * same conversation with the target agent (its own instructions and tools).
 */
export function runWithHandoffs(
  runtime: AgentRuntime,
  agents: AgentSpec[],
  entry: string,
  task: string,
  opts: HandoffOptions = {},
): Promise<HandoffResult & PatternTotals> {
  const byName = new Map(agents.map((a) => [a.name, a]));
  const withTools = (a: AgentSpec): AgentSpec => {
    const targets = (opts.routes?.[a.name] ?? agents.map((x) => x.name)).filter((n) => n !== a.name && byName.has(n));
    return { ...a, tools: [...(a.tools ?? []), ...targets.map((n) => handoffTool(byName.get(n) as AgentSpec))] };
  };
  return metered(runtime, opts, async (traceId) => {
    const runs: RunResult[] = [];
    const path: string[] = [];
    let current = byName.get(entry);
    if (!current) throw new Error(`unknown entry agent "${entry}"`);
    let history: Message[] = [];
    let currentTask = task;
    const max = opts.maxHandoffs ?? 5;
    for (let hop = 0; ; hop++) {
      path.push(current.name);
      const r = await runtime.run(withTools(current), currentTask, runOpts(traceId, opts, { history }));
      runs.push(r);
      if (!r.handoff) return { status: r.status, output: r.output, finalAgent: current.name, path, runs };
      const next = byName.get(r.handoff.to);
      if (!next || hop + 1 > max) {
        return { status: "handoff_limit" as const, output: r.output, finalAgent: current.name, path, runs };
      }
      runtime.bus.emit({
        type: "agent.handoff",
        traceId,
        runId: r.runId,
        agent: current.name,
        from: current.name,
        to: next.name,
        ...(r.handoff.reason !== undefined ? { reason: r.handoff.reason } : {}),
      });
      // Carry the conversation (including the transfer tool result) to the next agent.
      history = r.messages;
      currentTask = `You are now handling this conversation (handed off from ${current.name}${r.handoff.reason ? `: ${r.handoff.reason}` : ""}). Continue helping the user with: ${task}`;
      current = next;
    }
  });
}

// ---------------------------------------------------------------------------
// Evaluator–optimizer loop
// ---------------------------------------------------------------------------

export interface EvaluatorOptions extends PatternOptions {
  maxRounds?: number;
  /** Matches an evaluator verdict that accepts the draft (default /\bPASS\b/). */
  passPattern?: RegExp;
}

export interface EvaluatorResult {
  status: "pass" | "max_rounds" | "error";
  output: string;
  rounds: { draft: RunResult; review: RunResult }[];
}

/** Generator drafts, evaluator reviews (PASS or feedback); repeat until PASS. */
export function runEvaluatorLoop(
  runtime: AgentRuntime,
  generator: AgentSpec,
  evaluator: AgentSpec,
  task: string,
  opts: EvaluatorOptions = {},
): Promise<EvaluatorResult & PatternTotals> {
  const pass = opts.passPattern ?? /\bPASS\b/;
  return metered(runtime, opts, async (traceId) => {
    const rounds: EvaluatorResult["rounds"] = [];
    let feedback = "";
    let lastDraft = "";
    for (let i = 0; i < (opts.maxRounds ?? 3); i++) {
      const draftTask = feedback
        ? `${task}\n\nYour previous draft:\n${lastDraft}\n\nReviewer feedback to address:\n${feedback}`
        : task;
      const draft = await runtime.run(generator, draftTask, runOpts(traceId, opts));
      if (draft.status !== "ok") return { status: "error" as const, output: draft.output, rounds };
      lastDraft = draft.output;
      const review = await runtime.run(
        evaluator,
        `Task:\n${task}\n\nDraft:\n${draft.output}\n\nReply PASS if the draft fully satisfies the task; otherwise give specific, actionable feedback.`,
        runOpts(traceId, opts),
      );
      rounds.push({ draft, review });
      if (review.status !== "ok") return { status: "error" as const, output: lastDraft, rounds };
      if (pass.test(review.output)) return { status: "pass" as const, output: lastDraft, rounds };
      feedback = review.output;
    }
    return { status: "max_rounds" as const, output: lastDraft, rounds };
  });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Keep head and tail of an overlong text within ~maxTokens. */
export function clipTokens(text: string, maxTokens: number): string {
  const tokens = estimateTokens(text);
  if (tokens <= maxTokens) return text;
  const keepChars = Math.floor((text.length * maxTokens) / tokens);
  const head = text.slice(0, Math.floor(keepChars * 0.7));
  const tail = text.slice(text.length - Math.floor(keepChars * 0.3));
  return `${head}\n…[${tokens - maxTokens} tokens omitted]…\n${tail}`;
}
