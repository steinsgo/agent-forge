import { randomBytes } from "node:crypto";

/**
 * Sortable, collision-resistant ids: `<prefix>_<time36><random hex>`.
 * Time-prefixed so JSONL files and directory listings sort chronologically.
 */
export function newId(prefix: string): string {
  const time = Date.now().toString(36).padStart(9, "0");
  const rand = randomBytes(5).toString("hex");
  return `${prefix}_${time}${rand}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
