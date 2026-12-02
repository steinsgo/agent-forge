import { ValidationError } from "../core/errors.js";
import { MAX_MEMORY_CHARS, MEMORY_KINDS, isMemoryKind } from "./types.js";
import type { MemoryKind, MemoryRecord, MemorySource } from "./types.js";

/** Internal validation / normalization helpers (not re-exported by the barrel). */

export function validateText(text: unknown): string {
  if (typeof text !== "string") throw new ValidationError("memory text must be a string");
  const trimmed = text.trim();
  if (!trimmed) throw new ValidationError("memory text must not be empty");
  if (trimmed.length > MAX_MEMORY_CHARS) {
    throw new ValidationError(`memory text has ${trimmed.length} characters; the limit is ${MAX_MEMORY_CHARS}`);
  }
  return trimmed;
}

export function normalizeScope(scope: unknown): string {
  if (scope === undefined) return "global";
  if (typeof scope !== "string" || !scope.trim()) throw new ValidationError("memory scope must be a non-empty string");
  return scope.trim();
}

export function validateKind(kind: unknown): MemoryKind {
  if (!isMemoryKind(kind)) throw new ValidationError(`memory kind must be one of: ${MEMORY_KINDS.join(", ")}`);
  return kind;
}

export function normalizeTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) {
    throw new ValidationError("memory tags must be an array of strings");
  }
  return uniqueStrings((tags as string[]).map((t) => t.trim().toLowerCase()).filter(Boolean));
}

/** Rounded and clamped to 1–5 (default 3). */
export function normalizeImportance(importance: unknown): number {
  if (importance === undefined) return 3;
  if (typeof importance !== "number" || !Number.isFinite(importance)) {
    throw new ValidationError("memory importance must be a finite number");
  }
  return Math.min(5, Math.max(1, Math.round(importance)));
}

export function cleanSource(source: unknown): MemorySource | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const { runId, agent } = source as Record<string, unknown>;
  const out: MemorySource = {};
  if (typeof runId === "string") out.runId = runId;
  if (typeof agent === "string") out.agent = agent;
  return out.runId === undefined && out.agent === undefined ? undefined : out;
}

/** Rebuild a record read from disk; undefined when it is unusable. */
export function reviveRecord(value: unknown): MemoryRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const { id, createdAt, updatedAt, accessCount, lastAccessedAt } = v;
  if (typeof id !== "string" || !id || typeof createdAt !== "string") return undefined;
  try {
    const record: MemoryRecord = {
      id,
      scope: normalizeScope(v["scope"]),
      kind: v["kind"] === undefined ? "note" : validateKind(v["kind"]),
      text: validateText(v["text"]),
      tags: normalizeTags(v["tags"]),
      importance: normalizeImportance(v["importance"]),
      createdAt,
      updatedAt: typeof updatedAt === "string" ? updatedAt : createdAt,
      accessCount: typeof accessCount === "number" && accessCount > 0 ? Math.floor(accessCount) : 0,
    };
    const source = cleanSource(v["source"]);
    if (source) record.source = source;
    if (typeof lastAccessedAt === "string") record.lastAccessedAt = lastAccessedAt;
    return record;
  } catch {
    return undefined;
  }
}

export function cloneRecord(record: MemoryRecord): MemoryRecord {
  return structuredClone(record);
}

/** Key for exact-duplicate detection: case, whitespace and final punctuation do not count. */
export function dedupeKey(text: string): string {
  const base = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return base.replace(/[\s.!?。！？]+$/u, "") || base;
}

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Collapse all whitespace (incl. newlines) to single spaces. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Cut to at most `max` characters, marking the cut with "…". */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // don't split a surrogate pair
  return cut + "…";
}
