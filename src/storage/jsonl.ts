import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Append-only JSON Lines storage. One JSON object per line; a torn last line
 * (crash mid-write) is skipped on read instead of failing the whole file,
 * and the next append starts on a fresh line so it is not glued to the torn one.
 */
export async function appendJsonl(file: string, records: unknown | unknown[]): Promise<void> {
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) return;
  await mkdir(dirname(file), { recursive: true });
  const lead = (await endsMidLine(file)) ? "\n" : "";
  await appendFile(file, lead + list.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

export function appendJsonlSync(file: string, records: unknown | unknown[]): void {
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0) return;
  mkdirSync(dirname(file), { recursive: true });
  const lead = endsMidLineSync(file) ? "\n" : "";
  appendFileSync(file, lead + list.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

/**
 * A file's first line, read in chunks: undefined while it has no newline yet (still being written),
 * null when it runs past `max` bytes.
 */
export async function readFirstLine(file: string, max = 1024 * 1024): Promise<string | null | undefined> {
  const fh = await open(file, "r");
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    for (let at = 0; at < max; ) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, at);
      if (!bytesRead) return undefined;
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        return Buffer.concat(chunks).toString("utf8");
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      at += bytesRead;
    }
    return null;
  } finally {
    await fh.close();
  }
}

/** The last `bytes` of a file as text (from the first full line within them), "" when it is empty or missing. */
export async function readTail(file: string, bytes = 64 * 1024): Promise<string> {
  let fh;
  try {
    fh = await open(file, "r");
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  } finally {
    await fh?.close();
  }
}

/** True when the file exists, is non-empty and its last byte is not a newline (a torn write). */
async function endsMidLine(file: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, "r");
    const { size } = await fh.stat();
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    await fh.read(buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  } finally {
    await fh?.close();
  }
}

function endsMidLineSync(file: string): boolean {
  if (!existsSync(file)) return false;
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    readSync(fd, buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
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
