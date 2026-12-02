import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BudgetGuard, CostLedger, loadBudgetPolicy, summarizeLedger, type LedgerEntry, type LedgerRow } from "../budget/index.js";
import { errorMessage } from "../core/errors.js";
import type { EventBus, ForgeEvent } from "../core/events.js";
import { listTraces, listRuns, readTrace } from "../tracing/recorder.js";
import { FileMemoryStore, type MemoryStore } from "../memory/index.js";
import { openWorkspaceSkills, SkillRegistry, skillTokenReport, validateSkill } from "../skills/index.js";
import { workspacePaths, type WorkspacePaths } from "../storage/workspace.js";
import type {
  BudgetsResponse,
  MemoryResponse,
  OverviewResponse,
  RunRow,
  SkillsResponse,
  TraceResponse,
  UsageRow,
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
}

export interface DashboardHandle {
  url: string;
  server: Server;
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

/** Build the JSON API handlers for a workspace (exported for tests). */
export function createDashboardApi(paths: WorkspacePaths, opts: DashboardOptions = {}) {
  const ledger = new CostLedger(paths.ledgerFile);
  const memory = opts.memory ?? new FileMemoryStore(paths.memoryDir);

  async function skillRegistry(): Promise<SkillRegistry> {
    return opts.skills ?? (await openWorkspaceSkills(paths.root));
  }

  async function budgetRows(entries: LedgerEntry[]) {
    const policy = await loadBudgetPolicy(paths.budgetsFile);
    const guard = new BudgetGuard(policy);
    guard.seed(entries);
    // The guard reports pct as 0..100+; the API contract uses a fraction.
    return { policy, status: guard.status().map((r) => ({ ...r, pct: r.pct / 100 })) };
  }

  return {
    async overview(): Promise<OverviewResponse> {
      const entries = await ledger.read();
      const runs = await listRuns(paths);
      const traces = await listTraces(paths);
      const totals = summarizeLedger(entries, "day").totals;
      const { status } = await budgetRows(entries);
      return {
        generatedAt: new Date().toISOString(),
        workspace: paths.root,
        totals: { ...toUsageRow({ ...totals, key: "total" }), runs: runs.length, traces: traces.length },
        byDay: summarizeLedger(entries, "day").rows.map(toUsageRow),
        byModel: summarizeLedger(entries, "model").rows.map(toUsageRow),
        byAgent: summarizeLedger(entries, "agent").rows.map(toUsageRow),
        recentRuns: runs.filter((r) => !r.parentRunId).slice(0, 10) as RunRow[],
        budgets: status,
      };
    },
    async runs(limit: number): Promise<RunRow[]> {
      return (await listRuns(paths, { limit })) as RunRow[];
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
        errors: reg.errors.map((e) => ({ path: e.dir, message: e.message })),
      };
    },
    async memory(q: string, scope: string | undefined, limit: number): Promise<MemoryResponse> {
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
      const { policy, status } = await budgetRows(await ledger.read());
      return { limits: policy.limits, status };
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

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
    const p = url.pathname;
    try {
      if (p === "/" || p === "/index.html") return await serveStatic(res, dir, "index.html");
      if (p.startsWith("/static/")) return await serveStatic(res, dir, p.slice("/static/".length));
      if (p === "/api/overview") return sendJson(res, 200, await api.overview());
      if (p === "/api/runs") return sendJson(res, 200, await api.runs(clampInt(url.searchParams.get("limit"), 200, 1, 2000)));
      if (p.startsWith("/api/traces/")) {
        const id = decodeURIComponent(p.slice("/api/traces/".length));
        if (!/^[A-Za-z0-9_.-]+$/.test(id)) return sendJson(res, 400, { error: "invalid trace id" });
        return sendJson(res, 200, await api.trace(id));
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
  return {
    url: `http://${host}:${port}`,
    server,
    close: async () => {
      clearInterval(timer);
      offBus?.();
      for (const c of sseClients) c.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function serveStatic(res: ServerResponse, dir: string, name: string): Promise<void> {
  const type = STATIC_FILES[name];
  if (!type) return sendJson(res, 404, { error: "not found" });
  const file = join(dir, name);
  if (!existsSync(file)) return sendJson(res, 404, { error: `dashboard asset ${name} not found in ${dir} (run npm run build)` });
  const body = await readFile(file);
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
