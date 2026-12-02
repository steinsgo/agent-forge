import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Append-only JSON Lines storage. One JSON object per line; a torn last line
 * (crash mid-write) is skipped on read instead of failing the whole file.
 */
export async function appendJsonl(file: string, records: unknown | unknown[]): Promise<void> {
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, list.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

export function appendJsonlSync(file: string, records: unknown | unknown[]): void {
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

export function parseJsonl<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // torn or corrupt line — skip
    }
  }
  return out;
}

export async function readJsonl<T>(file: string): Promise<T[]> {
  try {
    return parseJsonl<T>(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function readJsonlSync<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return parseJsonl<T>(readFileSync(file, "utf8"));
}
