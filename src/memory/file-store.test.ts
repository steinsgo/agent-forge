import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureWorkspace, workspacePaths } from "../storage/workspace.js";
import { FileMemoryStore, MEMORY_FILE } from "./file-store.js";

const T0 = "2026-01-01T00:00:00.000Z";
const now = () => new Date(T0);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-memory-file-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function logLines(file: string): Promise<string[]> {
  return (await readFile(file, "utf8")).split("\n").filter(Boolean);
}

describe("FileMemoryStore", () => {
  it("persists an operation log that round-trips across instances", async () => {
    const paths = await ensureWorkspace(workspacePaths(dir));
    const a = new FileMemoryStore(paths.memoryDir, { now });
    expect(a.file).toBe(join(dir, ".forge", "memory", MEMORY_FILE));

    const tz = await a.add({
      text: "User's timezone is Europe/Berlin",
      kind: "preference",
      tags: ["tz"],
      importance: 4,
      source: { runId: "run_1", agent: "coder" },
    });
    const ci = await a.add({ text: "CI runs on GitHub Actions", scope: "project" });
    expect((await a.add({ text: "user's timezone is europe/berlin" })).action).toBe("updated");
    const scratch = await a.add({ text: "Scratch note to delete" });
    await a.update(ci.record.id, { importance: 5 });
    await a.delete(scratch.record.id);

    const ops = (await logLines(a.file)).map((l) => JSON.parse(l) as { op: string });
    expect(ops.map((o) => o.op)).toEqual(["put", "put", "put", "put", "put", "delete"]);

    const b = new FileMemoryStore(paths.memoryDir);
    expect(await b.list()).toEqual(await a.list());
    expect(await b.get(scratch.record.id)).toBeUndefined();
    expect(await b.get(ci.record.id)).toMatchObject({ scope: "project", importance: 5 });
    expect(await b.get(tz.record.id)).toMatchObject({ tags: ["tz"], source: { runId: "run_1", agent: "coder" } });
    expect((await b.search({ query: "timezone berlin" }))[0]?.record.id).toBe(tz.record.id);
  });

  it("does not touch the disk before the first write", async () => {
    const memDir = join(dir, "lazy");
    const store = new FileMemoryStore(memDir);
    expect(await store.list()).toEqual([]);
    expect(await store.search({ query: "anything" })).toEqual([]);
    expect(await store.delete("mem_nope")).toBe(false);
    await expect(stat(memDir)).rejects.toMatchObject({ code: "ENOENT" });
    await store.add({ text: "First write creates the directory" });
    expect(await logLines(store.file)).toHaveLength(1);
  });

  it("compacts to live records, keeping access stats", async () => {
    const store = new FileMemoryStore(dir, { now });
    const keep = await store.add({ text: "Use pnpm for installs" });
    const gone = await store.add({ text: "Obsolete fact about yarn" });
    await store.update(keep.record.id, { tags: ["tooling"] });
    await store.delete(gone.record.id);
    await store.search({ query: "pnpm" }); // access stats live in memory until compaction
    expect(await logLines(store.file)).toHaveLength(4);
    expect((await new FileMemoryStore(dir).get(keep.record.id))?.accessCount).toBe(0);

    await store.compact();
    const lines = await logLines(store.file);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      op: "put",
      record: { id: keep.record.id, tags: ["tooling"], accessCount: 1, lastAccessedAt: T0 },
    });
    expect((await readdir(dir)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(await new FileMemoryStore(dir).list()).toEqual(await store.list());

    await store.add({ text: "Another fact after compaction" });
    expect(await logLines(store.file)).toHaveLength(2);
    expect(await new FileMemoryStore(dir).list()).toHaveLength(2);
  });

  it("compacts an empty store to an empty log", async () => {
    const store = new FileMemoryStore(dir);
    const { record } = await store.add({ text: "short lived" });
    await store.delete(record.id);
    await store.compact();
    expect(await readFile(store.file, "utf8")).toBe("");
  });

  it("tolerates a torn last line and appends on a fresh line", async () => {
    const store = new FileMemoryStore(dir, { now });
    const first = await store.add({ text: "Survives the crash" });
    const torn = JSON.stringify({ op: "put", record: { ...first.record, id: "mem_torn", text: "half written" } });
    await appendFile(store.file, torn.slice(0, 40), "utf8"); // crash mid-write: no newline

    const reopened = new FileMemoryStore(dir, { now });
    expect((await reopened.list()).map((r) => r.id)).toEqual([first.record.id]);
    const second = await reopened.add({ text: "Written after the crash" });

    const again = new FileMemoryStore(dir);
    expect((await again.list()).map((r) => r.id).sort()).toEqual([first.record.id, second.record.id].sort());
  });

  it("skips corrupt and invalid entries, filling defaults for sparse records", async () => {
    const good = {
      id: "mem_good",
      scope: "project",
      kind: "fact",
      text: "Valid entry",
      tags: ["a"],
      importance: 4,
      createdAt: T0,
      updatedAt: T0,
      accessCount: 2,
    };
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, MEMORY_FILE),
      [
        "not json at all",
        "null",
        "[1,2]",
        JSON.stringify({ op: "put", record: { id: "mem_bad" } }),
        JSON.stringify({ op: "put", record: { ...good, id: "mem_badkind", kind: "weird" } }),
        JSON.stringify({ op: "put", record: { ...good, id: "mem_long", text: "x".repeat(5000) } }),
        JSON.stringify({ op: "explode", id: "mem_good" }),
        JSON.stringify({ op: "put", record: good }),
        JSON.stringify({ op: "put", record: { id: "mem_min", text: "Minimal record", createdAt: T0, extra: true } }),
        JSON.stringify({ op: "delete", id: 42 }),
        JSON.stringify({ op: "put", record: { ...good, id: "mem_deleted" } }),
        JSON.stringify({ op: "delete", id: "mem_deleted" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const store = new FileMemoryStore(dir);
    expect((await store.list()).map((r) => r.id).sort()).toEqual(["mem_good", "mem_min"]);
    expect(await store.get("mem_good")).toEqual(good);
    expect(await store.get("mem_min")).toEqual({
      id: "mem_min",
      scope: "global",
      kind: "note",
      text: "Minimal record",
      tags: [],
      importance: 3,
      createdAt: T0,
      updatedAt: T0,
      accessCount: 0,
    });
  });

  it("keeps the log in call order under concurrent writes", async () => {
    const store = new FileMemoryStore(dir);
    const added = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        store.add({ text: `Fact ${i}: the service port is p${1000 + i} and the owner is team${i}` }),
      ),
    );
    expect(added.every((r) => r.action === "created")).toBe(true);
    const { record } = await store.add({ text: "Counter value is v0" });
    await Promise.all([1, 2, 3, 4, 5].map((n) => store.update(record.id, { text: `Counter value is v${n}` })));

    const reopened = new FileMemoryStore(dir);
    expect(await reopened.list()).toHaveLength(26);
    expect((await reopened.get(record.id))?.text).toBe("Counter value is v5");
  });

  it("rolls back in-memory changes when a write fails, and recovers afterwards", async () => {
    const blocker = join(dir, "blocker");
    const memDir = join(blocker, "memory");
    const store = new FileMemoryStore(memDir);
    expect(await store.list()).toEqual([]); // loaded (nothing there yet)
    const kept = await store.add({ text: "Written before the failure" });

    await rm(blocker, { recursive: true });
    await writeFile(blocker, "a file where the directory should be", "utf8");
    await expect(store.add({ text: "Never persisted" })).rejects.toThrow();
    await expect(store.update(kept.record.id, { text: "Never updated" })).rejects.toThrow();
    await expect(store.delete(kept.record.id)).rejects.toThrow();
    expect((await store.list()).map((r) => r.text)).toEqual(["Written before the failure"]);

    await rm(blocker);
    const after = await store.add({ text: "Persisted after recovery" });
    expect((await new FileMemoryStore(memDir).list()).map((r) => r.id)).toEqual([after.record.id]);
  });

  it("retries loading after a failed load", async () => {
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const store = new FileMemoryStore(join(blocker, "memory"));
    await expect(store.list()).rejects.toMatchObject({ code: "ENOTDIR" });
    await rm(blocker);
    expect(await store.list()).toEqual([]);
  });
});
