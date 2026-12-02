import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ForgeEvent, ForgeEventType, RunSummary, TaskResult, TaskSpec, TaskStatus, Usage } from './types.ts';
import { addUsage, emptyUsage } from './types.ts';

/**
 * File-backed state under `<project>/.forge/`:
 *
 *   runs/<runId>/events.jsonl   append-only event log (the source of truth)
 *   runs/<runId>/summary.json   materialized view, rewritten on each task change
 *   runs/<runId>/artifacts/     full agent outputs, referenced by digests
 *   ledger.jsonl                one line per finished task, across all runs
 *
 * Plain files on purpose: any process (CLI, dashboard, another agent) can read
 * a run while it is in progress, and everything is greppable.
 */
export class ForgeStore {
  readonly root: string;

  constructor(projectDir: string) {
    this.root = resolve(projectDir, '.forge');
  }

  get runsDir(): string {
    return join(this.root, 'runs');
  }

  get ledgerFile(): string {
    return join(this.root, 'ledger.jsonl');
  }

  runDir(runId: string): string {
    return join(this.runsDir, runId);
  }

  createRun(opts: { title: string; pattern: string }): RunHandle {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
    const runId = `${stamp}-${randomBytes(3).toString('hex')}`;
    mkdirSync(join(this.runDir(runId), 'artifacts'), { recursive: true });
    return new RunHandle(this, runId, opts.title, opts.pattern);
  }

  /** Newest first. */
  listRuns(limit = 50): RunSummary[] {
    if (!existsSync(this.runsDir)) return [];
    const ids = readdirSync(this.runsDir).sort().reverse().slice(0, limit);
    const out: RunSummary[] = [];
    for (const id of ids) {
      const s = this.readSummary(id);
      if (s) out.push(s);
    }
    return out;
  }

  readSummary(runId: string): RunSummary | undefined {
    const file = join(this.runDir(runId), 'summary.json');
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as RunSummary;
    } catch {
      return undefined; // mid-write; caller retries
    }
  }

  /**
   * Read events starting at byte `offset`. Returns the parsed events and the
   * offset to pass next time, so a tailer never re-reads or splits a line.
   */
  readEvents(runId: string, offset = 0): { events: ForgeEvent[]; offset: number } {
    const file = join(this.runDir(runId), 'events.jsonl');
    if (!existsSync(file)) return { events: [], offset };
    const size = statSync(file).size;
    if (size <= offset) return { events: [], offset };
    const buf = Buffer.alloc(size - offset);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buf, 0, buf.length, offset);
    } finally {
      closeSync(fd);
    }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return { events: [], offset };
    const events: ForgeEvent[] = [];
    for (const line of buf.subarray(0, lastNl).toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        events.push(JSON.parse(line) as ForgeEvent);
      } catch {
        // skip a corrupt line rather than fail the whole read
      }
    }
    return { events, offset: offset + lastNl + 1 };
  }

  readArtifact(runId: string, name: string): string | undefined {
    if (name.includes('..') || name.includes('/') || name.includes('\\')) return undefined;
    const file = join(this.runDir(runId), 'artifacts', name);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  appendLedger(entry: LedgerEntry): void {
    mkdirSync(this.root, { recursive: true });
    appendFileSync(this.ledgerFile, JSON.stringify(entry) + '\n');
  }

  readLedger(): LedgerEntry[] {
    if (!existsSync(this.ledgerFile)) return [];
    const out: LedgerEntry[] = [];
    for (const line of readFileSync(this.ledgerFile, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as LedgerEntry);
      } catch {
        // ignore corrupt line
      }
    }
    return out;
  }
}

/** One finished task, as recorded in the cross-run ledger. */
export interface LedgerEntry {
  ts: string;
  runId: string;
  taskId: string;
  agent: string;
  runtime: string;
  model?: string;
  ok: boolean;
  usage: Usage;
  /** False when cost was estimated from a price table instead of reported by the runtime. */
  costReported: boolean;
  /** Estimated tokens kept out of context for this task (compression, digests). */
  tokensSaved: number;
  durationMs: number;
}

type Listener = (e: ForgeEvent) => void;

/** Writer for one run. Keeps the summary in sync with the event log. */
export class RunHandle {
  readonly runId: string;
  readonly dir: string;
  private readonly store: ForgeStore;
  private readonly summary: RunSummary;
  private readonly listeners = new Set<Listener>();

  constructor(store: ForgeStore, runId: string, title: string, pattern: string) {
    this.store = store;
    this.runId = runId;
    this.dir = store.runDir(runId);
    this.summary = {
      runId,
      title,
      pattern,
      startedAt: new Date().toISOString(),
      usage: emptyUsage(),
      tasks: [],
      tokensSaved: 0,
    };
    this.emit('run.start', { title, pattern });
  }

  /** In-process subscription (the dashboard tails the file instead). */
  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type: ForgeEventType, data: Record<string, unknown>, ctx: { taskId?: string; agent?: string } = {}): void {
    const event: ForgeEvent = { ts: new Date().toISOString(), runId: this.runId, type, ...ctx, data };
    appendFileSync(join(this.dir, 'events.jsonl'), JSON.stringify(event) + '\n');
    for (const l of this.listeners) l(event);
    this.flush();
  }

  taskQueued(task: TaskSpec): void {
    this.summary.tasks.push({ id: task.id, title: task.title, status: 'pending', usage: emptyUsage() });
    this.emit('task.queued', { title: task.title, dependsOn: task.dependsOn ?? [] }, { taskId: task.id });
  }

  taskStatus(taskId: string, status: TaskStatus, extra: { agent?: string; runtime?: string; model?: string; error?: string } = {}): void {
    const t = this.summary.tasks.find((x) => x.id === taskId);
    if (!t) return;
    t.status = status;
    if (extra.agent) t.agent = extra.agent;
    if (extra.runtime) t.runtime = extra.runtime;
    if (extra.model) t.model = extra.model;
    if (extra.error) t.error = extra.error;
    if (status === 'running') this.emit('task.start', { ...extra }, { taskId, agent: extra.agent });
    else this.flush();
  }

  /** Save the agent's full output and return the artifact file name. */
  writeArtifact(taskId: string, content: string): string {
    const name = `${taskId.replace(/[^\w.-]+/g, '_')}.md`;
    writeFileSync(join(this.dir, 'artifacts', name), content);
    return name;
  }

  artifactPath(name: string): string {
    return join(this.dir, 'artifacts', name);
  }

  recordSaved(tokens: number, reason: string, ctx: { taskId?: string; agent?: string } = {}): void {
    if (tokens <= 0) return;
    this.summary.tokensSaved += tokens;
    this.emit('context.saved', { tokens, reason }, ctx);
  }

  taskEnd(result: TaskResult, meta: { costReported: boolean; tokensSaved: number }): void {
    const t = this.summary.tasks.find((x) => x.id === result.taskId);
    if (t) {
      t.status = result.ok ? 'done' : 'failed';
      t.agent = result.agent;
      t.runtime = result.runtime;
      t.model = result.model;
      t.usage = result.usage;
      t.durationMs = result.durationMs;
      if (result.error) t.error = result.error;
    }
    this.summary.usage = addUsage(this.summary.usage, result.usage);
    this.store.appendLedger({
      ts: new Date().toISOString(),
      runId: this.runId,
      taskId: result.taskId,
      agent: result.agent,
      runtime: result.runtime,
      model: result.model,
      ok: result.ok,
      usage: result.usage,
      costReported: meta.costReported,
      tokensSaved: meta.tokensSaved,
      durationMs: result.durationMs,
    });
    this.emit(
      'task.end',
      {
        ok: result.ok,
        usage: result.usage,
        durationMs: result.durationMs,
        artifact: result.artifact,
        turns: result.turns,
        error: result.error,
      },
      { taskId: result.taskId, agent: result.agent },
    );
  }

  finish(ok: boolean): RunSummary {
    this.summary.ok = ok;
    this.summary.endedAt = new Date().toISOString();
    this.emit('run.end', { ok, usage: this.summary.usage, tokensSaved: this.summary.tokensSaved });
    return this.snapshot();
  }

  snapshot(): RunSummary {
    return JSON.parse(JSON.stringify(this.summary)) as RunSummary;
  }

  get usage(): Usage {
    return this.summary.usage;
  }

  private flush(): void {
    writeFileSync(join(this.dir, 'summary.json'), JSON.stringify(this.summary, null, 2));
  }
}
