import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { totalTokens } from "./checks.js";
import type { EvalCaseResult, EvalRunRecord, EvalTotals } from "./runner.js";
import { writeFileAtomic } from "../storage/safe-write.js";

/** `.forge/eval-runs/<suite>/<eval id>.json`: one file per eval run (runtime data). */
export function evalRunsDir(forgeDir: string): string {
  return join(forgeDir, "eval-runs");
}

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RUN_ID_RE = /^eval_[a-z0-9]{1,40}$/;

export async function saveEvalRun(forgeDir: string, record: EvalRunRecord): Promise<string> {
  if (!NAME_RE.test(record.suite) || !RUN_ID_RE.test(record.id)) throw new Error(`invalid eval run ${record.suite}/${record.id}`);
  const dir = join(evalRunsDir(forgeDir), record.suite);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${record.id}.json`);
  await writeFileAtomic(file, JSON.stringify(record, null, 2) + "\n");
  return file;
}

export interface EvalRunSummary {
  id: string;
  suite: string;
  label?: string;
  startedAt: string;
  settings: Record<string, string | number>;
  totals: EvalTotals;
  stopped?: string;
}

const TOTAL_FIELDS = ["attempts", "passed", "failed", "skipped", "passRate", "costUsd", "judgeCostUsd", "tokens", "durationMs"] as const;

/** A saved run with everything the CLI and dashboard read; anything else is skipped as unreadable. */
function isRecord(v: unknown): v is EvalRunRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Partial<EvalRunRecord>;
  const t = r.totals as unknown as Record<string, unknown> | undefined;
  return (
    r.version === 1 &&
    typeof r.id === "string" &&
    typeof r.suite === "string" &&
    typeof r.startedAt === "string" &&
    !Number.isNaN(Date.parse(r.startedAt)) &&
    typeof r.settings === "object" &&
    r.settings !== null &&
    Array.isArray(r.cases) &&
    r.cases.every((c) => c && typeof c === "object" && typeof c.id === "string" && Array.isArray(c.checks)) &&
    typeof t === "object" &&
    t !== null &&
    TOTAL_FIELDS.every((k) => typeof t[k] === "number" && Number.isFinite(t[k]))
  );
}

/** Saved runs, newest first; `suite` narrows to one suite. Unreadable files are skipped. */
export async function listEvalRuns(forgeDir: string, suite?: string): Promise<EvalRunSummary[]> {
  const root = evalRunsDir(forgeDir);
  let suites: string[];
  try {
    suites = suite !== undefined ? [suite] : (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out: EvalRunSummary[] = [];
  for (const s of suites.filter((x) => NAME_RE.test(x))) {
    let files: string[];
    try {
      files = (await readdir(join(root, s))).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      const r = await readJson(join(root, s, f));
      // A file must hold the run its name and directory say it holds.
      if (!r || r.suite !== s || `${r.id}.json` !== f) continue;
      out.push({ id: r.id, suite: r.suite, ...(r.label ? { label: r.label } : {}), startedAt: r.startedAt, settings: r.settings ?? {}, totals: r.totals, ...(r.stopped ? { stopped: r.stopped } : {}) });
    }
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : b.id.localeCompare(a.id)));
}

async function readJson(file: string): Promise<EvalRunRecord | undefined> {
  try {
    const v: unknown = JSON.parse(await readFile(file, "utf8"));
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A saved run kept elsewhere (e.g. a baseline committed to the repository); undefined when it is not one. */
export async function readEvalRunFile(file: string): Promise<EvalRunRecord | undefined> {
  return readJson(file);
}

/** One saved run, or undefined (also for ids that are not eval run ids). */
export async function readEvalRun(forgeDir: string, suite: string, id: string): Promise<EvalRunRecord | undefined> {
  if (!NAME_RE.test(suite) || !RUN_ID_RE.test(id)) return undefined;
  const r = await readJson(join(evalRunsDir(forgeDir), suite, `${id}.json`));
  return r && r.suite === suite && r.id === id ? r : undefined;
}

/** One case across its attempts in a run. */
export interface EvalCaseSummary {
  id: string;
  attempts: number;
  passed: number;
  passRate: number;
  /** Per attempt that ran. */
  avgCostUsd: number;
  avgTokens: number;
  avgDurationMs: number;
  /** Models the agent called without a price in any attempt: avgCostUsd is not the whole cost. */
  unpriced?: string[];
  /** The first attempt that ran: its trace, and whether it ran a workflow that declares outputs (two runs' can be compared). */
  traceId?: string;
  workflowOutputs?: true;
  /** With several attempts, the first that passed and the first that failed (a change is compared on those). */
  passedTraceId?: string;
  failedTraceId?: string;
}

export function summarizeCases(cases: readonly EvalCaseResult[]): EvalCaseSummary[] {
  const byId = new Map<string, EvalCaseResult[]>();
  for (const c of cases) byId.set(c.id, [...(byId.get(c.id) ?? []), c]);
  return [...byId].map(([id, rs]) => {
    const ran = rs.filter((r) => r.status !== "skipped");
    const n = ran.length || 1;
    const passed = ran.filter((r) => r.pass).length;
    const unpriced = [...new Set(ran.flatMap((r) => r.unpriced ?? []))].sort();
    const first = ran.find((r) => r.traceId);
    const firstPassed = ran.find((r) => r.traceId && r.pass);
    const firstFailed = ran.find((r) => r.traceId && !r.pass);
    return {
      id,
      attempts: ran.length,
      passed,
      passRate: ran.length > 0 ? passed / ran.length : 0,
      avgCostUsd: ran.reduce((s, r) => s + r.costUsd, 0) / n,
      avgTokens: ran.reduce((s, r) => s + totalTokens(r.usage), 0) / n,
      avgDurationMs: ran.reduce((s, r) => s + r.durationMs, 0) / n,
      ...(unpriced.length ? { unpriced } : {}),
      ...(first?.traceId ? { traceId: first.traceId } : {}),
      ...(first?.outputs?.length ? { workflowOutputs: true as const } : {}),
      ...(ran.length > 1 && firstPassed?.traceId ? { passedTraceId: firstPassed.traceId } : {}),
      ...(ran.length > 1 && firstFailed?.traceId ? { failedTraceId: firstFailed.traceId } : {}),
    };
  });
}

export type EvalCaseChange = "improved" | "regressed" | "pass" | "fail" | "unchanged" | "added" | "removed";

export interface EvalCaseDelta {
  id: string;
  base?: EvalCaseSummary;
  head?: EvalCaseSummary;
  change: EvalCaseChange;
}

export interface EvalComparison {
  base: { id: string; label?: string; startedAt: string };
  head: { id: string; label?: string; startedAt: string };
  cases: EvalCaseDelta[];
  /** Over the cases both runs ran (per-attempt averages, so different repeat counts compare). */
  common: {
    cases: number;
    base: { passRate: number; costUsd: number; tokens: number; durationMs: number };
    head: { passRate: number; costUsd: number; tokens: number; durationMs: number };
    /** Models without a price in those cases (either run): their costs are unknown. */
    unpriced: string[];
  };
  improved: number;
  regressed: number;
}

/** Case-by-case difference between two runs of a suite (`base` = before, `head` = after). */
export function compareEvalRuns(base: EvalRunRecord, head: EvalRunRecord): EvalComparison {
  const b = new Map(summarizeCases(base.cases).map((s) => [s.id, s]));
  const h = new Map(summarizeCases(head.cases).map((s) => [s.id, s]));
  const ids = [...new Set([...b.keys(), ...h.keys()])];
  const cases: EvalCaseDelta[] = ids.map((id) => {
    const bs = b.get(id);
    const hs = h.get(id);
    let change: EvalCaseChange;
    if (!bs || bs.attempts === 0) change = "added";
    else if (!hs || hs.attempts === 0) change = "removed";
    else if (hs.passRate > bs.passRate) change = "improved";
    else if (hs.passRate < bs.passRate) change = "regressed";
    else change = hs.passRate === 1 ? "pass" : hs.passRate === 0 ? "fail" : "unchanged";
    return { id, ...(bs ? { base: bs } : {}), ...(hs ? { head: hs } : {}), change };
  });
  const common = cases.filter((c) => c.base && c.head && c.base.attempts > 0 && c.head.attempts > 0);
  const side = (pick: (c: EvalCaseDelta) => EvalCaseSummary) => {
    const n = common.length || 1;
    return {
      passRate: common.reduce((s, c) => s + pick(c).passRate, 0) / n,
      costUsd: common.reduce((s, c) => s + pick(c).avgCostUsd, 0),
      tokens: common.reduce((s, c) => s + pick(c).avgTokens, 0),
      durationMs: common.reduce((s, c) => s + pick(c).avgDurationMs, 0),
    };
  };
  const ref = (r: EvalRunRecord) => ({ id: r.id, ...(r.label ? { label: r.label } : {}), startedAt: r.startedAt });
  return {
    base: ref(base),
    head: ref(head),
    cases,
    common: {
      cases: common.length,
      base: side((c) => c.base as EvalCaseSummary),
      head: side((c) => c.head as EvalCaseSummary),
      unpriced: [...new Set(common.flatMap((c) => [...(c.base?.unpriced ?? []), ...(c.head?.unpriced ?? [])]))].sort(),
    },
    improved: cases.filter((c) => c.change === "improved").length,
    regressed: cases.filter((c) => c.change === "regressed").length,
  };
}

/** Settings that change what a run measures: a default baseline must match them. */
const COMPARED_SETTINGS = ["agent", "model", "workflows", "stepModels", "judgeModel", "context", "provider", "access", "skills"] as const;
/** Older runs recorded the default provider as "default" (CLI) or "unconfigured" (dashboard, no key). */
const PROVIDER_ALIASES: Record<string, string> = { default: "anthropic", unconfigured: "anthropic" };
const SETTING_DEFAULTS: Record<string, string> = { context: "balanced", provider: "anthropic", skills: "on", access: "read-only" };
/**
 * Recorded only since 2026-12-04 (model) or 2026-12-09 UTC (workflows, stepModels: the steps' models of
 * the workflows a suite runs): a run without it is not compared on it. The agent is recorded only when the
 * run ran a case on an agent: a later run that ran none is not compared on it, but one that did is — a run
 * of workflow cases alone cannot vouch for its agent cases.
 */
const COMPARED_WHEN_RECORDED = new Set(["model", "workflows", "stepModels"]);

function settingValue(s: Readonly<Record<string, string | number>>, key: string): string {
  const v = s[key];
  if (v === undefined) return SETTING_DEFAULTS[key] ?? "";
  const str = String(v);
  return key === "provider" ? (PROVIDER_ALIASES[str] ?? str) : str;
}

/** Where two runs' settings differ, as `model claude-haiku-5-5 → claude-opus-5-5` (only settings that change what is measured). */
export function settingsDiff(base: Readonly<Record<string, string | number>>, head: Readonly<Record<string, string | number>>): string[] {
  const shown = (s: Readonly<Record<string, string | number>>, k: string) => settingValue(s, k) || (k === "agent" ? "(no agent case)" : "(default)");
  return COMPARED_SETTINGS.filter((k) => !(COMPARED_WHEN_RECORDED.has(k) && (base[k] === undefined || head[k] === undefined)))
    .filter((k) => !(k === "agent" && head[k] === undefined))
    .filter((k) => settingValue(base, k) !== settingValue(head, k))
    .map((k) => `${k} ${shown(base, k)} → ${shown(head, k)}`);
}

/** Ids of the cases a run actually ran (at least one attempt not skipped). */
export function ranCaseIds(run: Pick<EvalRunRecord, "cases">): string[] {
  return summarizeCases(run.cases)
    .filter((c) => c.attempts > 0)
    .map((c) => c.id);
}

/**
 * Ids of the cases a run measured: at least one attempt that ended ok or used
 * tokens. A case that failed before the model answered (an outage, a CLI that
 * was not logged in or hit its usage limit) cost $0 and says nothing about cost.
 */
export function measuredCaseIds(run: Pick<EvalRunRecord, "cases">): string[] {
  const ids = new Set<string>();
  for (const c of run.cases) if (c.status !== "skipped" && (c.status === "ok" || totalTokens(c.usage) > 0)) ids.add(c.id);
  return [...ids];
}

/**
 * The run a new run is compared with when no baseline is named: the newest of
 * `earlier` (newest first, as listEvalRuns returns them) that measured every
 * one of `caseIds`; failing that, the newest that measured any (the comparison
 * then shows the cases it lacks as "added"). A quick `--case a` run is never
 * silently the yardstick for the whole suite, nor a run that measured nothing
 * (every case failed before the model answered: any cost would look "up from $0"). `sameSettings` (for cost/token gates) only
 * considers runs with the same agent, model, judge model, context preset,
 * provider, access and skills mode.
 */
export async function pickBaseline(
  forgeDir: string,
  earlier: readonly EvalRunSummary[],
  head: { suite: string; settings: Readonly<Record<string, string | number>>; caseIds: readonly string[] },
  opts: { sameSettings?: boolean } = {},
): Promise<EvalRunRecord | undefined> {
  let partial: EvalRunRecord | undefined;
  for (const s of earlier) {
    if (s.suite !== head.suite || (opts.sameSettings && settingsDiff(s.settings, head.settings).length > 0)) continue;
    const run = await readEvalRun(forgeDir, s.suite, s.id);
    if (!run) continue;
    const measured = new Set(measuredCaseIds(run));
    if (measured.size === 0) continue;
    if (head.caseIds.every((id) => measured.has(id))) return run;
    partial ??= run;
  }
  return partial;
}

/** Cases the head ran that the comparison could not compare (absent or skipped in the base). */
export function notCompared(cmp: EvalComparison): string[] {
  return cmp.cases.filter((c) => c.change === "added" && c.head && c.head.attempts > 0).map((c) => c.id);
}

export interface EvalGateLimits {
  /** Fail when the cost of the cases both runs ran rises by more than this many percent. */
  maxCostIncreasePct?: number;
  maxTokenIncreasePct?: number;
}

export interface EvalGate {
  metric: "cost" | "tokens";
  base: number;
  head: number;
  /** Percent change; null when the base is 0. */
  changePct: number | null;
  limitPct: number;
  ok: boolean;
  /** Cost gate only: models without a price, which make the costs unknown (the gate fails). */
  unpriced?: string[];
}

/**
 * Cost and token gates over a comparison (cases both runs ran, per-attempt
 * averages). Nothing in common fails every gate: there is nothing to vouch for.
 */
export function evalGates(cmp: EvalComparison, limits: EvalGateLimits): EvalGate[] {
  const gates: EvalGate[] = [];
  const add = (metric: EvalGate["metric"], base: number, head: number, limitPct: number | undefined) => {
    if (limitPct === undefined) return;
    const changePct = base > 0 ? ((head - base) / base) * 100 : null;
    // An unpriced model makes its calls $0: "no increase" would be meaningless, so the cost gate fails.
    const unpriced = metric === "cost" ? (cmp.common.unpriced ?? []) : [];
    const ok = cmp.common.cases > 0 && unpriced.length === 0 && (base > 0 ? head <= base * (1 + limitPct / 100) + 1e-12 : head === 0);
    gates.push({ metric, base, head, changePct, limitPct, ok, ...(unpriced.length ? { unpriced } : {}) });
  };
  add("cost", cmp.common.base.costUsd, cmp.common.head.costUsd, limits.maxCostIncreasePct);
  add("tokens", cmp.common.base.tokens, cmp.common.head.tokens, limits.maxTokenIncreasePct);
  return gates;
}
