/**
 * JSON contract between the dashboard server (`src/dashboard/server.ts`) and
 * the zero-build UI (`src/dashboard/static/`). All endpoints are GET and
 * return these shapes; numbers are plain JSON numbers (USD as floats).
 * Token figures from the ledger come from the provider's `usage` (exact for
 * Anthropic; estimated when the ScriptedProvider/offline mode produced them).
 */
import type { ForgeEvent } from "../core/events.js";
import type { Usage } from "../core/types.js";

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
  turns: number;
  durationMs: number;
  startedAt: string;
  endedAt: string;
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
export interface OverviewResponse {
  generatedAt: string;
  workspace: string;
  totals: UsageRow & { runs: number; traces: number };
  byDay: UsageRow[];
  byModel: UsageRow[];
  byAgent: UsageRow[];
  recentRuns: RunRow[];
  budgets: BudgetRow[];
}

/** GET /api/runs?limit=200 — newest first, sub-agent runs included (parentRunId set). */
export type RunsResponse = RunRow[];

/** GET /api/traces/:traceId — every event of a trace in emission order. */
export interface TraceResponse {
  traceId: string;
  events: ForgeEvent[];
  runs: RunRow[];
}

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
}

/**
 * GET /api/events — Server-Sent Events. Each message is `data: <json>` where
 * json is either a ForgeEvent (when the server shares a process with a
 * runtime) or `{ "type": "refresh" }` when files on disk changed.
 */
export type LiveMessage = ForgeEvent | { type: "refresh"; reason: string };
