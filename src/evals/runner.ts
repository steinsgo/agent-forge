import { cp, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSpec } from "../agents/agent.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { newId, nowIso } from "../core/ids.js";
import { addUsage, emptyUsage, type Message, type Usage } from "../core/types.js";
import type { Forge } from "../forge.js";
import { TraceMeter } from "../orchestration/meter.js";
import { fileArtifactStore } from "../orchestration/artifacts.js";
import { applyNodeSettings, resolveNodeSettings } from "../orchestration/node-settings.js";
import type { ResolvedOutput } from "../orchestration/workflow.js";
import { buildWorkflow, loadWorkflowFiles, type WorkflowFile } from "../orchestration/workflow-file.js";
import { describeCheck, evaluateCheck, JUDGE_INSTRUCTIONS, judgePrompt, parseJudgeReply, totalTokens, type EvalCheckResult, type EvalObservation } from "./checks.js";
import type { EvalCase, EvalCheck, EvalRunStatus, EvalSuite } from "./suite.js";

/** Name of the agent that grades `judge` checks (shows up in traces and the ledger). */
export const JUDGE_AGENT = "eval-judge";
/** Trace ids of eval case and judge runs start with this (`evaltrace_…`), so they can be told from runs people started. */
export const EVAL_TRACE_PREFIX = "evaltrace";
/** True for the trace of an eval case or judge run. */
export const isEvalTrace = (traceId: string): boolean => traceId.startsWith(`${EVAL_TRACE_PREFIX}_`);
const OUTPUT_CHARS = 4_000;

export interface EvalCaseResult {
  id: string;
  /** 1-based; >1 only with repeat. */
  attempt: number;
  /** The agent, or `workflow:<name>` for a case that ran a workflow. */
  agent: string;
  /** A case that ran a workflow: its name, and how each declared output came out. */
  workflow?: string;
  outputs?: { node: string; label?: string; type: "text" | "image"; status: "final" | "partial" | "missing" }[];
  model?: string;
  status: EvalRunStatus | "skipped";
  pass: boolean;
  checks: EvalCheckResult[];
  /** The agent's answer (first 4,000 characters; the trace has all of it). */
  output: string;
  error?: string;
  /** The agent's spend, sub-agents included (judge excluded). */
  costUsd: number;
  usage: Usage;
  turns: number;
  modelCalls: number;
  durationMs: number;
  /** Tools that ran, with counts (forge tools whose code ran, tools a CLI agent reports using). */
  tools: Record<string, number>;
  /** Calls that did not run: denied (no --yes), unknown tool, input cut off. */
  toolsNotRun?: Record<string, number>;
  traceId?: string;
  judge?: { costUsd: number; usage: Usage; traceIds: string[]; unpriced?: string[]; calls?: number; simulatedCalls?: number; simulatedCostUsd?: number };
  /** Models the agent called that have no price: their cost is not in `costUsd`. */
  unpriced?: string[];
  /** The part of `costUsd` an offline provider (echo, scripted) made up: simulated, not spent; and its calls. */
  simulatedCostUsd?: number;
  simulatedCalls?: number;
}

/**
 * Failures every later case would repeat: no provider, the agent CLI missing or
 * not logged in, the CLI's usage limit reached. The run stops starting cases
 * (they are skipped with this reason) instead of failing each one the same way.
 */
const SETUP_FAILURE = /No model provider configured|is not installed or not on PATH|— log in by running|hit your [\w -]*limit|usage limit/i;

export interface EvalTotals {
  /** Case runs (cases × repeat). */
  attempts: number;
  passed: number;
  failed: number;
  /** Not run (cost cap reached or aborted). */
  skipped: number;
  /** passed / (attempts − skipped). */
  passRate: number;
  /** Agent spend (judge excluded). */
  costUsd: number;
  judgeCostUsd: number;
  /** The part of agent and judge spend an offline provider made up (simulated, not spent), and its calls of all calls. */
  simulatedCostUsd?: number;
  simulatedCalls?: number;
  calls?: number;
  usage: Usage;
  tokens: number;
  durationMs: number;
}

export interface EvalRunRecord {
  version: 1;
  id: string;
  suite: string;
  label?: string;
  startedAt: string;
  finishedAt: string;
  /** What the run was configured with (agent, model, provider, context preset, …). */
  settings: Record<string, string | number>;
  cases: EvalCaseResult[];
  totals: EvalTotals;
  /** Why some cases were skipped, when they were. */
  stopped?: string;
  /** Models called without a price anywhere in the run: its costs are lower bounds. */
  unpriced?: string[];
}

export interface EvalRunOptions {
  /** Id for the run record (default: a new `eval_…` id), e.g. to link to it before it finishes. */
  id?: string;
  /** Only these case ids (default: all). */
  cases?: string[];
  /** Agent for cases that name none, instead of the suite's. */
  agent?: string;
  /** Model for the top-level agent of every case, instead of the suite's or the agent's own. */
  model?: string;
  judgeModel?: string;
  repeat?: number;
  concurrency?: number;
  /** Stop starting cases once agent + judge spend reaches this many USD (cases already running finish). */
  maxCostUsd?: number;
  /** Spend already counted against maxCostUsd, e.g. by earlier variants of the same command. */
  spentUsd?: number;
  timeoutSeconds?: number;
  label?: string;
  /** Extra settings recorded with the run, e.g. provider and context preset. */
  settings?: Record<string, string | number>;
  signal?: AbortSignal;
  /** Called as each case run finishes (completion order). */
  onCaseEnd?: (result: EvalCaseResult) => void;
}

interface Job {
  c: EvalCase;
  index: number;
  attempt: number;
}

/** The workflow a case runs: the one it names, or the suite's when the case names no agent. */
export function caseWorkflow(suite: Pick<EvalSuite, "workflow">, c: Pick<EvalCase, "workflow" | "agent">): string | undefined {
  return c.workflow ?? (c.agent ? undefined : suite.workflow);
}

/**
 * What a run records about what ran its cases: the default agent (when a case ran on an agent), the model it
 * actually ran on (an override, the agent definition's, or the workspace default) and, for workflow cases,
 * the workflows and each agent step's model — a baseline must not be a run on other models.
 */
function identitySettings(p: {
  agentCases: boolean;
  defaultAgent: string;
  model?: string;
  defaultAgentModel?: string;
  workflowDefs: ReadonlyMap<string, WorkflowFile>;
  forge: Forge;
}): { agent?: string; model?: string; workflows?: string; stepModels?: string } {
  const usedModel = p.model ?? (p.agentCases ? (p.defaultAgentModel ?? p.forge.runtime.defaultModel) : undefined);
  const out: { agent?: string; model?: string; workflows?: string; stepModels?: string } = {};
  if (p.agentCases) out.agent = p.defaultAgent;
  if (usedModel) out.model = usedModel;
  if (p.workflowDefs.size) {
    out.workflows = [...p.workflowDefs.keys()].join(", ");
    out.stepModels = [...p.workflowDefs.entries()]
      .map(([name, def]) => {
        const model = p.model;
        const overrides = model ? Object.fromEntries(def.nodes.filter((n) => n.agent).map((n) => [n.id, { model }])) : {};
        const resolved = resolveNodeSettings(def.nodes, (a) => p.forge.agentSettings(a), overrides);
        return `${name}: ${Object.entries(resolved).map(([id, s]) => `${id}=${s.model}${s.effort ? `/${s.effort}` : ""}`).join(", ")}`;
      })
      .join("; ");
  }
  return out;
}

/**
 * The settings {@link runEvalSuite} will record about what runs the cases (agent, model, workflows, step
 * models), worked out without running anything: a gated `forge eval run` checks that an earlier run has
 * the same before it spends. Throws as the run would for an unknown agent or workflow (unknown case ids
 * are left to the run, which refuses them).
 */
export async function plannedEvalSettings(forge: Forge, suite: EvalSuite, opts: Pick<EvalRunOptions, "cases" | "agent" | "model"> = {}): Promise<Record<string, string>> {
  const wanted = opts.cases && opts.cases.length > 0 ? opts.cases : undefined;
  const cases = wanted ? suite.cases.filter((c) => wanted.includes(c.id)) : suite.cases;
  const model = opts.model ?? suite.model;
  const defaultAgent = opts.agent ?? suite.agent ?? "assistant";
  const agentCases = cases.filter((c) => !caseWorkflow(suite, c));
  const usesDefault = agentCases.some((c) => (c.agent ?? defaultAgent) === defaultAgent);
  const defaultAgentModel = usesDefault ? forge.agent(defaultAgent).model : undefined;
  const workflowDefs = await loadCaseWorkflows(forge, suite, cases);
  const id = identitySettings({ agentCases: agentCases.length > 0, defaultAgent, ...(model ? { model } : {}), ...(defaultAgentModel ? { defaultAgentModel } : {}), workflowDefs, forge });
  return Object.fromEntries(Object.entries(id).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/** The workflows these cases run, loaded and checked (every agent step's agent exists). */
async function loadCaseWorkflows(forge: Forge, suite: EvalSuite, cases: readonly EvalCase[]): Promise<Map<string, WorkflowFile>> {
  const workflowDefs = new Map<string, WorkflowFile>();
  const wantedWorkflows = [...new Set(cases.map((c) => caseWorkflow(suite, c)).filter((w): w is string => w !== undefined))];
  if (wantedWorkflows.length) {
    const { workflows } = await loadWorkflowFiles(join(forge.paths.forgeDir, "workflows"));
    for (const name of wantedWorkflows) {
      const def = workflows.find((w) => w.name === name);
      if (!def) throw new ValidationError(`suite "${suite.name}": no workflow "${name}" in .forge/workflows (or it did not load: forge workflow list)`);
      for (const n of def.nodes) if (n.agent) forge.agent(n.agent);
      workflowDefs.set(name, def);
    }
  }
  return workflowDefs;
}

/**
 * Run an eval suite against a workspace: every case's task goes to its agent,
 * then the checks look at what came back. Runs are recorded like any other
 * (traces, ledger, budgets apply); nothing is saved here — see saveEvalRun.
 *
 * Agents with memory write to `forge.memory`: open the Forge on a scratch copy
 * (`snapshotMemory`) to keep evals out of the workspace's memory, as
 * `forge eval run` does.
 */
export async function runEvalSuite(forge: Forge, suite: EvalSuite, opts: EvalRunOptions = {}): Promise<EvalRunRecord> {
  const wanted = opts.cases && opts.cases.length > 0 ? opts.cases : undefined;
  if (wanted) {
    const unknown = wanted.filter((id) => !suite.cases.some((c) => c.id === id));
    if (unknown.length > 0) throw new ValidationError(`suite "${suite.name}" has no case ${unknown.join(", ")} (cases: ${suite.cases.map((c) => c.id).join(", ")})`);
  }
  const cases = wanted ? suite.cases.filter((c) => wanted.includes(c.id)) : suite.cases;
  const repeat = opts.repeat ?? suite.repeat ?? 1;
  const concurrency = opts.concurrency ?? suite.concurrency ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new ValidationError("repeat must be a positive integer");
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new ValidationError("concurrency must be a positive integer");
  const model = opts.model ?? suite.model;
  const judgeModel = opts.judgeModel ?? suite.judgeModel;
  const defaultAgent = opts.agent ?? suite.agent ?? "assistant";
  const timeoutSeconds = opts.timeoutSeconds ?? suite.timeoutSeconds;

  const workflowOf = (c: EvalCase): string | undefined => caseWorkflow(suite, c);
  // Resolve every agent and workflow before spending anything: a typo fails the whole run up front.
  const specs = new Map<string, AgentSpec>();
  for (const c of cases) {
    if (workflowOf(c)) continue;
    const name = c.agent ?? defaultAgent;
    if (specs.has(name)) continue;
    const spec = forge.agent(name);
    specs.set(name, model ? { ...spec, model } : spec);
  }
  const workflowDefs = await loadCaseWorkflows(forge, suite, cases);
  const judge: AgentSpec = {
    name: JUDGE_AGENT,
    instructions: JUDGE_INSTRUCTIONS,
    tools: [],
    plugins: [],
    access: "read-only",
    // Through a CLI (Claude Code) the judge gets none of the CLI's tools either.
    nativeTools: false,
    maxTurns: 1,
    effort: "low",
    ...(judgeModel ? { model: judgeModel } : {}),
  };

  // Tools per trace: calls that ran (forge tools whose code ran, tools CLI
  // agents report using) and every attempt (also denied, unknown, cut off).
  const ran = new Map<string, Record<string, number>>();
  const attempted = new Map<string, Record<string, number>>();
  const count = (into: Map<string, Record<string, number>>, traceId: string | undefined, name: string) => {
    const t = traceId ? into.get(traceId) : undefined;
    if (t) t[name] = (t[name] ?? 0) + 1;
  };
  const offCall = forge.bus.on("tool.call", (e) => count(attempted, e.traceId, e.tool));
  const offResult = forge.bus.on("tool.result", (e) => {
    if (e.executed) count(ran, e.traceId, e.tool);
  });
  const offActivity = forge.bus.on("log", (e) => {
    // A CLI reports its own tool calls as it makes them; bridged ones are traced as forge calls already.
    if (!e.activity || e.activity.bridged) return;
    count(ran, e.traceId, e.activity.tool);
    count(attempted, e.traceId, e.activity.tool);
  });

  const startedAt = nowIso();
  const started = Date.now();
  let spent = opts.spentUsd ?? 0;
  let stopped: string | undefined;
  const jobs: Job[] = cases.flatMap((c, index) => Array.from({ length: repeat }, (_, i) => ({ c, index, attempt: i + 1 })));
  const results: { job: Job; result: EvalCaseResult }[] = [];

  const runJob = async (job: Job): Promise<EvalCaseResult> => {
    const { c, attempt } = job;
    const wfName = workflowOf(c);
    const agentName = c.agent ?? defaultAgent;
    const spec = wfName ? undefined : (specs.get(agentName) as AgentSpec);
    const base = wfName
      ? { id: c.id, attempt, agent: `workflow:${wfName}`, workflow: wfName, ...(model ? { model } : {}) }
      : { id: c.id, attempt, agent: agentName, ...(spec?.model ? { model: spec.model } : {}) };
    if (opts.signal?.aborted) stopped ??= "aborted";
    if (!stopped && opts.maxCostUsd !== undefined && spent >= opts.maxCostUsd) stopped = `cost cap of $${opts.maxCostUsd} reached`;
    if (stopped) {
      return { ...base, status: "skipped", pass: false, checks: [], output: "", error: `skipped: ${stopped}`, costUsd: 0, usage: emptyUsage(), turns: 0, modelCalls: 0, durationMs: 0, tools: {} };
    }

    const traceId = newId(EVAL_TRACE_PREFIX);
    ran.set(traceId, {});
    attempted.set(traceId, {});
    const meter = new TraceMeter(forge.bus, traceId);
    const t0 = Date.now();
    let status: EvalRunStatus = "error";
    let output = "";
    let error: string | undefined;
    let turns = 0;
    let outputs: ResolvedOutput[] | undefined;
    try {
      const timeout = c.timeoutSeconds ?? timeoutSeconds;
      if (wfName) {
        // The workflow on the case's task, each agent step on its model (or the suite's), in the case's trace.
        const def = workflowDefs.get(wfName) as WorkflowFile;
        const overrides = model ? Object.fromEntries(def.nodes.filter((n) => n.agent).map((n) => [n.id, { model }])) : {};
        const settings = resolveNodeSettings(def.nodes, (a) => forge.agentSettings(a), overrides);
        const wf = buildWorkflow(def, (name, nodeId) => applyNodeSettings(forge.agent(name), settings[nodeId]));
        const timer = timeout ? AbortSignal.timeout(timeout * 1000) : undefined;
        const signals = [...(timer ? [timer] : []), ...(opts.signal ? [opts.signal] : [])];
        const artifacts = fileArtifactStore({ root: forge.paths.root, forgeDir: forge.paths.forgeDir });
        const r = await wf.run(forge.runtime, c.task, { traceId, artifacts, nodeSettings: settings, concurrency: def.concurrency ?? 4, ...(signals.length ? { signal: AbortSignal.any(signals) } : {}) });
        status = r.stopped ? "aborted" : r.status;
        // What the run delivers, as `forge workflow run` prints it: its declared text outputs, partial
        // stand-ins included (r.output holds the final ones only), so checks see a stand-in's TODOs too.
        output = r.outputs ? r.outputs.filter((o) => o.type === "text" && o.status !== "missing").map((o) => o.text ?? "").join("\n\n") : r.output;
        turns = r.modelCalls;
        if (r.outputs) outputs = r.outputs;
        const failed = Object.entries(r.nodes).filter(([, n]) => n.status === "error");
        if (r.stopped) error = timer?.aborted ? `timed out after ${timeout}s` : "aborted";
        else if (failed.length) error = failed.map(([id, n]) => `${id}: ${n.error ?? "failed"}`).join("; ");
      }
      const deadline = timeout ? t0 + timeout * 1000 : undefined;
      const messages = wfName ? [] : (c.turns ?? [c.task]);
      // One trace; each turn continues the conversation of the previous one.
      let history: Message[] = [];
      // The case's time limit covers every turn: report it as the limit, not as the time a turn had left.
      const timedOut = (i: number) => `timed out after ${timeout}s${messages.length > 1 ? ` (turn ${i + 1} of ${messages.length})` : ""}`;
      for (const [i, message] of messages.entries()) {
        const left = deadline !== undefined ? deadline - Date.now() : undefined;
        if (left !== undefined && left <= 0) {
          // No time left: the turn is not sent at all.
          status = "aborted";
          error = timedOut(i);
          break;
        }
        const r = await forge.run(spec as AgentSpec, message, { traceId, history, ...(left !== undefined ? { timeoutMs: left } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
        status = r.status;
        output = r.output;
        turns += r.turns;
        history = r.messages;
        if (r.error) error = messages.length > 1 ? `turn ${i + 1}: ${r.error}` : r.error;
        if (r.status !== "ok") {
          if (deadline !== undefined && Date.now() >= deadline && !opts.signal?.aborted && r.status === "aborted") error = timedOut(i);
          else if (i < messages.length - 1 && !r.error) error = `turn ${i + 1} of ${messages.length} ended ${r.status}`;
          break;
        }
      }
    } catch (err) {
      error = errorMessage(err);
    }
    const durationMs = Date.now() - t0;
    if (status === "error" && error && SETUP_FAILURE.test(error)) stopped ??= `${error} (the remaining cases would fail the same way)`;
    const totals = meter.stop();
    const used = ran.get(traceId) ?? {};
    const tried = attempted.get(traceId) ?? {};
    ran.delete(traceId);
    attempted.delete(traceId);
    const notRun = Object.fromEntries(Object.entries(tried).flatMap(([t, n]) => (n > (used[t] ?? 0) ? [[t, n - (used[t] ?? 0)]] : [])));
    spent += totals.costUsd;

    const observation: EvalObservation = { output, status, costUsd: totals.costUsd, usage: totals.usage, turns, durationMs, tools: used, toolAttempts: tried, ...(totals.unpriced.length ? { unpriced: totals.unpriced } : {}), ...(outputs ? { outputs } : {}) };
    const judgeUnpriced = new Set<string>();
    const checks: EvalCheckResult[] = [];
    if (!c.expect.some((e) => e.kind === "status")) checks.push(evaluateCheck({ kind: "status", value: "ok" }, observation));
    for (const e of c.expect) if (e.kind !== "judge") checks.push(evaluateCheck(e, observation));

    const judged: { costUsd: number; usage: Usage; traceIds: string[]; calls: number; simulatedCalls?: number; simulatedCostUsd?: number } = { costUsd: 0, usage: emptyUsage(), traceIds: [], calls: 0 };
    for (const e of c.expect.filter((x): x is Extract<EvalCheck, { kind: "judge" }> => x.kind === "judge")) {
      if (checks.some((x) => !x.pass)) {
        checks.push({ kind: "judge", pass: false, skipped: true, detail: `${describeCheck(e)}: not judged (an earlier check failed)` });
        continue;
      }
      const judgeTrace = newId(EVAL_TRACE_PREFIX);
      const jm = new TraceMeter(forge.bus, judgeTrace);
      let verdict: { pass: boolean; reason: string } | undefined;
      let failure: string | undefined;
      try {
        // For a conversation the judge sees every user turn; the answer is the last one.
        const asked = c.turns && c.turns.length > 1 ? c.turns.map((t, i) => `Turn ${i + 1}: ${t}`).join("\n") : c.task;
        const r = await forge.run(judge, judgePrompt(e.rubric, asked, output), { traceId: judgeTrace, ...(opts.signal ? { signal: opts.signal } : {}) });
        if (r.status === "ok") verdict = parseJudgeReply(r.output);
        if (r.status !== "ok") failure = `judge run ended ${r.status}${r.error ? `: ${r.error}` : ""}`;
        else if (!verdict) failure = `judge reply not understood: ${JSON.stringify(r.output.slice(0, 120))}`;
      } catch (err) {
        failure = `judge failed: ${errorMessage(err)}`;
      }
      const jt = jm.stop();
      for (const m of jt.unpriced) judgeUnpriced.add(m);
      spent += jt.costUsd;
      judged.costUsd += jt.costUsd;
      judged.calls += jt.calls;
      if (jt.simulated) {
        judged.simulatedCalls = (judged.simulatedCalls ?? 0) + jt.simulated;
        judged.simulatedCostUsd = (judged.simulatedCostUsd ?? 0) + jt.simulatedCostUsd;
      }
      judged.usage = addUsage(judged.usage, jt.usage);
      judged.traceIds.push(judgeTrace);
      checks.push(verdict ? { kind: "judge", pass: verdict.pass, detail: `${describeCheck(e)}: ${verdict.pass ? "PASS" : "FAIL"} — ${verdict.reason}` } : { kind: "judge", pass: false, detail: `${describeCheck(e)}: ${failure}` });
    }

    return {
      ...base,
      status,
      pass: checks.every((x) => x.pass),
      checks,
      output: output.length > OUTPUT_CHARS ? `${output.slice(0, OUTPUT_CHARS)}…` : output,
      ...(error ? { error } : {}),
      costUsd: totals.costUsd,
      usage: totals.usage,
      turns,
      modelCalls: totals.calls,
      durationMs,
      tools: used,
      ...(Object.keys(notRun).length ? { toolsNotRun: notRun } : {}),
      ...(outputs ? { outputs: outputs.map((o) => ({ node: o.node, ...(o.label ? { label: o.label } : {}), type: o.type, status: o.status })) } : {}),
      traceId,
      ...(judged.traceIds.length > 0 ? { judge: { ...judged, ...(judgeUnpriced.size ? { unpriced: [...judgeUnpriced].sort() } : {}) } } : {}),
      ...(totals.unpriced.length ? { unpriced: totals.unpriced } : {}),
      ...(totals.simulated ? { simulatedCostUsd: totals.simulatedCostUsd, simulatedCalls: totals.simulated } : {}),
    };
  };

  try {
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const job = jobs[next++] as Job;
        const result = await runJob(job);
        results.push({ job, result });
        opts.onCaseEnd?.(result);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  } finally {
    offCall();
    offResult();
    offActivity();
  }

  results.sort((a, b) => a.job.index - b.job.index || a.job.attempt - b.job.attempt);
  const caseResults = results.map((r) => r.result);
  // The model the default agent actually ran on (its definition's, or the workspace default) when not overridden:
  // a baseline must not be a run on another model. A suite whose cases all run workflows has no default agent
  // run: its steps' models are recorded instead (stepModels), and compared like the model.
  const defaultAgentModel = specs.get(defaultAgent)?.model;
  const id = identitySettings({ agentCases: cases.some((c) => !workflowOf(c)), defaultAgent, ...(model ? { model } : {}), ...(defaultAgentModel ? { defaultAgentModel } : {}), workflowDefs, forge });
  const settings: Record<string, string | number> = {
    ...(id.agent ? { agent: id.agent } : {}),
    repeat,
    concurrency,
    ...(id.model ? { model: id.model } : {}),
    ...(id.workflows ? { workflows: id.workflows, stepModels: id.stepModels ?? "" } : {}),
    ...(judgeModel ? { judgeModel } : {}),
    ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    ...opts.settings,
  };
  const record: EvalRunRecord = {
    version: 1,
    id: opts.id ?? newId("eval"),
    suite: suite.name,
    ...(opts.label ? { label: opts.label } : {}),
    startedAt,
    finishedAt: nowIso(),
    settings,
    cases: caseResults,
    totals: evalTotals(caseResults, Date.now() - started),
    ...(stopped ? { stopped } : {}),
  };
  const unpriced = [...new Set(caseResults.flatMap((r) => [...(r.unpriced ?? []), ...(r.judge?.unpriced ?? [])]))].sort();
  if (unpriced.length) record.unpriced = unpriced;
  return record;
}

export function evalTotals(cases: readonly EvalCaseResult[], durationMs: number): EvalTotals {
  const ran = cases.filter((c) => c.status !== "skipped");
  const passed = ran.filter((c) => c.pass).length;
  const usage = ran.reduce((u, c) => addUsage(u, c.usage), emptyUsage());
  const simulated = ran.reduce((n, c) => n + (c.simulatedCostUsd ?? 0) + (c.judge?.simulatedCostUsd ?? 0), 0);
  const simulatedCalls = ran.reduce((n, c) => n + (c.simulatedCalls ?? 0) + (c.judge?.simulatedCalls ?? 0), 0);
  const calls = ran.reduce((n, c) => n + c.modelCalls + (c.judge?.calls ?? 0), 0);
  return {
    attempts: cases.length,
    passed,
    failed: ran.length - passed,
    skipped: cases.length - ran.length,
    passRate: ran.length > 0 ? passed / ran.length : 0,
    costUsd: ran.reduce((n, c) => n + c.costUsd, 0),
    judgeCostUsd: ran.reduce((n, c) => n + (c.judge?.costUsd ?? 0), 0),
    ...(simulatedCalls > 0 ? { simulatedCostUsd: simulated, simulatedCalls, calls } : {}),
    usage,
    tokens: totalTokens(usage),
    durationMs,
  };
}

/**
 * Copy the workspace's memory into a scratch directory, so an eval sees what
 * the agents normally recall but its writes go nowhere. `cleanup()` removes it.
 */
export async function snapshotMemory(memoryDir: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "forge-eval-memory-"));
  // Dereferenced: a write must never reach the original through a symlink.
  if (existsSync(memoryDir)) await cp(memoryDir, dir, { recursive: true, dereference: true });
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
