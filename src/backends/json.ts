/**
 * Defensive accessors for CLI output. The vendor CLIs' event schemas drift
 * between releases, so adapters read fields leniently and never throw on a
 * missing or mistyped one.
 */
export type Json = Record<string, unknown>;

export function parseJsonLine(line: string): Json | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const v: unknown = JSON.parse(trimmed);
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function rec(v: unknown): Json {
  return isRecord(v) ? v : {};
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** A non-negative finite number, else 0. */
export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** One-line preview of a value for activity logs. */
export function preview(v: unknown, max = 120): string {
  const s = (typeof v === "string" ? v : JSON.stringify(v) ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Last meaningful lines of stderr, for error messages. */
export function stderrSummary(stderrTail: string, maxLines = 4): string {
  const lines = stderrTail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-maxLines).join(" | ").slice(0, 600);
}
