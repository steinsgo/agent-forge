import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendJsonl, appendJsonlSync, parseJsonl, readJsonl, readJsonlSync } from "./jsonl.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-jsonl-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("JSONL storage", () => {
  it("appends and reads records, creating parent directories", async () => {
    const file = join(dir, "a", "b", "log.jsonl");
    await appendJsonl(file, { n: 1 });
    await appendJsonl(file, [{ n: 2 }, { n: 3 }]);
    await appendJsonl(file, []);
    appendJsonlSync(file, { n: 4 });
    expect(await readJsonl(file)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
    expect(readJsonlSync(file)).toHaveLength(4);
  });

  it("treats a missing file as empty and skips corrupt lines", async () => {
    expect(await readJsonl(join(dir, "missing.jsonl"))).toEqual([]);
    expect(readJsonlSync(join(dir, "missing.jsonl"))).toEqual([]);
    expect(parseJsonl('{"ok":1}\nnot json\n\n  {"ok":2}  \n{"torn":')).toEqual([{ ok: 1 }, { ok: 2 }]);
  });

  it("does not glue the next record onto a torn last line (async and sync)", async () => {
    for (const append of [appendJsonl, async (f: string, r: unknown) => appendJsonlSync(f, r)]) {
      const file = join(dir, `torn-${Math.random()}.jsonl`);
      await writeFile(file, '{"costUsd":0.5}\n{"costUsd":0.2'); // crash mid-write
      await append(file, { costUsd: 0.7 });
      expect(await readJsonl(file)).toEqual([{ costUsd: 0.5 }, { costUsd: 0.7 }]);
      expect((await readFile(file, "utf8")).endsWith("\n")).toBe(true);
    }
  });
});
