/**
 * Long-term memory data model. Ideas borrowed from Letta/MemGPT (scoped
 * archival memory searched on demand), Mem0 (add-or-update instead of piling
 * up near-duplicates) and Claude's memory tool (agent-managed remember/forget).
 */

export type MemoryKind = "fact" | "preference" | "episode" | "note";

export const MEMORY_KINDS: readonly MemoryKind[] = ["fact", "preference", "episode", "note"];

/** Longest accepted memory text, in characters (after trimming). */
export const MAX_MEMORY_CHARS = 4000;

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);
}

/** The conventional per-agent memory scope: `agent:<name>`. */
export function agentMemoryScope(agent: string): string {
  return `agent:${agent}`;
}

export interface MemorySource {
  runId?: string;
  agent?: string;
}

export interface MemoryRecord {
  id: string;
  /** "global" | "project" | "agent:<name>" | any other string. */
  scope: string;
  kind: MemoryKind;
  text: string;
  /** Lowercased, trimmed, unique. */
  tags: string[];
  /** 1 (trivia) … 5 (critical). */
  importance: number;
  createdAt: string;
  /** Refreshed by updates and by near-duplicate re-adds; drives recency. */
  updatedAt: string;
  source?: MemorySource;
  /** Times returned by `search` (persisted lazily, e.g. on compaction). */
  accessCount: number;
  lastAccessedAt?: string;
}

export interface MemoryInput {
  text: string;
  /** Default "global". */
  scope?: string;
  /** Default "note". */
  kind?: MemoryKind;
  tags?: string[];
  /** Rounded and clamped to 1–5; default 3. */
  importance?: number;
  source?: MemorySource;
}

/** Fields `update` may change; tags are replaced, not merged. */
export interface MemoryPatch {
  text?: string;
  scope?: string;
  kind?: MemoryKind;
  tags?: string[];
  importance?: number;
}

export interface MemoryListFilter {
  scope?: string;
  kind?: MemoryKind;
  limit?: number;
}

/**
 * Ranked lexical recall. Filters: omitted = no filter, an empty array matches
 * nothing (so a misconfigured scope list never widens access). `tags` matches
 * records carrying any of the given tags.
 */
export interface MemoryQuery {
  query: string;
  scopes?: string[];
  kinds?: MemoryKind[];
  tags?: string[];
  /** Max hits, default 5. */
  k?: number;
  /** Drop hits whose final score is below this. */
  minScore?: number;
}

export interface MemoryHit {
  record: MemoryRecord;
  score: number;
}

export interface MemoryAddResult {
  record: MemoryRecord;
  /** "updated" when the input deduplicated into an existing record. */
  action: "created" | "updated";
}

/** Storage contract shared by the file-backed and in-memory stores. */
export interface MemoryStore {
  add(input: MemoryInput): Promise<MemoryAddResult>;
  /** Resolves to the updated record, or undefined when the id is unknown. */
  update(id: string, patch: MemoryPatch): Promise<MemoryRecord | undefined>;
  delete(id: string): Promise<boolean>;
  get(id: string): Promise<MemoryRecord | undefined>;
  /** Newest (by updatedAt) first. */
  list(filter?: MemoryListFilter): Promise<MemoryRecord[]>;
  search(query: MemoryQuery): Promise<MemoryHit[]>;
}
