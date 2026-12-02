import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJsonl } from "../storage/jsonl.js";
import { reviveRecord } from "./normalize.js";
import { BaseMemoryStore } from "./store.js";
import type { MemoryOp, MemoryStoreOptions } from "./store.js";
import type { MemoryRecord } from "./types.js";

export const MEMORY_FILE = "memories.jsonl";

/**
 * Memory persisted as an append-only operation log, `<dir>/memories.jsonl`
 * (typically `workspacePaths().memoryDir`): `{"op":"put","record":…}` and
 * `{"op":"delete","id":…}` lines folded on (lazy, one-time) load. Corrupt or
 * torn lines are skipped. Writes are queued so the log keeps mutation order;
 * `compact()` rewrites the log with only the live records (and their access
 * stats) through write-to-temp + rename.
 *
 * Single writer per file: other instances only see changes after re-opening.
 */
export class FileMemoryStore extends BaseMemoryStore {
  readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  /** The log ends in a torn line: the next append must start on a fresh line. */
  private needsNewline = false;

  constructor(
    readonly dir: string,
    opts: MemoryStoreOptions = {},
  ) {
    super(opts);
    this.file = join(dir, MEMORY_FILE);
  }

  protected override async loadRecords(): Promise<MemoryRecord[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    this.needsNewline = text.length > 0 && !text.endsWith("\n");
    const live = new Map<string, MemoryRecord>();
    for (const entry of parseJsonl<unknown>(text)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { op, record, id } = entry as Record<string, unknown>;
      if (op === "put") {
        const revived = reviveRecord(record);
        if (revived) live.set(revived.id, revived);
      } else if (op === "delete" && typeof id === "string") {
        live.delete(id);
      }
    }
    return [...live.values()];
  }

  protected override persist(op: MemoryOp): Promise<void> {
    const line = JSON.stringify(op) + "\n"; // snapshot now, not when the queue gets to it
    return this.enqueue(async () => {
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.file, this.needsNewline ? "\n" + line : line, "utf8");
      this.needsNewline = false;
    });
  }

  /** Rewrite the log with only the live records, including in-memory access stats. */
  async compact(): Promise<void> {
    await this.ensureLoaded();
    await this.enqueue(async () => {
      const lines = [...this.records.values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map((record) => JSON.stringify({ op: "put", record } satisfies MemoryOp) + "\n");
      await mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, lines.join(""), "utf8");
        await rename(tmp, this.file);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      this.needsNewline = false;
    });
  }

  /** Run file writes one at a time, in call order; a failed write does not block later ones. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
