/**
 * JSON contract between the dashboard server (`src/dashboard/server.ts`) and
 * the zero-build UI (`src/dashboard/static/`). All endpoints are GET and
 * return these shapes; numbers are plain JSON numbers (USD as floats).
 * Token figures from the ledger come from the provider's `usage` (exact for
 * Anthropic; estimated when the ScriptedProvider/offline mode produced them).
 */
import type { ForgeEvent } from "../core/events.js";
import type { Effort, Usage } from "../core/types.js";
import type { ResolvedNodeSettings } from "../orchestration/node-settings.js";
import type { ModelRoute } from "../providers/provider.js";
import type { EvalComparison, EvalRunRecord, EvalRunSummary } from "../evals/index.js";

export interface UsageRow {
  /** Group key: agent name, model id, `YYYY-MM-DD`, trace id… */
  key: string;
  calls: number;
  usage: Usage;
  costUsd: number;
  /** cacheRead / (input + cacheRead + cacheWrite), 0..1 */
  cacheHitRate: number;
  /** USD saved by cache reads vs. paying full input price. */
  cacheSavingsUsd: number;
  avgLatencyMs: number;
}

export interface RunRow {
  runId: string;
  traceId: string;
  parentRunId?: string;
  agent: string;
  task: string;
  model: string;
  status: "ok" | "error" | "budget_exceeded" | "max_turns" | "aborted";
  output?: string;
  error?: string;
  usage: Usage;
  costUsd: number;
  /** The part of costUsd an offline provider (echo, scripted) made up: simulated, not spent; and how many of the run's calls. */
  simulatedCostUsd?: number;
  simulatedCalls?: number;
  turns: number;
  durationMs: number;
  startedAt: string;
  endedAt: string;
  /**
   * GET /api/runs: set on every run of a workflow trace that declares final outputs (read from its
   * `workflow.start`), so the Runs list groups the run's steps and links to its Final outputs card
   * (`#/trace/<id>?section=outputs`). Absent for agent runs and traces recorded before outputs existed.
   */
  finalOutputs?: RunFinalOutputs;
}

export interface RunFinalOutputs {
  workflow: string;
  /** The task the workflow ran with (cut at 500 characters). */
  task: string;
  /** How many outputs the workflow declares. */
  count: number;
  /** How the workflow run ended (a render or attach step can fail while every agent run is ok); absent while it goes on. */
  status?: "ok" | "error" | "stopped";
  /**
   * GET /api/overview: the whole trace's totals — every step and the runs they delegated to — which the
   * newest-runs list it sends cannot add up (it is cut at 40 runs and holds no delegated runs).
   */
  totals?: TraceTotals;
}

export interface TraceTotals {
  /** The workflow's agent steps (runs without a parent run). */
  steps: number;
  costUsd: number;
  simulatedCostUsd?: number;
  simulatedCalls?: number;
  turns: number;
  usage: Usage;
  startedAt: string;
  endedAt?: string;
}

export interface BudgetRow {
  limitId: string;
  scope: "run" | "trace" | "agent" | "global";
  key: string;
  metric: "usd" | "tokens";
  used: number;
  limit: number;
  /** used / limit (may exceed 1). */
  pct: number;
  state: "ok" | "warn" | "exceeded";
}

/** GET /api/overview */
/** A configuration file of the workspace that did not load (fully), as `forge doctor` would report it. */
export interface WorkspaceProblem {
  area: "agents" | "workflows" | "evals" | "skills" | "pricing" | "budgets" | "mcp";
  /** Relative to the workspace root when inside it. */
  file: string;
  message: string;
}

export interface OverviewResponse {
  generatedAt: string;
  workspace: string;
  /** Configuration that did not load: shown first, so a typo is not discovered by its effects. */
  problems: WorkspaceProblem[];
  totals: UsageRow & { runs: number; traces: number };
  byDay: UsageRow[];
  byModel: UsageRow[];
  byAgent: UsageRow[];
  /** Spend by where it ran: "Anthropic API", "Claude Code", "Codex CLI", "Gemini CLI", "other", or "offline (simulated)" (echo, scripted: not spent). */
  byBackend: UsageRow[];
  /** The latest root runs of agents (eval-judge runs are left out; the Runs page lists them). */
  /** The newest root runs (up to 40, so the page can show ten entries with a workflow run's steps as one). */
  recentRuns: RunRow[];
  budgets: BudgetRow[];
}

/** GET /api/runs?limit=200 — newest first, sub-agent runs included (parentRunId set). */
export type RunsResponse = RunRow[];

/**
 * POST /api/traces/:traceId/stop — stop a run this dashboard started (a workflow: no further steps start,
 * the one in flight ends, finished steps stay saved for "Retry unfinished steps"). 202 `stopping`; 200
 * `stopping` again while it winds down, or `not running` (finished, or not started here): asking twice
 * is harmless. Needs the control token, like the other POST endpoints.
 */
/** POST /api/render (the Covers & cards page): `{ template, fields, text?, size? }` drawn as SVG. */
export type { RenderPreview as RenderPreviewResponse } from "./render-preview.js";

export interface StopRunResponse {
  traceId: string;
  status: "stopping" | "not running";
}

/** GET /api/traces/:traceId — every event of a trace in emission order. */
export interface TraceResponse {
  traceId: string;
  events: ForgeEvent[];
  runs: RunRow[];
  /** A run this dashboard started is going: POST /api/traces/:traceId/stop stops it (runs on). */
  stoppable?: true;
  /** It was asked to stop and is winding down. */
  stopping?: true;
  /** The dashboard can start runs (--allow-runs): the page offers Retry and Run again instead of the CLI command. */
  runsEnabled?: boolean;
}

/**
 * GET /api/artifacts/:traceId/:file — an image a workflow step made (`.svg` / `.png`), from
 * `.forge/artifacts/` (regular files only, content checked); `?download` sends it as an attachment.
 * SVGs come with a `sandbox` content security policy: one opened on its own runs no script.
 * Not JSON: the image itself (400 for a bad path, 403 for a symlink, 404 when it is gone).
 */

/** GET /api/skills */
export interface SkillsResponse {
  skills: {
    name: string;
    description: string;
    source: string;
    enabled: boolean;
    /** Estimated tokens: L1 index line, L2 SKILL.md body, L3 all resources. */
    l1: number;
    l2: number;
    l3: number;
    resources: string[];
    issues: { level: "error" | "warning"; code: string; message: string }[];
  }[];
  totals: { progressiveBaseline: number; eagerBaseline: number; savingsPct: number };
  errors: { path: string; message: string }[];
  /** Loads per skill in the traces of the last `days` days (skills never loaded are absent). */
  usage: { days: number; traces: number; skills: Record<string, { loads: number; resourceReads: number; lastUsed: string }> };
}

/** GET /api/memory?q=&scope=&limit= */
export interface MemoryResponse {
  query: string;
  records: {
    id: string;
    scope: string;
    kind: string;
    text: string;
    tags: string[];
    importance: number;
    createdAt: string;
    updatedAt: string;
    accessCount: number;
    score?: number;
  }[];
  scopes: string[];
}

/** GET /api/budgets */
export interface BudgetsResponse {
  limits: { id?: string; scope: string; agent?: string; maxUsd?: number; maxTokens?: number; window?: string; warnAt?: number }[];
  status: BudgetRow[];
  /** budgets.json could not be loaded: runs are refused until it is fixed. */
  error?: string;
}

/**
 * GET /api/events — Server-Sent Events. Each message is `data: <json>` where
 * json is either a ForgeEvent (when the server shares a process with a
 * runtime) or `{ "type": "refresh" }` when files on disk changed.
 */
export type LiveMessage = ForgeEvent | { type: "refresh"; reason: string };

// ---------------------------------------------------------------------------
// Control plane (only when the server was started with runs enabled).
// Mutating requests must send the header `x-forge-token: <token>`, where the
// token is read from `<meta name="forge-token" content="…">` in index.html.
// Responses: 403 when runs are disabled or the token is wrong, 429 when too
// many runs are already in flight, 400 for invalid input.
// ---------------------------------------------------------------------------

/** GET /api/agents */
export interface AgentsResponse {
  agents: {
    name: string;
    description?: string;
    model?: string;
    tools: string[];
    skills: boolean | string[];
    memory: boolean;
    mcp: boolean | string[];
    delegates: string[];
  }[];
  errors: { file: string; message: string }[];
  /** Whether POST endpoints are enabled on this server. */
  runsEnabled: boolean;
  /** Model provider the server would use for new runs ("anthropic", "echo", …). */
  provider: string;
  /** The workspace's MCP config, if any: dashboard runs never prompt, so untrusted servers do not start. */
  mcp?: { file: string; servers: string[]; trusted: boolean; error?: string };
}

/** A workflow run that stopped part-way (its checkpoint), newest first, at most 5 per workflow. */
export interface UnfinishedWorkflowRun {
  task: string;
  savedAt: string;
  /** Every node of the workflow: "pending" = not reached; `errorCode` "backend_transient" = worth running again. */
  nodes: { id: string; status: "ok" | "error" | "skipped" | "pending"; error?: string; errorCode?: string }[];
}

/** GET /api/workflows */
export interface WorkflowsResponse {
  workflows: {
    name: string;
    description?: string;
    /**
     * `agent` for agent nodes, `render` (the template) for nodes that render an image, `attach` (the files)
     * for nodes that hand over existing workspace images. With runs on,
     * an agent node's `settings`: the model and effort its agent runs with, and how that model is served.
     */
    nodes: { id: string; agent?: string; render?: string; attach?: string[]; deps: string[]; settings?: { model: string; effort?: Effort; route?: ModelRoute } }[];
    /** The results the workflow is for, in the order declared. */
    outputs?: { node: string; type: "text" | "image"; label?: string }[];
    unfinished?: UnfinishedWorkflowRun[];
  }[];
  errors: { file: string; message: string }[];
  runsEnabled: boolean;
  /** With runs on: model ids to offer in a run form (forge's model table, routed the ways forge runs them). */
  models?: string[];
}

/** GET /api/models/describe?model=… (runs on) — how that model id would be served, and what each effort level is sent as. */
export interface DescribeModelResponse {
  model: string;
  /** Absent when the provider does not say. */
  route?: ModelRoute;
}

/** POST /api/runs — start an agent run in the background. */
export interface StartRunRequest {
  task: string;
  /** Agent definition name (default "assistant"). */
  agent?: string;
  context?: "off" | "light" | "balanced" | "aggressive";
}

/**
 * POST /api/workflows/:name/runs — start a workflow run in the background. Progress is checkpointed per
 * (workflow, task); `resume: true` runs only the steps that did not finish last time (400 without saved
 * progress), otherwise the run starts over. 409 while the same workflow is running the same task.
 */
export interface StartWorkflowRequest {
  task: string;
  resume?: boolean;
  /**
   * Model and effort per agent node, for this run only (the workflow and agent files stay as they are);
   * nodes left out keep their agent's. 400 when a node is unknown, renders an image, or the backend cannot
   * take the setting (a model it does not run, an effort it would not send). A resume goes on with the
   * settings the run started with, with these on top.
   */
  settings?: Record<string, { model?: string; effort?: Effort }>;
}

/** 202 response of both POST endpoints; follow progress at /api/traces/:traceId and via SSE. */
export interface StartRunResponse {
  traceId: string;
  status: "started";
  /** A workflow run that picked up saved progress. */
  resumed?: boolean;
  /** A re-run (`"rerun": { "trace", "steps", "edits"? }`): the steps that run again (those asked for and the ones after them, and after an edited one). */
  rerun?: string[];
  /** A re-run with edits: the agent steps whose text was written by hand. */
  edited?: string[];
  /** A workflow run: the model and effort each agent node runs with. */
  settings?: Record<string, ResolvedNodeSettings>;
}

/** GET /api/evals[?suite=name] — suites in .forge/evals and saved runs (newest first, at most 200; `?suite` narrows to one suite). */
export interface EvalsResponse {
  suites: { name: string; description?: string; cases: number; agent?: string; lastRun: EvalRunSummary | null; runCount: number }[];
  runs: EvalRunSummary[];
  /** Runs matching the request, including those beyond the 200 listed. */
  totalRuns: number;
  /** Suite files that failed to parse (paths relative to the workspace). */
  errors: { file: string; message: string }[];
  /** Eval runs started from this dashboard that are still going (served by the HTTP server only). */
  running?: { suite: string; id: string; startedAt: string; total: number; done: number; failed: number }[];
  /** Dashboard runs that failed before they could be saved (one per suite, until it runs again). */
  failed?: { suite: string; id: string; error: string; at: string }[];
  /** Whether POST /api/evals/:suite/runs is enabled (`forge dashboard --allow-runs`). */
  runsEnabled?: boolean;
}

/** POST /api/evals/:suite/runs — run a suite in the background (needs --allow-runs and the x-forge-token header). */
export interface StartEvalRunRequest {
  /** Stop starting cases once agent + judge spend reaches this (USD). */
  maxCostUsd?: number;
}

/** 202 response: the run is saved under this id when it finishes (GET /api/evals/:suite/:evalRunId). */
export interface StartEvalRunResponse {
  status: "started";
  suite: string;
  evalRunId: string;
  /** Case runs planned (cases × repeat). */
  cases: number;
}

/** GET /api/evals/:suite/:runId — one saved run, compared with the suite's run before it. */
export interface EvalRunResponse {
  run: EvalRunRecord;
  comparison?: EvalComparison;
  /** How the compared run was configured differently, e.g. `context balanced → aggressive` (absent when the same). */
  settingsDiff?: string[];
}

/** GET /api/integrations: how this workspace connects to other tools. */
export interface IntegrationsResponse {
  root: string;
  /** The MCP config forge reads, with `${VAR}` references unexpanded (never secret values). */
  mcp?: {
    file: string;
    trusted: boolean;
    error?: string;
    servers: { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string }[];
  };
  /** Plugins from .forge/plugins.json, with whether their files are still as installed. */
  plugins: {
    name: string;
    version?: string;
    description?: string;
    source: string;
    marketplace?: string;
    commit?: string;
    installedAt: string;
    skills: number;
    agents: number;
    mcpServers: string[];
    changed: number;
    missing: number;
  }[];
  pluginsError?: string;
  /** Agents that read the project's AGENTS.md / CLAUDE.md, and what they find. */
  projectInstructions: { agent: string; file?: string; problem?: string }[];
}

