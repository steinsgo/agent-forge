import { Bm25Index, jaccard, tokenize } from "../core/bm25.js";
import { newId } from "../core/ids.js";
import { ValidationError } from "../core/errors.js";
import {
  cleanSource,
  cloneRecord,
  dedupeKey,
  normalizeImportance,
  normalizeScope,
  normalizeTags,
  uniqueStrings,
  validateKind,
  validateText,
} from "./normalize.js";
import type {
  MemoryAddResult,
  MemoryHit,
  MemoryInput,
  MemoryListFilter,
  MemoryPatch,
  MemoryQuery,
  MemoryRecord,
  MemoryStore,
} from "./types.js";

/** Dedupe and ranking tunables: score = bm25 × importanceWeight × recencyWeight. */
export const MEMORY_RANKING = {
  /** Same-scope texts at least this similar (token Jaccard) merge into one record. */
  dedupeJaccard: 0.85,
  /** importanceWeight = 1 + step × (importance − 3), i.e. 0.7 … 1.3. */
  importanceStep: 0.15,
  /** recencyWeight = max(floor, 0.5^(ageDays / halfLife)); age counts from updatedAt. */
  recencyHalfLifeDays: 30,
  recencyFloor: 0.3,
  defaultK: 5,
} as const;

const DAY_MS = 86_400_000;

function importanceWeight(importance: number): number {
  return 1 + MEMORY_RANKING.importanceStep * (importance - 3);
}

function recencyWeight(ageDays: number): number {
  const decay = 0.5 ** (Math.max(0, ageDays) / MEMORY_RANKING.recencyHalfLifeDays);
  return Math.max(MEMORY_RANKING.recencyFloor, decay);
}

/** One line of a persisted operation log. */
export type MemoryOp = { op: "put"; record: MemoryRecord } | { op: "delete"; id: string };

export interface MemoryStoreOptions {
  /** Clock for timestamps and recency (inject a fixed one in tests). */
  now?: () => Date;
  /** Ids for new memories (default `mem_…`, time-based and random; inject a fixed sequence for reproducible output). */
  newId?: () => string;
}

/**
 * Store logic shared by every backend: validation, Mem0-style dedupe on add,
 * and BM25 recall weighted by importance and recency. Subclasses only load the
 * initial records (once, lazily) and persist single `put` / `delete` ops.
 * Mutations apply in memory first (so concurrent adds still dedupe against each
 * other) and are rolled back if persisting fails.
 */
export abstract class BaseMemoryStore implements MemoryStore {
  protected readonly now: () => Date;
  private readonly makeId: () => string;
  /** Live records. Internal objects: callers only ever get clones. */
  protected readonly records = new Map<string, MemoryRecord>();
  private loading: Promise<void> | undefined;
  private index: Bm25Index | undefined;

  constructor(opts: MemoryStoreOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.makeId = opts.newId ?? (() => newId("mem"));
  }

  protected abstract loadRecords(): Promise<Iterable<MemoryRecord>>;
  protected abstract persist(op: MemoryOp): Promise<void>;

  protected ensureLoaded(): Promise<void> {
    this.loading ??= this.loadRecords().then(
      (loaded) => {
        for (const r of loaded) this.records.set(r.id, r);
        this.index = undefined;
      },
      (err: unknown) => {
        this.loading = undefined; // let the next call retry
        throw err;
      },
    );
    return this.loading;
  }

  async add(input: MemoryInput): Promise<MemoryAddResult> {
    const text = validateText(input.text);
    const scope = normalizeScope(input.scope);
    const kind = input.kind === undefined ? undefined : validateKind(input.kind);
    const tags = normalizeTags(input.tags);
    const importance = input.importance === undefined ? undefined : normalizeImportance(input.importance);
    const source = cleanSource(input.source);
    await this.ensureLoaded();
    const now = this.now().toISOString();

    const dup = this.findDuplicate(scope, text);
    if (dup) {
      const prev = dup.record;
      const next: MemoryRecord = {
        ...prev,
        // An exact (normalized) duplicate keeps its wording; a near-duplicate takes the newer one.
        text: dup.exact ? prev.text : text,
        kind: kind ?? prev.kind,
        tags: uniqueStrings([...prev.tags, ...tags]),
        importance: Math.max(prev.importance, importance ?? prev.importance),
        updatedAt: now,
      };
      if (!next.source && source) next.source = source; // keep the original provenance when there is one
      await this.commit(next);
      return { record: cloneRecord(next), action: "updated" };
    }

    const id = this.makeId();
    // An injected generator that repeats itself (e.g. restarted in a later session) must not overwrite a memory.
    if (this.records.has(id)) throw new ValidationError(`memory id "${id}" is already used: newId must give unique ids`);
    const record: MemoryRecord = {
      id,
      scope,
      kind: kind ?? "note",
      text,
      tags,
      importance: importance ?? 3,
      createdAt: now,
      updatedAt: now,
      accessCount: 0,
    };
    if (source) record.source = source;
    await this.commit(record);
    return { record: cloneRecord(record), action: "created" };
  }

  async update(id: string, patch: MemoryPatch): Promise<MemoryRecord | undefined> {
    const changes: Partial<MemoryRecord> = {};
    if (patch.text !== undefined) changes.text = validateText(patch.text);
    if (patch.scope !== undefined) changes.scope = normalizeScope(patch.scope);
    if (patch.kind !== undefined) changes.kind = validateKind(patch.kind);
    if (patch.tags !== undefined) changes.tags = normalizeTags(patch.tags);
    if (patch.importance !== undefined) changes.importance = normalizeImportance(patch.importance);
    await this.ensureLoaded();
    const current = this.records.get(id);
    if (!current) return undefined;
    const next: MemoryRecord = { ...current, ...changes, updatedAt: this.now().toISOString() };
    await this.commit(next);
    return cloneRecord(next);
  }

  async delete(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const prev = this.records.get(id);
    if (!prev) return false;
    this.records.delete(id);
    this.index = undefined;
    try {
      await this.persist({ op: "delete", id });
    } catch (err) {
      if (!this.records.has(id)) {
        this.records.set(id, prev);
        this.index = undefined;
      }
      throw err;
    }
    return true;
  }

  async get(id: string): Promise<MemoryRecord | undefined> {
    await this.ensureLoaded();
    const record = this.records.get(id);
    return record && cloneRecord(record);
  }

  async list(filter: MemoryListFilter = {}): Promise<MemoryRecord[]> {
    await this.ensureLoaded();
    const out = [...this.records.values()]
      .filter((r) => (filter.scope === undefined || r.scope === filter.scope) && (filter.kind === undefined || r.kind === filter.kind))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return (filter.limit === undefined ? out : out.slice(0, Math.max(0, filter.limit))).map(cloneRecord);
  }

  async search(q: MemoryQuery): Promise<MemoryHit[]> {
    await this.ensureLoaded();
    const k = Math.floor(q.k ?? MEMORY_RANKING.defaultK);
    if (!(k > 0) || this.records.size === 0) return [];
    this.index ??= new Bm25Index([...this.records.values()].map((r) => ({ id: r.id, text: [r.text, ...r.tags].join("\n") })));
    const scopes = q.scopes && new Set(q.scopes.map((s) => s.trim()));
    const kinds = q.kinds && new Set<string>(q.kinds);
    const tags = q.tags && new Set(normalizeTags(q.tags));
    const nowMs = this.now().getTime();

    const ranked: { record: MemoryRecord; score: number }[] = [];
    for (const hit of this.index.search(q.query, this.index.size)) {
      const r = this.records.get(hit.id);
      if (!r || (scopes && !scopes.has(r.scope)) || (kinds && !kinds.has(r.kind))) continue;
      if (tags && !r.tags.some((t) => tags.has(t))) continue;
      const ageDays = (nowMs - Date.parse(r.updatedAt)) / DAY_MS;
      const score = hit.score * importanceWeight(r.importance) * recencyWeight(Number.isFinite(ageDays) ? ageDays : 0);
      if (q.minScore === undefined || score >= q.minScore) ranked.push({ record: r, score });
    }
    ranked.sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt) || a.record.id.localeCompare(b.record.id));

    const top = ranked.slice(0, k);
    const accessedAt = new Date(nowMs).toISOString();
    for (const h of top) {
      // Access stats stay in memory; file stores persist them on compaction.
      h.record.accessCount += 1;
      h.record.lastAccessedAt = accessedAt;
    }
    return top.map((h) => ({ record: cloneRecord(h.record), score: h.score }));
  }

  /** Best same-scope match: an exact normalized match wins, else the highest Jaccard ≥ threshold. */
  private findDuplicate(scope: string, text: string): { record: MemoryRecord; exact: boolean } | undefined {
    const key = dedupeKey(text);
    const fuzzy = tokenize(text).length > 0; // two token-less texts would have Jaccard 1
    let best: { record: MemoryRecord; exact: boolean; similarity: number } | undefined;
    for (const r of this.records.values()) {
      if (r.scope !== scope) continue;
      const exact = dedupeKey(r.text) === key;
      const similarity = exact ? 2 : fuzzy ? jaccard(text, r.text) : 0;
      if (similarity < MEMORY_RANKING.dedupeJaccard) continue;
      if (!best || similarity > best.similarity || (similarity === best.similarity && r.updatedAt > best.record.updatedAt)) {
        best = { record: r, exact, similarity };
      }
    }
    return best;
  }

  /** Apply a put in memory, then persist it; roll back if persisting fails. */
  private async commit(record: MemoryRecord): Promise<void> {
    const prev = this.records.get(record.id);
    this.records.set(record.id, record);
    this.index = undefined;
    try {
      await this.persist({ op: "put", record });
    } catch (err) {
      if (this.records.get(record.id) === record) {
        if (prev) this.records.set(record.id, prev);
        else this.records.delete(record.id);
        this.index = undefined;
      }
      throw err;
    }
  }
}

/** Ephemeral store (tests, throwaway agents): same semantics, nothing on disk. */
export class InMemoryStore extends BaseMemoryStore {
  protected override async loadRecords(): Promise<MemoryRecord[]> {
    return [];
  }

  protected override async persist(): Promise<void> {}
}
