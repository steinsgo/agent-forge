import { open } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

/** Internal helpers (not part of the public API) shared by skill loading and resource reads. */

/** Collapse whitespace runs (incl. newlines) into single spaces. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Read at most `maxBytes` from the start of a file; also returns its full size. */
export async function readHead(path: string, maxBytes: number): Promise<{ buf: Buffer; size: number }> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const len = Math.max(0, Math.min(size, maxBytes));
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const { bytesRead } = await fh.read(buf, off, len - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return { buf: off < len ? buf.subarray(0, off) : buf, size };
  } finally {
    await fh.close();
  }
}

/** A NUL byte in the first 8000 bytes marks a file as binary (git's heuristic). */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** Decode UTF-8, dropping a trailing multi-byte sequence cut off by truncation. */
export function decodeUtf8Prefix(buf: Buffer, truncated: boolean): string {
  let end = buf.length;
  if (truncated && end > 0) {
    let i = end - 1;
    let continuation = 0;
    while (i >= 0 && continuation < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) {
      i--;
      continuation++;
    }
    if (i >= 0) {
      const lead = buf[i] ?? 0;
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (need > continuation + 1) end = i;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/** True when `child` is strictly inside directory `parent` (both absolute). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isErrno(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && codes.includes(code);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Like `Promise.all(items.map(fn))` with at most `limit` calls in flight (bounds open files). */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
