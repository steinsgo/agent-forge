import { existsSync, statSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BudgetGuard, LedgerSnapshot, loadBudgetPolicy, summarizeLedger, unpricedCalls, type BudgetPolicy, type LedgerEntry, type LedgerRow } from "../budget/index.js";
import { loadPricingFile } from "../pricing/file.js";
import { randomBytes } from "node:crypto";
import { loadAgentDefinitions } from "../agents/definitions.js";
import { parseBackendModel } from "../backends/provider.js";
import type { BackendId } from "../backends/types.js";
import { getPricing, hasPrice } from "../pricing/models.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { addUsage } from "../core/types.js";
import { newId, nowIso } from "../core/ids.js";
import { Forge, type ContextPreset, type ForgeOptions } from "../forge.js";
import { fileArtifactStore, parseArtifactPath, readArtifact } from "../orchestration/artifacts.js";
import { checkpointPath, fileCheckpoint, listCheckpoints } from "../orchestration/checkpoint.js";
import { applyNodeSettings, checkNodeSettings, modelSuggestions, parseNodeSettings, resolveNodeSettings } from "../orchestration/node-settings.js";
import { buildWorkflow, loadWorkflowFiles, workflowFileProblems } from "../orchestration/workflow-file.js";
import { checkEditsRestorable, checkSettingsRun, givenAgain, givenStillFits, parseGiven, parseStepNotes, planEdits, progressWorthKeeping, recordedWorkflowRun, rerunCheckpoint, stepsRunning, type RecordedWorkflowRun } from "../orchestration/rerun.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { compareEvalRuns, JUDGE_AGENT, listEvalRuns, loadEvalSuites, pickBaseline, ranCaseIds, readEvalRun, runEvalSuite, saveEvalRun, settingsDiff, snapshotMemory } from "../evals/index.js";
import type { EventBus, ForgeEvent } from "../core/events.js";
import { listTraces, listRuns, listWorkflowRuns, readTrace, traceFile } from "../tracing/recorder.js";
import { skillUsage } from "../tracing/skill-usage.js";
import { FileMemoryStore, type MemoryStore } from "../memory/index.js";
import { fileMcpTrustStore, isHttpServer, mcpConfigDigest, parseMcpConfigText } from "../mcp/index.js";
import { readProjectInstructions } from "../agents/project-instructions.js";
import { hashPath, readPluginLock } from "../plugins/install.js";
import { openWorkspaceSkills, SkillRegistry, skillLoadErrorText, skillTokenReport, validateSkill } from "../skills/index.js";
import { describeFileError, relativeToWorkspace, shortWorkspacePath, workspacePaths, type WorkspacePaths } from "../storage/workspace.js";
import { readFirstLine, readTail } from "../storage/jsonl.js";
import { renderPreview } from "./render-preview.js";
import type {
  BudgetRow,
  BudgetsResponse,
  EvalRunResponse,
  EvalsResponse,
  IntegrationsResponse,
  MemoryResponse,
  OverviewResponse,
  RunFinalOutputs,
  RunRow,
  SkillsResponse,
  TraceResponse,
  TraceTotals,
  UsageRow,
  WorkspaceProblem,
} from "./api-types.js";

export interface DashboardOptions {
  root?: string;
  port?: number;
  host?: string;
  /** Forward live events when the dashboard shares a process with a runtime. */
  bus?: EventBus;
  skills?: SkillRegistry;
  memory?: MemoryStore;
  /** File-change polling interval for SSE refreshes (ms, default 1000). */
  pollMs?: number;
  /**
   * Enable the control plane (POST /api/runs, /api/workflows/:name/runs, /api/evals/:suite/runs). Off by
   * default: the dashboard is read-only unless this is set.
   */
  runs?: { provider?: ForgeOptions["provider"]; cliAccess?: ForgeOptions["cliAccess"]; maxConcurrent?: number };
}

export interface DashboardHandle {
  url: string;
  server: Server;
  /** CSRF token required (as `x-forge-token`) by the control-plane endpoints. */
  token: string;
  close(): Promise<void>;
}

const STATIC_FILES: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
};

export function staticDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "static");
}

function toUsageRow(r: LedgerRow): UsageRow {
  return {
    key: r.key,
    calls: r.calls,
    usage: r.usage,
    costUsd: r.costUsd,
    cacheHitRate: r.cacheHitRate,
    cacheSavingsUsd: r.cacheSavingsUsd,
    avgLatencyMs: r.avgLatencyMs,
  };
}

const CLI_LABELS: Record<BackendId, string> = { "claude-code": "Claude Code", codex: "Codex CLI", gemini: "Gemini CLI" };
const API_LABELS: Record<string, string> = { anthropic: "Anthropic API", openai: "OpenAI API", google: "Google API" };

/** The "where it ran" of calls an offline provider (echo, scripted) made up: simulated cost, nothing spent. */
export const SIMULATED_BACKEND = "offline (simulated)";

/** Where a ledger model id ran: a vendor agent CLI (`codex:…`) or a model API. */
export function backendLabel(model: string): string {
  const cli = parseBackendModel(model);
  if (cli) return CLI_LABELS[cli.backend];
  const vendor = getPricing(model)?.vendor ?? (getPricing(model) ? "anthropic" : undefined);
  return vendor ? (API_LABELS[vendor] ?? `${vendor} API`) : "other";
}

interface RunningEval {
  suite: string;
  id: string;
  startedAt: string;
  /** Case runs planned (cases × repeat). */
  total: number;
  done: number;
  failed: number;
}

/** Saved eval runs listed per request (newest first); `totalRuns` says how many there are. */
const EVAL_RUNS_SHOWN = 200;

/** Build the JSON API handlers for a workspace (exported for tests). */
export function createDashboardApi(paths: WorkspacePaths, opts: DashboardOptions = {}) {
  /**
   * The final outputs a workflow trace declares, from its first event (a workflow run starts with
   * `workflow.start`, and that line never changes): read once per trace. Null for other traces.
   */
  const traceOutputs = new Map<string, RunFinalOutputs | null>();
  const finalOutputsOf = async (traceId: string): Promise<RunFinalOutputs | null> => {
    const known = traceOutputs.get(traceId);
    if (known !== undefined) return known;
    let line: string | null | undefined;
    try {
      line = await readFirstLine(traceFile(paths, traceId));
    } catch {
      return null; // no such trace (pruned) or a bad id: nothing to link to
    }
    if (line === undefined) return null; // the first event is still being written: look again next time
    let found: RunFinalOutputs | null = null;
    try {
      const e = JSON.parse(line ?? "") as { type?: unknown; workflow?: unknown; task?: unknown; outputs?: unknown };
      if (e.type === "workflow.start" && typeof e.workflow === "string" && Array.isArray(e.outputs) && e.outputs.length) {
        const task = typeof e.task === "string" ? e.task : "";
        found = { workflow: e.workflow, task: task.length > 500 ? `${task.slice(0, 500)}…` : task, count: e.outputs.length };
      }
    } catch {
      // not an event we can read (or a first line over the size cap): not a workflow run to group
    }
    if (traceOutputs.size >= 2000) traceOutputs.delete(traceOutputs.keys().next().value as string);
    traceOutputs.set(traceId, found);
    return found;
  };
  /**
   * How a workflow run ended (`workflow.end` near the end of its trace): ok, error, stopped; undefined while
   * it goes on. Kept once known — an ended trace gets no new end.
   */
  const traceEnds = new Map<string, "ok" | "error" | "stopped">();
  const workflowEndOf = async (traceId: string): Promise<"ok" | "error" | "stopped" | undefined> => {
    const known = traceEnds.get(traceId);
    if (known) return known;
    const tail = await readTail(traceFile(paths, traceId)).catch(() => "");
    const line = tail.split("\n").reverse().find((l) => l.includes('"workflow.end"'));
    let status: "ok" | "error" | "stopped" | undefined;
    try {
      const e = line ? (JSON.parse(line) as { type?: unknown; status?: unknown }) : undefined;
      if (e?.type === "workflow.end" && (e.status === "ok" || e.status === "error" || e.status === "stopped")) status = e.status;
    } catch {
      // a torn last line: look again next time
    }
    if (status) {
      if (traceEnds.size >= 2000) traceEnds.delete(traceEnds.keys().next().value as string);
      traceEnds.set(traceId, status);
    }
    return status;
  };
  /** finalOutputs for a run row: the workflow, its task, how many outputs, and how the run ended once it has. */
  const runFinalOutputs = async (traceId: string): Promise<RunFinalOutputs | null> => {
    const fo = await finalOutputsOf(traceId);
    if (!fo) return null;
    const status = await workflowEndOf(traceId);
    return status ? { ...fo, status } : fo;
  };
  // Parsed once, then only what was appended: the overview re-renders on every new ledger line.
  const ledger = new LedgerSnapshot(paths.ledgerFile);
  // A fresh store per request: other processes append to the memory log while
  // the dashboard runs, and a long-lived store would only show its first snapshot.
  const memoryStore = (): MemoryStore => opts.memory ?? new FileMemoryStore(paths.memoryDir);

  async function skillRegistry(): Promise<SkillRegistry> {
    return opts.skills ?? (await openWorkspaceSkills(paths.root));
  }

  async function budgetRows(entries: readonly LedgerEntry[]): Promise<{ policy: BudgetPolicy; status: BudgetRow[]; error?: string }> {
    let policy: BudgetPolicy;
    try {
      policy = await loadBudgetPolicy(paths.budgetsFile);
    } catch (err) {
      // A broken budgets.json must not take the pages down: it is reported as a problem instead.
      return { policy: { limits: [] }, status: [], error: errorMessage(err) };
    }
    const guard = new BudgetGuard(policy);
    guard.seed(entries);
    // The guard reports pct as 0..100+; the API contract uses a fraction.
    return { policy, status: guard.status().map((r) => ({ ...r, pct: r.pct / 100 })) };
  }

  const rel = (file: string) => relative(paths.root, file) || file;

  /** Every config file that did not load (fully): what `forge doctor` would flag, in one list. */
  async function problems(entries: readonly LedgerEntry[] = []): Promise<WorkspaceProblem[]> {
    const out: WorkspaceProblem[] = [];
    // Loaders name the file in the message too; it is in `file` already (and relative to the workspace).
    const add = (area: WorkspaceProblem["area"], file: string, message: string) => out.push({ area, ...describeFileError(paths.root, file, message) });
    for (const e of (await loadAgentDefinitions(join(paths.forgeDir, "agents"))).errors) add("agents", e.file, e.message);
    const wfs = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
    for (const e of wfs.errors) add("workflows", e.file, e.message);
    // What a workflow names that is not there (a render step's logo): its runs would stop before they start.
    for (const w of wfs.workflows) for (const p of await workflowFileProblems(w, paths.root)) add("workflows", w.file ?? join(paths.forgeDir, "workflows"), `workflow ${w.name}: ${p}`);
    for (const e of (await loadEvalSuites(join(paths.forgeDir, "evals"))).errors) add("evals", e.file, e.message);
    const pricingFile = join(paths.forgeDir, "pricing.json");
    const pricing = await loadPricingFile(pricingFile);
    for (const e of pricing.errors) add("pricing", pricingFile, e);
    try {
      await loadBudgetPolicy(paths.budgetsFile);
    } catch (err) {
      add("budgets", paths.budgetsFile, errorMessage(err));
    }
    for (const e of (await skillRegistry()).errors) add("skills", e.dir, skillLoadErrorText(e));
    const mcp = (await mcpStatus(paths)).mcp;
    if (mcp?.error) out.push({ area: "mcp", ...describeFileError(paths.root, resolve(paths.root, mcp.file), mcp.error) });
    // Recorded calls whose model still has no price: the spend shown is too low by an unknown amount.
    // (Once the price is added, new calls are priced; the earlier ones stay $0 in the ledger.)
    for (const u of unpricedCalls(entries).filter((x) => !hasPrice(x.model, pricing.models))) {
      out.push({ area: "pricing", file: rel(pricingFile), message: `no price for model "${u.model}": ${u.calls} call(s) counted as $0 — add its price (0 if it is free)` });
    }
    return out;
  }

  return {
    async overview(): Promise<OverviewResponse> {
      const entries = await ledger.read();
      const runs = await listRuns(paths);
      const traces = await listTraces(paths);
      const byDay = summarizeLedger(entries, "day");
      const totals = byDay.totals;
      const { status } = await budgetRows(entries);
      return {
        generatedAt: new Date().toISOString(),
        workspace: paths.root,
        problems: await problems(entries),
        totals: { ...toUsageRow({ ...totals, key: "total" }), runs: runs.length, traces: traces.length },
        byDay: byDay.rows.map(toUsageRow),
        byModel: summarizeLedger(entries, "model").rows.map(toUsageRow),
        byAgent: summarizeLedger(entries, "agent").rows.map(toUsageRow),
        // Same spend, grouped by where it ran: an API provider or a vendor agent CLI.
        // Calls an offline provider made up ran nowhere: they are not shown as API spend.
        byBackend: summarizeLedger(entries.map((e) => ({ ...e, model: e.simulated ? SIMULATED_BACKEND : backendLabel(e.model) })), "model").rows.map(toUsageRow),
        // The agents' own runs: eval judges are helper calls (their cost is in the totals, their runs on the Runs page).
        // Enough of them for ten entries once a workflow run's steps are shown as one (they carry finalOutputs).
        recentRuns: await (async () => {
          const shown = runs.filter((r) => !r.parentRunId && r.agent !== JUDGE_AGENT).slice(0, 40) as RunRow[];
          const withOutputs = await Promise.all(shown.map(async (r) => ({ r, fo: await runFinalOutputs(r.traceId) })));
          // A workflow entry shows its trace's totals: all its steps (some may be past the 40 sent) and the runs they delegated to.
          const wanted = new Set(withOutputs.filter((x) => x.fo).map((x) => x.r.traceId));
          const totals = new Map<string, TraceTotals>();
          for (const run of runs as RunRow[]) {
            if (!wanted.has(run.traceId)) continue;
            const t = totals.get(run.traceId) ?? { steps: 0, costUsd: 0, turns: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, startedAt: run.startedAt };
            if (!run.parentRunId) t.steps++;
            t.costUsd += run.costUsd ?? 0;
            if (run.simulatedCostUsd) t.simulatedCostUsd = (t.simulatedCostUsd ?? 0) + run.simulatedCostUsd;
            if (run.simulatedCalls) t.simulatedCalls = (t.simulatedCalls ?? 0) + run.simulatedCalls;
            t.turns += run.turns ?? 0;
            t.usage = addUsage(t.usage, run.usage);
            if (run.startedAt < t.startedAt) t.startedAt = run.startedAt;
            if (run.endedAt && (!t.endedAt || run.endedAt > t.endedAt)) t.endedAt = run.endedAt;
            totals.set(run.traceId, t);
          }
          return withOutputs.map(({ r, fo }) => (fo ? { ...r, finalOutputs: { ...fo, ...(totals.has(r.traceId) ? { totals: totals.get(r.traceId) as TraceTotals } : {}) } } : r));
        })(),
        budgets: status,
      };
    },
    async evals(suite?: string): Promise<EvalsResponse> {
      const { suites, errors } = await loadEvalSuites(join(paths.forgeDir, "evals"));
      const runs = await listEvalRuns(paths.forgeDir);
      const shown = suite ? runs.filter((r) => r.suite === suite) : runs;
      return {
        suites: suites.map((s) => ({
          name: s.name,
          ...(s.description ? { description: s.description } : {}),
          cases: s.cases.length,
          ...(s.agent ? { agent: s.agent } : {}),
          lastRun: runs.find((r) => r.suite === s.name) ?? null,
          runCount: runs.filter((r) => r.suite === s.name).length,
        })),
        runs: shown.slice(0, EVAL_RUNS_SHOWN),
        totalRuns: shown.length,
        errors: errors.map((e) => describeFileError(paths.root, e.file, e.message)),
      };
    },
    async evalRun(suite: string, id: string): Promise<EvalRunResponse | undefined> {
      const run = await readEvalRun(paths.forgeDir, suite, id);
      if (!run) return undefined;
      const all = await listEvalRuns(paths.forgeDir, suite);
      const at = all.findIndex((r) => r.id === id);
      // As in the CLI: the newest earlier run that ran the same cases (else the newest earlier one).
      const prev = at >= 0 ? await pickBaseline(paths.forgeDir, all.slice(at + 1), { suite, settings: run.settings, caseIds: ranCaseIds(run) }) : undefined;
      const differ = prev ? settingsDiff(prev.settings, run.settings) : [];
      return { run, ...(prev ? { comparison: compareEvalRuns(prev, run) } : {}), ...(differ.length ? { settingsDiff: differ } : {}) };
    },
    async runs(limit: number): Promise<RunRow[]> {
      const runs = (await listRuns(paths, { limit })) as RunRow[];
      // Workflow runs that declare final outputs: the Runs list groups their steps and links to that card.
      const outputs = new Map(await Promise.all([...new Set(runs.map((r) => r.traceId))].map(async (id) => [id, await runFinalOutputs(id)] as const)));
      return runs.map((r) => {
        const fo = outputs.get(r.traceId);
        return fo ? { ...r, finalOutputs: fo } : r;
      });
    },
    async trace(traceId: string): Promise<TraceResponse> {
      const events: ForgeEvent[] = await readTrace(paths, traceId);
      const runs = (await listRuns(paths)).filter((r) => r.traceId === traceId).reverse() as RunRow[];
      return { traceId, events, runs };
    },
    async skills(): Promise<SkillsResponse> {
      const reg = await skillRegistry();
      const all = reg.list({ includeDisabled: true });
      const report = skillTokenReport(reg);
      const used = await skillUsage(paths, { days: 30 });
      return {
        skills: all.map((s) => {
          const row = report.rows.find((r) => r.name === s.name);
          return {
            name: s.name,
            description: s.description,
            source: s.source,
            enabled: reg.isEnabled(s.name),
            l1: row?.l1 ?? s.tokens.l1,
            l2: row?.l2 ?? s.tokens.l2,
            l3: row?.l3 ?? s.tokens.l3,
            resources: s.resources,
            issues: validateSkill(s).map((i) => ({ level: i.level, code: i.code, message: i.message })),
          };
        }),
        totals: report.totals,
        errors: reg.errors.map((e) => ({ path: shortWorkspacePath(paths.root, e.dir), message: relativeToWorkspace(paths.root, skillLoadErrorText(e)) })),
        usage: { days: used.days, traces: used.traces, skills: Object.fromEntries(used.skills.map((u) => [u.skill, { loads: u.loads, resourceReads: u.resourceReads, lastUsed: u.lastUsed }])) },
      };
    },
    async memory(q: string, scope: string | undefined, limit: number): Promise<MemoryResponse> {
      const memory = memoryStore();
      const all = await memory.list({});
      const scopes = [...new Set(all.map((r) => r.scope))].sort();
      if (q.trim()) {
        const hits = await memory.search({ query: q, k: limit, ...(scope ? { scopes: [scope] } : {}) });
        return { query: q, scopes, records: hits.map((h) => ({ ...pickRecord(h.record), score: h.score })) };
      }
      const records = all.filter((r) => !scope || r.scope === scope).slice(0, limit).map(pickRecord);
      return { query: q, scopes, records };
    },
    async budgets(): Promise<BudgetsResponse> {
      const { policy, status, error } = await budgetRows(await ledger.read());
      return { limits: policy.limits, status, ...(error ? { error } : {}) };
    },
  };
}

function pickRecord(r: {
  id: string;
  scope: string;
  kind: string;
  text: string;
  tags: string[];
  importance: number;
  createdAt: string;
  updatedAt: string;
  accessCount: number;
}) {
  return {
    id: r.id,
    scope: r.scope,
    kind: r.kind,
    text: r.text,
    tags: r.tags,
    importance: r.importance,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    accessCount: r.accessCount,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

/** Start the local dashboard server (binds to 127.0.0.1 by default). */
export async function startDashboard(opts: DashboardOptions = {}): Promise<DashboardHandle> {
  const paths = workspacePaths(opts.root ?? process.cwd());
  const api = createDashboardApi(paths, opts);
  const dir = staticDir();
  const sseClients = new Set<ServerResponse>();
  const pollMs = opts.pollMs ?? 1000;

  const token = randomBytes(18).toString("base64url");
  const runsEnabled = opts.runs !== undefined;
  const maxConcurrent = Math.max(1, opts.runs?.maxConcurrent ?? 2);
  /** Slots in use: reserved by guardMutation before any await, released when the job ends or never starts. */
  let active = 0;
  const jobs = new Set<Promise<unknown>>();
  /** Eval runs started from the dashboard that have not finished (shown on the Evals page). */
  const runningEvals = new Map<string, RunningEval>();
  /** The last dashboard eval run of a suite that failed before it could be saved (cleared when the suite runs again). */
  const failedEvals = new Map<string, { suite: string; id: string; error: string; at: string }>();
  let closing = false;
  const shutdown = new AbortController();
  // One budget guard for the dashboard's agent and workflow runs and every eval run it starts, so
  // their spend counts against the same limits; budgets.json is read again before each run, so an
  // edit applies without a restart (an invalid file fails the run with its error).
  let guardPromise: Promise<BudgetGuard> | undefined;
  const dashboardBudget = async (): Promise<BudgetGuard> => {
    if (!guardPromise) {
      const creating = new BudgetGuard({ limits: [] }).followLedger(paths.ledgerFile);
      creating.catch(() => {
        if (guardPromise === creating) guardPromise = undefined;
      });
      guardPromise = creating;
    }
    const guard = await guardPromise;
    return guard.setPolicy(await loadBudgetPolicy(paths.budgetsFile));
  };
  let forgePromise: Promise<Forge> | undefined;
  const getForge = () => {
    if (!forgePromise) {
      const provider = opts.runs?.provider;
      const cliAccess = opts.runs?.cliAccess;
      const opening = dashboardBudget()
        .then((budgetGuard) => Forge.open({ root: paths.root, ...(provider ? { provider } : {}), ...(cliAccess ? { cliAccess } : {}), budgetGuard }))
        .then((f) => {
          f.bus.on("*", (e) => broadcast(e));
          return f;
        });
      // A failed open (e.g. a malformed mcp.json) is retried on the next request, not cached forever.
      opening.catch(() => {
        if (forgePromise === opening) forgePromise = undefined;
      });
      forgePromise = opening;
    }
    return forgePromise;
  };
  const providerName = () => {
    const p = opts.runs?.provider;
    if (!p) return process.env["ANTHROPIC_API_KEY"] || process.env["ANTHROPIC_AUTH_TOKEN"] ? "anthropic" : "unconfigured";
    return typeof p === "string" ? p : p.name;
  };

  /** Start a job in the slot guardMutation reserved. */
  /** Checkpoint files of the workflow runs in flight: one run per (workflow, task) at a time. */
  const runningCheckpoints = new Set<string>();
  /**
   * Runs this dashboard started that are still going, by trace id. Each has its own signal (as well as
   * the dashboard's shutdown): POST /api/traces/<id>/stop stops that run alone.
   */
  const stoppable = new Map<string, { controller: AbortController; stopping: boolean }>();
  const runSignal = (traceId: string): AbortSignal => {
    const controller = new AbortController();
    stoppable.set(traceId, { controller, stopping: false });
    return AbortSignal.any([shutdown.signal, controller.signal]);
  };
  const startJob = (fn: () => Promise<unknown>) => {
    const job = fn()
      .catch((err: unknown) => broadcast({ type: "log", level: "error", message: `dashboard run failed: ${errorMessage(err)}`, ts: new Date().toISOString() }))
      .finally(() => {
        active--;
        jobs.delete(job);
      });
    jobs.add(job);
  };

  /** Runs on, a valid control token, a same-origin request (or none): what every control action needs. */
  const authorized = (req: IncomingMessage, res: ServerResponse, host: string): boolean => {
    if (!runsEnabled) {
      sendJson(res, 403, { error: "runs are disabled; start the dashboard with --allow-runs" });
      return false;
    }
    if (closing) {
      sendJson(res, 503, { error: "the dashboard is shutting down" });
      return false;
    }
    if (req.headers["x-forge-token"] !== token) {
      sendJson(res, 403, { error: "missing or invalid x-forge-token" });
      return false;
    }
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) {
      sendJson(res, 403, { error: "cross-origin request rejected" });
      return false;
    }
    return true;
  };
  /** A control action that starts a run: authorized, and a free slot (reserved here). */
  const guardMutation = (req: IncomingMessage, res: ServerResponse, host: string): boolean => {
    if (!authorized(req, res, host)) return false;
    if (active >= maxConcurrent) {
      sendJson(res, 429, { error: `too many runs in flight (max ${maxConcurrent})` });
      return false;
    }
    active++; // reserve now: the awaits before startJob must not let other requests past the limit
    return true;
  };

  const allowedHosts = new Set<string>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const p = url.pathname;
    const hostHeader = req.headers.host ?? "";
    // DNS-rebinding guard: only answer requests addressed to this server by name.
    if (!allowedHosts.has(hostHeader.toLowerCase())) return sendJson(res, 421, { error: "unexpected Host header" });
    if (req.method === "POST") {
      try {
        if (p === "/api/render") {
          // The Covers & cards page: a drawing, nothing saved, no run, so no --allow-runs needed; the token
          // and same-origin checks still keep other sites from using it.
          if (req.headers["x-forge-token"] !== token) return sendJson(res, 403, { error: "missing or invalid x-forge-token" });
          const origin = req.headers.origin;
          if (origin && origin !== `http://${hostHeader}`) return sendJson(res, 403, { error: "cross-origin request rejected" });
          // Drawing stops when the page no longer waits (it asks again on each pause in typing).
          let gone = false;
          res.on("close", () => (gone = true));
          // Room for the longest text (60k characters, up to 4 bytes each) beside a 256 KB logo as a data: URI.
          const asked = await readJsonBody(req, 1024 * 1024);
          try {
            return sendJson(res, 200, await renderPreview(asked, () => gone));
          } catch (err) {
            if (gone) return; // nobody left to answer
            throw err;
          }
        }
        const stop = /^\/api\/traces\/([A-Za-z0-9_-][A-Za-z0-9_.-]{0,127})\/stop$/.exec(p);
        if (stop) {
          // Stop one run this dashboard started; the others and the dashboard go on. Asking twice is harmless.
          if (!authorized(req, res, hostHeader)) return;
          const id = stop[1] as string;
          const run = stoppable.get(id);
          if (!run) return sendJson(res, 200, { traceId: id, status: "not running" });
          if (run.stopping) return sendJson(res, 200, { traceId: id, status: "stopping" });
          run.stopping = true;
          run.controller.abort(new Error("stopped from the dashboard"));
          return sendJson(res, 202, { traceId: id, status: "stopping" });
        }
        if (p === "/api/runs") {
          if (!guardMutation(req, res, hostHeader)) return;
          let started = false;
          try {
            const body = await readJsonBody(req);
            const task = typeof body["task"] === "string" ? body["task"].trim() : "";
            if (!task || task.length > 20_000) throw new ValidationError("task must be a non-empty string (≤ 20000 chars)");
            const agentName = typeof body["agent"] === "string" && body["agent"] ? body["agent"] : "assistant";
            const context = body["context"];
            if (context !== undefined && !["off", "light", "balanced", "aggressive"].includes(String(context))) throw new ValidationError("invalid context preset");
            await dashboardBudget(); // budgets.json as it is now
            const forge = await getForge();
            await forge.reloadPricing(); // and pricing.json
            const spec = forge.agent(agentName);
            const traceId = newId("trace");
            if (context !== undefined) {
              const { presetContextPolicy } = await import("../context/index.js");
              spec.context = presetContextPolicy(context as Exclude<ContextPreset, "server">);
            }
            if (closing) return sendJson(res, 503, { error: "the dashboard is shutting down" });
            const signal = runSignal(traceId);
            startJob(() => forge.run(spec, task, { traceId, signal }).finally(() => stoppable.delete(traceId)));
            started = true;
            return sendJson(res, 202, { traceId, status: "started" });
          } finally {
            if (!started) active--;
          }
        }
        const wf = /^\/api\/workflows\/([A-Za-z0-9_-]{1,64})\/runs$/.exec(p);
        if (wf) {
          if (!guardMutation(req, res, hostHeader)) return;
          let started = false;
          try {
            // Room for an edited text (up to 100,000 characters, escaped).
            const body = await readJsonBody(req, 1024 * 1024);
            const { workflows } = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
            const def = workflows.find((w) => w.name === wf[1]);
            if (!def) return sendJson(res, 404, { error: `unknown workflow ${wf[1]}` });
            // "rerun": { "trace", "steps", "edits"? } runs those steps of a finished run again (and the steps after
            // them); "edits" ({ step: text }) gives agent steps text written by hand, and the steps after them run
            // again. Every other step's result comes from that run's trace, and so does the task.
            let recorded: RecordedWorkflowRun | undefined;
            let again: string[] = [];
            let edits: Record<string, string> = {};
            let rerunOf: { traceId: string; steps: string[]; edited?: string[] } | undefined;
            if (body["rerun"] !== undefined) {
              const r = body["rerun"];
              const rawSteps = isRecord(r) ? (r["steps"] ?? []) : undefined;
              const steps = Array.isArray(rawSteps) && rawSteps.every((s) => typeof s === "string") ? (rawSteps as string[]) : undefined;
              const from = isRecord(r) && typeof r["trace"] === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(r["trace"]) ? r["trace"] : undefined;
              if (!steps || !from) throw new ValidationError('rerun must be { "trace": "<trace id>", "steps": ["<step>", …], "edits"?: { "<step>": "<text>" } }');
              if (body["resume"] === true) throw new ValidationError("rerun and resume exclude each other");
              if (stoppable.has(from)) return sendJson(res, 409, { error: "that run is still going: stop it or wait for it to finish" });
              ({ edits, again } = planEdits(isRecord(r) ? r["edits"] : undefined, def.nodes, steps));
              recorded = recordedWorkflowRun(await readTrace(paths, from));
              if (!recorded || recorded.workflow !== def.name) throw new ValidationError(`trace ${from} is not a run of workflow ${def.name}`);
              if (!recorded.ended) throw new ValidationError("that run has not finished: Retry unfinished steps goes on from its saved progress");
              checkEditsRestorable(edits, def.nodes, recorded);
              rerunOf = { traceId: from, steps, ...(Object.keys(edits).length ? { edited: Object.keys(edits) } : {}) };
              // Another run of this task stopped part-way: re-running would replace its saved progress. The run being
              // re-run may own that progress itself (a failed run whose text is fixed by hand): it is replaced then.
              const owner = fileCheckpoint(checkpointPath(paths.forgeDir, def.name, recorded.task), { workflow: def.name, task: recorded.task });
              if (progressWorthKeeping(await owner.load(), await owner.loadGiven(), await owner.loadNotes()) && (await owner.loadTraceId()) !== from) {
                throw new ValidationError("a run of this task stopped part-way and its progress is saved: finish it first (Retry unfinished steps), then run steps again");
              }
            }
            const task = recorded ? recorded.task : typeof body["task"] === "string" ? body["task"].trim() : "";
            if (!task || task.length > 20_000) throw new ValidationError("task must be a non-empty string (≤ 20000 chars)");
            // A resume adds again the notes its run started with (saved with its progress); new ones are for new runs.
            const savedNotes = body["resume"] === true ? await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).loadNotes() : undefined;
            if (body["resume"] === true && body["notes"] !== undefined) throw new ValidationError("notes are for a new run or a re-run (a resumed run keeps the notes its run started with)");
            // "given": { step: text } — a new run in which those agent steps do not run; their output is that text.
            if (body["given"] !== undefined && (recorded || body["resume"] === true)) throw new ValidationError("given is for a new run (a re-run takes edits)");
            // A resume gives again the text its run was given (saved with its progress).
            // A re-run gives again the text its run was given for steps that run again only because of what came before.
            const given = recorded
              ? givenAgain(recorded, rerunOf?.steps ?? [])
              : body["resume"] === true
                ? givenStillFits(await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).loadGiven(), def.nodes).given
                : parseGiven(body["given"], def.nodes);
            // The steps that run: notes and settings for the others would not be used, yet would be recorded as set.
            const savedNodes = body["resume"] === true ? await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).load() : undefined;
            const running = stepsRunning(def.nodes, recorded ? { recorded, again } : savedNodes ? { saved: savedNodes } : {}, given, Object.keys(edits));
            const notes = savedNotes ?? parseStepNotes(body["notes"], running, new Set(def.nodes.filter((n) => n.agent).map((n) => n.id)));
            // Model and effort per node for this run only ("settings": { "<node>": { "model", "effort" } }).
            const overrides = parseNodeSettings(body["settings"], def.name, def.nodes);
            checkSettingsRun(overrides, running);
            await dashboardBudget(); // budgets.json as it is now
            const forge = await getForge();
            await forge.reloadPricing(); // and pricing.json
            const traceId = newId("trace");
            // Progress is checkpointed per (workflow, task), as `forge workflow run` does: a run that fails
            // part-way can be resumed here ("resume": true runs only the steps that did not finish) or with
            // `forge workflow run <name> "<task>" --resume`, and the CLI can pick up a dashboard run the same way.
            const resume = body["resume"] === true;
            const file = checkpointPath(paths.forgeDir, def.name, task);
            if (runningCheckpoints.has(file)) return sendJson(res, 409, { error: `workflow ${def.name} is already running this task` });
            const prior = fileCheckpoint(file, { workflow: def.name, task });
            if (resume && !(await prior.load())) throw new ValidationError(`no saved progress for workflow ${def.name} and this task: run it without resume`);
            // A resume goes on with the settings the run started with, so an agent file edited since cannot
            // quietly change the steps still to run; settings given now apply on top.
            const settings = resolveNodeSettings(def.nodes, (a) => forge.agentSettings(a), overrides, recorded ? recorded.settings : resume ? await prior.loadSettings() : undefined);
            const problems = checkNodeSettings(settings, (m) => forge.describeModel(m));
            if (problems.length) throw new ValidationError(`model settings: ${problems.join("; ")}`);
            const workflow = buildWorkflow(def, (name, nodeId) => applyNodeSettings(forge.agent(name), settings[nodeId]));
            const checkpoint = fileCheckpoint(file, { workflow: def.name, task, settings, traceId, ...(Object.keys(notes).length ? { notes } : {}), ...(Object.keys(given).length ? { given } : {}) });
            if (closing) return sendJson(res, 503, { error: "the dashboard is shutting down" });
            if (!resume) await checkpoint.clear();
            runningCheckpoints.add(checkpoint.file);
            const signal = runSignal(traceId);
            startJob(async () => {
              try {
                const artifacts = fileArtifactStore({ root: paths.root, forgeDir: paths.forgeDir });
                // A stopped run keeps its checkpoint: "Retry unfinished steps" goes on from it.
                const r = await workflow.run(forge.runtime, task, {
                  traceId,
                  signal,
                  // A re-run starts from the recorded steps that stay, and saves its progress like any run.
                  checkpoint: recorded ? rerunCheckpoint(recorded, again, checkpoint, edits) : checkpoint,
                  artifacts,
                  nodeSettings: settings,
                  ...(def.concurrency ? { concurrency: def.concurrency } : {}),
                  ...(Object.keys(notes).length ? { notes } : {}),
                  ...(rerunOf ? { rerunOf } : {}),
                  ...(Object.keys(given).length ? { given } : {}),
                });
                if (r.status === "ok") await checkpoint.clear();
              } finally {
                runningCheckpoints.delete(checkpoint.file);
                stoppable.delete(traceId);
              }
            });
            started = true;
            return sendJson(res, 202, { traceId, status: "started", ...(resume ? { resumed: true } : {}), ...(rerunOf ? { rerun: again, ...(rerunOf.edited ? { edited: rerunOf.edited } : {}) } : {}), settings });
          } finally {
            if (!started) active--;
          }
        }
        const ev = /^\/api\/evals\/([A-Za-z0-9_-]{1,64})\/runs$/.exec(p);
        if (ev) {
          if (!guardMutation(req, res, hostHeader)) return;
          let started = false;
          try {
            const body = await readJsonBody(req);
            const cap = body["maxCostUsd"];
            if (cap !== undefined && !(typeof cap === "number" && Number.isFinite(cap) && cap > 0)) throw new ValidationError("maxCostUsd must be a positive number");
            const { suites } = await loadEvalSuites(join(paths.forgeDir, "evals"));
            const suite = suites.find((x) => x.name === ev[1]);
            if (!suite) return sendJson(res, 404, { error: `unknown eval suite ${ev[1]}` });
            if (closing) return sendJson(res, 503, { error: "the dashboard is shutting down" });
            const id = newId("eval");
            const total = suite.cases.length * (suite.repeat ?? 1);
            runningEvals.set(id, { suite: suite.name, id, startedAt: nowIso(), total, done: 0, failed: 0 });
            failedEvals.delete(suite.name);
            startJob(async () => {
              let memory: Awaited<ReturnType<typeof snapshotMemory>> | undefined;
              try {
                // Like `forge eval run`: its own workspace handle, memory writes into a scratch copy.
                memory = await snapshotMemory(paths.memoryDir);
                const provider = opts.runs?.provider;
                const cliAccess = opts.runs?.cliAccess;
                // The dashboard's budget guard (policy re-read now): agent runs and every eval job count against the same limits.
                const budgetGuard = await dashboardBudget();
                const forge = await Forge.open({
                  root: paths.root,
                  ...(provider ? { provider } : {}),
                  ...(cliAccess ? { cliAccess } : {}),
                  memoryDir: memory.dir,
                  budgetGuard,
                });
                forge.bus.on("*", (e) => broadcast(e));
                try {
                  const record = await runEvalSuite(forge, suite, {
                    id,
                    signal: shutdown.signal,
                    ...(typeof cap === "number" ? { maxCostUsd: cap } : {}),
                    settings: { provider: providerName(), context: "balanced", ...(cliAccess ? { access: cliAccess } : {}), startedFrom: "dashboard" },
                    onCaseEnd: (r) => {
                      const state = runningEvals.get(id);
                      if (!state) return;
                      state.done++;
                      if (!r.pass) state.failed++;
                    },
                  });
                  await saveEvalRun(paths.forgeDir, record);
                } finally {
                  await forge.close();
                }
              } catch (err) {
                // Shown on the Evals page until a later run of the suite starts.
                failedEvals.set(suite.name, { suite: suite.name, id, error: errorMessage(err), at: nowIso() });
                throw err;
              } finally {
                runningEvals.delete(id);
                await memory?.cleanup();
                // The page refreshes on "refresh": the chip goes, the saved run (or the failure) shows.
                broadcast({ type: "refresh", reason: "evals" });
              }
            });
            started = true;
            return sendJson(res, 202, { status: "started", suite: suite.name, evalRunId: id, cases: total });
          } finally {
            if (!started) active--;
          }
        }
        return sendJson(res, 404, { error: "not found" });
      } catch (err) {
        return sendJson(res, err instanceof ValidationError ? 400 : 500, { error: errorMessage(err) });
      }
    }
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    try {
      if (p === "/" || p === "/index.html") return await serveStatic(res, dir, "index.html", token);
      if (p === "/api/agents") {
        const loaded = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
        const agents = loaded.agents.map((a) => ({
          name: a.name,
          ...(a.description ? { description: a.description } : {}),
          ...(a.model ? { model: a.model } : {}),
          tools: a.tools,
          skills: a.skills,
          memory: a.memory,
          mcp: a.mcp,
          delegates: a.delegates,
        }));
        if (!agents.some((a) => a.name === "assistant")) {
          agents.unshift({ name: "assistant", description: "Built-in general-purpose assistant", tools: ["read_file", "list_files", "search_text", "repo_map"], skills: true, memory: true, mcp: false, delegates: [] });
        }
        return sendJson(res, 200, { agents, errors: loaded.errors.map((e) => describeFileError(paths.root, e.file, e.message)), runsEnabled, provider: providerName(), ...(await mcpStatus(paths)) });
      }
      if (p === "/api/integrations") return sendJson(res, 200, await integrations(paths));
      // The runs of one workflow, from their traces (render-only re-runs have no agent runs): what to compare a run with.
      const wfRuns = /^\/api\/workflows\/([A-Za-z0-9_-]{1,100})\/runs$/.exec(p);
      if (wfRuns) return sendJson(res, 200, { runs: await listWorkflowRuns(paths, wfRuns[1] as string) });
      if (p === "/api/workflows") {
        const loaded = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
        // Which runs are in flight, taken before the files are read: a run that ends during the read must not
        // show its half-written progress as "stopped part-way".
        const running = new Set(runningCheckpoints);
        const saved = await listCheckpoints(paths.forgeDir);
        // Runs that stopped part-way (a failed step, a stop): what finished, what failed and why, so a run can resume.
        const unfinished = (w: { name: string; nodes: { id: string }[] }) =>
          saved
            .filter((c) => c.workflow === w.name && !running.has(c.file) && w.nodes.some((n) => c.nodes[n.id]?.status !== "ok"))
            .slice(0, 5)
            .map((c) => ({
              task: c.task,
              savedAt: c.savedAt,
              nodes: w.nodes.map((n) => {
                const r = c.nodes[n.id];
                return { id: n.id, status: r?.status ?? "pending", ...(r?.error ? { error: r.error.slice(0, 500) } : {}), ...(r?.errorCode ? { errorCode: r.errorCode } : {}) };
              }),
            }));
        // With runs on: what each agent node runs with by default (its agent's model and effort) and how
        // that model is served, for the run form's model settings. A workspace that does not open (a
        // malformed mcp.json) still lists its workflows.
        const forge = runsEnabled ? await getForge().catch(() => undefined) : undefined;
        if (forge) await forge.reloadPricing().catch(() => undefined);
        const defaults = (agent: string) => {
          if (!forge) return undefined;
          const s = forge.agentSettings(agent);
          const route = forge.describeModel(s.model);
          return { ...s, ...(route ? { route } : {}) };
        };
        return sendJson(res, 200, {
          workflows: loaded.workflows.map((w) => {
            const open = unfinished(w);
            return {
              name: w.name,
              ...(w.description ? { description: w.description } : {}),
              nodes: w.nodes.map((n) => {
                const settings = n.agent ? defaults(n.agent) : undefined;
                return { id: n.id, ...(n.render ? { render: n.render.template } : n.attach ? { attach: n.attach } : { agent: n.agent ?? "" }), deps: n.deps, ...(settings ? { settings } : {}) };
              }),
              ...(w.outputs ? { outputs: w.outputs.map((o) => ({ node: o.node, type: o.type, ...(o.label ? { label: o.label } : {}) })) } : {}),
              ...(open.length ? { unfinished: open } : {}),
            };
          }),
          errors: loaded.errors.map((e) => describeFileError(paths.root, e.file, e.message)),
          runsEnabled,
          ...(forge ? { models: modelSuggestions() } : {}),
        });
      }
      if (p === "/api/models/describe") {
        // How a model id typed into a run form would be served (backend, what each effort becomes).
        if (!runsEnabled) return sendJson(res, 404, { error: "start the dashboard with --allow-runs to run workflows" });
        const model = (url.searchParams.get("model") ?? "").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/.test(model)) return sendJson(res, 400, { error: "not a model id (letters, digits and . _ : / @ [ ] -)" });
        const forge = await getForge();
        await forge.reloadPricing();
        const route = forge.describeModel(model);
        return sendJson(res, 200, { model, ...(route ? { route } : {}) });
      }
      if (p.startsWith("/static/")) return await serveStatic(res, dir, p.slice("/static/".length));
      if (p === "/api/overview") return sendJson(res, 200, await api.overview());
      if (p === "/api/runs") return sendJson(res, 200, await api.runs(clampInt(url.searchParams.get("limit"), 200, 1, 2000)));
      if (p.startsWith("/api/artifacts/")) {
        // A file a workflow step made (an image), kept with its trace: .forge/artifacts/<traceId>/<name>.
        let rel: string;
        try {
          rel = decodeURIComponent(p.slice("/api/artifacts/".length));
        } catch {
          return sendJson(res, 400, { error: "invalid artifact path" });
        }
        if (!parseArtifactPath(rel)) return sendJson(res, 400, { error: "invalid artifact path" });
        let found;
        try {
          found = await readArtifact(paths.root, paths.forgeDir, rel);
        } catch (err) {
          return sendJson(res, err instanceof ValidationError ? 403 : 500, { error: errorMessage(err) });
        }
        if (!found) return sendJson(res, 404, { error: "no such file (traces pruned with forge prune take their files with them)" });
        res.writeHead(200, {
          "content-type": found.mime,
          "content-length": String(found.data.length),
          // A trace's images do not change once a step has reported them: no refetch on every live re-render.
          "cache-control": "private, max-age=3600",
          "x-content-type-options": "nosniff",
          // An SVG opened on its own must not run script on the dashboard's origin (where the control token is).
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
          "content-disposition": `${url.searchParams.has("download") ? "attachment" : "inline"}; filename="${rel.split("/")[1]}"`,
        });
        return res.end(found.data);
      }
      if (p.startsWith("/api/traces/")) {
        const id = decodeURIComponent(p.slice("/api/traces/".length));
        if (!/^[A-Za-z0-9_.-]+$/.test(id)) return sendJson(res, 400, { error: "invalid trace id" });
        // A run this dashboard started and is still going can be stopped from its trace page.
        const run = runsEnabled ? stoppable.get(id) : undefined;
        return sendJson(res, 200, { ...(await api.trace(id)), ...(run ? (run.stopping ? { stopping: true } : { stoppable: true }) : {}), runsEnabled });
      }
      if (p === "/api/evals") {
        const suite = url.searchParams.get("suite") || undefined;
        if (suite !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(suite)) return sendJson(res, 400, { error: "invalid suite name" });
        return sendJson(res, 200, { ...(await api.evals(suite)), running: [...runningEvals.values()], failed: [...failedEvals.values()], runsEnabled });
      }
      if (p.startsWith("/api/evals/")) {
        const parts = p.slice("/api/evals/".length).split("/");
        if (parts.length !== 2) return sendJson(res, 404, { error: "not found" });
        let suite: string, id: string;
        try {
          [suite, id] = parts.map(decodeURIComponent) as [string, string];
        } catch {
          return sendJson(res, 400, { error: "invalid eval run" });
        }
        const found = await api.evalRun(suite, id);
        return found ? sendJson(res, 200, found) : sendJson(res, 404, { error: `no saved eval run ${suite}/${id}` });
      }
      if (p === "/api/skills") return sendJson(res, 200, await api.skills());
      if (p === "/api/memory") {
        const q = (url.searchParams.get("q") ?? "").slice(0, 500);
        const scope = url.searchParams.get("scope") || undefined;
        return sendJson(res, 200, await api.memory(q, scope, clampInt(url.searchParams.get("limit"), 50, 1, 500)));
      }
      if (p === "/api/budgets") return sendJson(res, 200, await api.budgets());
      if (p === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (err) {
      return sendJson(res, 500, { error: errorMessage(err) });
    }
  };

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  const broadcast = (msg: unknown) => {
    const line = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of sseClients) c.write(line);
  };
  const offBus = opts.bus?.on("*", (e) => broadcast(e));
  const watched = [paths.runsFile, paths.ledgerFile];
  const sizes = new Map(watched.map((f) => [f, fileSize(f)]));
  const timer = setInterval(() => {
    for (const f of watched) {
      const s = fileSize(f);
      if (s !== sizes.get(f)) {
        sizes.set(f, s);
        broadcast({ type: "refresh", reason: f.endsWith("runs.jsonl") ? "runs" : "ledger" });
      }
    }
    for (const c of sseClients) c.write(": ping\n\n");
  }, pollMs);
  timer.unref();

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 4317, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 4317);
  for (const h of [host, "127.0.0.1", "localhost", "[::1]"]) allowedHosts.add(`${h}:${port}`.toLowerCase());
  return {
    url: `http://${host}:${port}`,
    server,
    token,
    close: async () => {
      // Refuse new runs, abort the ones in flight and wait until every slot is
      // free (jobs started meanwhile included) before closing Forge under them.
      closing = true;
      clearInterval(timer);
      offBus?.();
      shutdown.abort(new Error("dashboard shutting down"));
      try {
        while (active > 0) await Promise.race([Promise.allSettled([...jobs]), new Promise((r) => setTimeout(r, 20))]);
        const forge = await forgePromise?.catch(() => undefined);
        await forge?.close();
        // The dashboard's own budget guard: release the ledger file it follows.
        (await guardPromise?.catch(() => undefined))?.stopFollowing();
      } finally {
        for (const c of sseClients) c.end();
        sseClients.clear();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}

/** Trust status of the workspace's MCP config (same rules as Forge.open and `forge doctor`). */
async function mcpStatus(paths: WorkspacePaths): Promise<{ mcp?: { file: string; servers: string[]; trusted: boolean; error?: string } }> {
  const file = [join(paths.forgeDir, "mcp.json"), join(paths.root, ".mcp.json")].find((f) => existsSync(f));
  if (!file) return {};
  const shown = relative(paths.root, file) || file;
  try {
    if ((await lstat(file)).isSymbolicLink()) return { mcp: { file: shown, servers: [], trusted: false, error: "the config is a symlink and is not loaded" } };
    const text = await readFile(file, "utf8");
    const servers = parseMcpConfigText(text, file).servers.map((s) => s.name);
    return { mcp: { file: shown, servers, trusted: servers.length === 0 || (await fileMcpTrustStore().isTrusted(file, mcpConfigDigest(text))) } };
  } catch (err) {
    return { mcp: { file: shown, servers: [], trusted: false, error: describeFileError(paths.root, file, errorMessage(err)).message } };
  }
}

/** What /api/integrations reports: MCP servers (templates only), installed plugins and their drift, project instructions. */
async function integrations(paths: WorkspacePaths): Promise<IntegrationsResponse> {
  const out: IntegrationsResponse = { root: paths.root, plugins: [], projectInstructions: [] };
  const status = await mcpStatus(paths);
  if (status.mcp) {
    let servers: NonNullable<IntegrationsResponse["mcp"]>["servers"] = [];
    if (!status.mcp.error) {
      const file = join(paths.root, status.mcp.file);
      servers = parseMcpConfigText(await readFile(file, "utf8"), file, { expand: false }).servers.map((s) =>
        isHttpServer(s) ? { name: s.name, transport: "http" as const, url: s.url } : { name: s.name, transport: "stdio" as const, command: s.command, args: s.args ?? [] },
      );
    }
    out.mcp = { file: status.mcp.file, trusted: status.mcp.trusted, servers, ...(status.mcp.error ? { error: status.mcp.error } : {}) };
  }
  try {
    for (const p of Object.values((await readPluginLock(paths)).plugins)) {
      let changed = 0;
      let missing = 0;
      for (const f of p.files) {
        const full = join(paths.root, f.path);
        if (!existsSync(full)) missing++;
        else if ((await hashPath(full)) !== f.sha256) changed++;
      }
      out.plugins.push({
        name: p.name,
        ...(p.version ? { version: p.version } : {}),
        ...(p.description ? { description: p.description } : {}),
        source: p.source,
        ...(p.marketplace ? { marketplace: p.marketplace } : {}),
        ...(p.commit ? { commit: p.commit } : {}),
        installedAt: p.installedAt,
        skills: p.files.filter((f) => f.path.startsWith(".forge/skills/")).length,
        agents: p.files.filter((f) => f.path.startsWith(".forge/agents/")).length,
        mcpServers: p.mcpServers,
        changed,
        missing,
      });
    }
  } catch (err) {
    out.pluginsError = errorMessage(err);
  }
  for (const a of (await loadAgentDefinitions(join(paths.forgeDir, "agents"))).agents) {
    if (!a.projectInstructions) continue;
    try {
      const found = await readProjectInstructions(paths.root, a.projectInstructions);
      out.projectInstructions.push(found ? { agent: a.name, file: found.file } : { agent: a.name, problem: a.projectInstructions === true ? "no AGENTS.md or CLAUDE.md" : `${a.projectInstructions} not found` });
    } catch (err) {
      out.projectInstructions.push({ agent: a.name, problem: errorMessage(err) });
    }
  }
  return out;
}

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new ValidationError("request body too large");
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new ValidationError("body must be JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ValidationError("body must be a JSON object");
  return parsed as Record<string, unknown>;
}

async function serveStatic(res: ServerResponse, dir: string, name: string, token?: string): Promise<void> {
  const type = STATIC_FILES[name];
  if (!type) return sendJson(res, 404, { error: "not found" });
  const file = join(dir, name);
  if (!existsSync(file)) return sendJson(res, 404, { error: `dashboard asset ${name} not found in ${dir} (run npm run build)` });
  let body: Buffer | string = await readFile(file);
  if (name === "index.html" && token) {
    body = body.toString("utf8").replace("</head>", `<meta name="forge-token" content="${token}"></head>`);
  }
  res.writeHead(200, { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
  res.end(body);
}

function fileSize(f: string): number {
  try {
    return statSync(f).size;
  } catch {
    return -1;
  }
}

function clampInt(v: string | null, def: number, min: number, max: number): number {
  const n = v === null ? def : Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
