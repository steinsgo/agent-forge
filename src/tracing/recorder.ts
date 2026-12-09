import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { EventBus, ForgeEvent, RunStatus } from "../core/events.js";
import type { Usage } from "../core/types.js";
import { appendJsonlSync, readFirstLine, readJsonl } from "../storage/jsonl.js";
import type { WorkspacePaths } from "../storage/workspace.js";

/** One line in `.forge/runs.jsonl`, written when a run ends. */
export interface RunSummary {
  runId: string;
  traceId: string;
  parentRunId?: string;
  agent: string;
  task: string;
  model: string;
  status: RunStatus;
  output?: string;
  error?: string;
  usage: Usage;
  costUsd: number;
  turns: number;
  durationMs: number;
  startedAt: string;
  endedAt: string;
  /** Messages of an earlier conversation the run continued (0: it started one; absent in runs recorded before 2026-12-04). */
  history?: number;
  /** The part of `costUsd` an offline provider (echo, scripted) made up: simulated, not spent; and how many of its calls. */
  simulatedCostUsd?: number;
  simulatedCalls?: number;
}

/**
 * Persists every event to `.forge/traces/<traceId>.jsonl` and a summary per
 * finished run to `.forge/runs.jsonl`. Writes are synchronous appends so the
 * on-disk order matches emission order and nothing is lost on crash.
 */
export class TraceRecorder {
  private readonly starts = new Map<string, { task: string; model: string; ts: string; history?: number }>();
  /** Per run, its own calls that an offline provider made up: their count and cost. */
  private readonly simulated = new Map<string, { calls: number; costUsd: number }>();
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly paths: WorkspacePaths) {}

  attach(bus: EventBus): this {
    this.detach();
    this.unsubscribe = bus.on("*", (e) => this.record(e));
    return this;
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  record(event: ForgeEvent): void {
    const traceId = event.traceId ?? event.runId;
    if (!traceId) return; // context-free events (e.g. global logs) are not traced
    appendJsonlSync(traceFile(this.paths, traceId), event);
    // The run's own loop calls only (turn ≥ 1): helper calls (memory extraction, compaction; turn −1) are not in its costUsd.
    if (event.type === "model.response" && event.simulated && event.runId && event.turn >= 1) {
      const s = this.simulated.get(event.runId) ?? { calls: 0, costUsd: 0 };
      this.simulated.set(event.runId, { calls: s.calls + 1, costUsd: s.costUsd + event.costUsd });
    } else if (event.type === "run.start" && event.runId) {
      this.starts.set(event.runId, { task: event.task, model: event.model, ts: event.ts, ...(event.history !== undefined ? { history: event.history } : {}) });
    } else if (event.type === "run.end" && event.runId) {
      const start = this.starts.get(event.runId);
      this.starts.delete(event.runId);
      const simulated = this.simulated.get(event.runId);
      this.simulated.delete(event.runId);
      const summary: RunSummary = {
        runId: event.runId,
        traceId,
        agent: event.agent ?? "agent",
        task: start?.task ?? "",
        model: start?.model ?? "",
        status: event.status,
        usage: event.usage,
        costUsd: event.costUsd,
        turns: event.turns,
        durationMs: event.durationMs,
        startedAt: start?.ts ?? event.ts,
        endedAt: event.ts,
      };
      if (event.parentRunId) summary.parentRunId = event.parentRunId;
      if (start?.history !== undefined) summary.history = start.history;
      if (event.output !== undefined) summary.output = truncate(event.output, 2000);
      if (event.error !== undefined) summary.error = event.error;
      if (simulated) {
        summary.simulatedCostUsd = Math.min(simulated.costUsd, event.costUsd);
        summary.simulatedCalls = simulated.calls;
      }
      appendJsonlSync(this.paths.runsFile, summary);
    }
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + "…";
}

export function traceFile(paths: WorkspacePaths, traceId: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(traceId)) throw new Error(`invalid trace id: ${traceId}`);
  return join(paths.tracesDir, `${traceId}.jsonl`);
}

export async function readTrace(paths: WorkspacePaths, traceId: string): Promise<ForgeEvent[]> {
  return readJsonl<ForgeEvent>(traceFile(paths, traceId));
}

/** Run summaries, newest first. */
export async function listRuns(paths: WorkspacePaths, opts: { limit?: number; rootOnly?: boolean } = {}): Promise<RunSummary[]> {
  let runs = (await readJsonl<RunSummary>(paths.runsFile)).reverse();
  if (opts.rootOnly) runs = runs.filter((r) => !r.parentRunId);
  return opts.limit !== undefined ? runs.slice(0, opts.limit) : runs;
}

/**
 * The newest trace whose first event passes `match` (a workflow run's trace starts with its
 * `workflow.start`); only the `limit` most recently written traces are looked at.
 */
export async function findTrace(paths: WorkspacePaths, match: (first: Record<string, unknown>) => boolean, limit = 500): Promise<string | undefined> {
  return (await findTraces(paths, match, limit, 1))[0];
}

/** Every trace (newest first, up to `max`) whose first event passes `match`, among the `limit` most recent. */
export async function findTraces(paths: WorkspacePaths, match: (first: Record<string, unknown>) => boolean, limit = 500, max = limit): Promise<string[]> {
  const out: string[] = [];
  for (const t of (await listTraces(paths)).slice(0, limit)) {
    const line = await readFirstLine(traceFile(paths, t.traceId)).catch(() => undefined);
    if (!line) continue;
    try {
      const e = JSON.parse(line) as unknown;
      if (e && typeof e === "object" && !Array.isArray(e) && match(e as Record<string, unknown>)) out.push(t.traceId);
    } catch {
      // not an event: not this run
    }
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Runs of `workflow` (their traces, newest first, up to `max`) among the `limit` most recent traces, with the
 * task and start their `workflow.start` records — render-only re-runs included, which have no agent runs.
 */
export async function listWorkflowRuns(paths: WorkspacePaths, workflow: string, limit = 2000, max = 50): Promise<{ traceId: string; task: string; startedAt: string }[]> {
  const out: { traceId: string; task: string; startedAt: string }[] = [];
  for (const t of (await listTraces(paths)).slice(0, limit)) {
    const line = await readFirstLine(traceFile(paths, t.traceId)).catch(() => undefined);
    if (!line) continue;
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (e && e["type"] === "workflow.start" && e["workflow"] === workflow) {
        out.push({ traceId: t.traceId, task: typeof e["task"] === "string" ? e["task"] : "", startedAt: typeof e["ts"] === "string" ? e["ts"] : t.modifiedAt });
      }
    } catch {
      // not an event: not a run
    }
    if (out.length >= max) break;
  }
  return out;
}

/** The traces of runs of `workflow` with exactly `task`, newest first. */
export function findWorkflowTraces(paths: WorkspacePaths, workflow: string, task: string, limit = 500): Promise<string[]> {
  return findTraces(paths, (e) => e["type"] === "workflow.start" && e["workflow"] === workflow && e["task"] === task, limit);
}

export interface TraceInfo {
  traceId: string;
  bytes: number;
  modifiedAt: string;
}

/** Trace files on disk, most recently modified first. */
export async function listTraces(paths: WorkspacePaths): Promise<TraceInfo[]> {
  let names: string[];
  try {
    names = await readdir(paths.tracesDir);
  } catch {
    return [];
  }
  const infos = await Promise.all(
    names
      .filter((n) => n.endsWith(".jsonl"))
      .map(async (n) => {
        const s = await stat(join(paths.tracesDir, n));
        return { traceId: basename(n, ".jsonl"), bytes: s.size, modifiedAt: s.mtime.toISOString() };
      }),
  );
  return infos.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}
