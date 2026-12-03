import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaccard } from "../core/bm25.js";
import { ValidationError } from "../core/errors.js";
import { FileMemoryStore } from "./file-store.js";
import { InMemoryStore, MEMORY_RANKING } from "./store.js";
import type { BaseMemoryStore } from "./store.js";
import { MAX_MEMORY_CHARS } from "./types.js";
import type { MemoryHit, MemoryKind } from "./types.js";

const DAY = 86_400_000;
const T0 = "2026-01-01T00:00:00.000Z";

function fakeClock() {
  let t = Date.parse(T0);
  return {
    now: () => new Date(t),
    advanceDays(days: number) {
      t += days * DAY;
    },
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-memory-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Factory = (now: () => Date) => BaseMemoryStore;
const factories: [string, Factory][] = [
  ["InMemoryStore", (now) => new InMemoryStore({ now })],
  ["FileMemoryStore", (now) => new FileMemoryStore(join(dir, "memory"), { now })],
];

describe.each(factories)("%s", (_name, make) => {
  let clock: ReturnType<typeof fakeClock>;
  let store: BaseMemoryStore;
  beforeEach(() => {
    clock = fakeClock();
    store = make(clock.now);
  });

  describe("add", () => {
    it("creates records with defaults", async () => {
      const { record, action } = await store.add({ text: "  User prefers dark mode \n" });
      expect(action).toBe("created");
      expect(record.id).toMatch(/^mem_/);
      expect(record).toEqual({
        id: record.id,
        scope: "global",
        kind: "note",
        text: "User prefers dark mode",
        tags: [],
        importance: 3,
        createdAt: T0,
        updatedAt: T0,
        accessCount: 0,
      });
      const full = await store.add({
        text: "Deploys need approval from the on-call engineer",
        scope: " project ",
        kind: "fact",
        tags: [" Ops ", "ops", "", "Release"],
        importance: 4,
        source: { runId: "run_1", agent: "coder" },
      });
      expect(full.record).toMatchObject({
        scope: "project",
        kind: "fact",
        tags: ["ops", "release"],
        importance: 4,
        source: { runId: "run_1", agent: "coder" },
      });
    });

    it("rejects invalid input and clamps importance", async () => {
      await expect(store.add({ text: "" })).rejects.toThrow(ValidationError);
      await expect(store.add({ text: "  \n\t " })).rejects.toThrow(/empty/);
      await expect(store.add({ text: "x".repeat(MAX_MEMORY_CHARS + 1) })).rejects.toThrow(/limit is 4000/);
      await expect(store.add({ text: "ok", kind: "secret" as MemoryKind })).rejects.toThrow(/kind/);
      await expect(store.add({ text: "ok", scope: "   " })).rejects.toThrow(/scope/);
      await expect(store.add({ text: "ok", importance: Number.NaN })).rejects.toThrow(/importance/);
      expect(await store.list()).toEqual([]);

      expect((await store.add({ text: "y".repeat(MAX_MEMORY_CHARS) })).action).toBe("created");
      expect((await store.add({ text: "alpha one", importance: 9 })).record.importance).toBe(5);
      expect((await store.add({ text: "beta two", importance: -2 })).record.importance).toBe(1);
      expect((await store.add({ text: "gamma three", importance: 3.6 })).record.importance).toBe(4);
    });

    it("merges an exact (normalized) duplicate in the same scope", async () => {
      const first = await store.add({
        text: "User prefers dark mode.",
        tags: ["ui"],
        importance: 2,
        source: { runId: "run_1", agent: "a" },
      });
      clock.advanceDays(1);
      const second = await store.add({ text: "  user prefers DARK   mode ", tags: ["Editor"], importance: 4 });
      expect(second.action).toBe("updated");
      expect(second.record).toMatchObject({
        id: first.record.id,
        text: "User prefers dark mode.", // exact duplicates keep the original wording
        tags: ["ui", "editor"],
        importance: 4,
        createdAt: T0,
        updatedAt: "2026-01-02T00:00:00.000Z",
        source: { runId: "run_1", agent: "a" },
      });
      // importance only ever goes up; an omitted importance keeps the current one
      expect((await store.add({ text: "User prefers dark mode", importance: 1 })).record.importance).toBe(4);
      expect((await store.add({ text: "USER PREFERS DARK MODE!" })).record.importance).toBe(4);
      expect(await store.list()).toHaveLength(1);

      // a merge adopts the new provenance only when the record had none
      await store.add({ text: "Prefers tabs over spaces" });
      const merged = await store.add({ text: "prefers tabs over spaces", source: { runId: "run_2" } });
      expect(merged).toMatchObject({ action: "updated", record: { source: { runId: "run_2" } } });
    });

    it("merges near-duplicates (Jaccard >= 0.85) with the newer wording, only within a scope", async () => {
      const a = "The staging database runs Postgres 16 on port 5433 behind pgbouncer";
      const b = "Staging database runs on Postgres 16, port 5433, behind pgbouncer";
      expect(jaccard(a, b)).toBeGreaterThanOrEqual(MEMORY_RANKING.dedupeJaccard);

      const first = await store.add({ text: a, kind: "fact" });
      const second = await store.add({ text: b });
      expect(second).toMatchObject({ action: "updated", record: { id: first.record.id, kind: "fact", text: b } });

      expect((await store.add({ text: a, scope: "project" })).action).toBe("created");
      expect((await store.add({ text: "The production database runs Postgres 15 on port 5432" })).action).toBe("created");
      // texts without searchable tokens only merge when they are exactly equal
      expect((await store.add({ text: "!!!" })).action).toBe("created");
      expect((await store.add({ text: "???" })).action).toBe("created");
      expect((await store.add({ text: "!!!" })).action).toBe("updated");
      expect(await store.list({ scope: "global" })).toHaveLength(4);
    });

    it("dedupes concurrent adds against each other", async () => {
      const results = await Promise.all([
        store.add({ text: "Use pnpm, not npm, in this repo" }),
        store.add({ text: "use pnpm, not npm, in this repo." }),
      ]);
      expect(results.map((r) => r.action).sort()).toEqual(["created", "updated"]);
      expect(await store.list()).toHaveLength(1);
    });
  });

  describe("update / delete / get / list", () => {
    it("patches fields, refreshes updatedAt and reindexes", async () => {
      const { record } = await store.add({ text: "Build uses webpack", tags: ["build"] });
      clock.advanceDays(2);
      const updated = await store.update(record.id, {
        text: "Build uses vite",
        tags: ["Tooling"],
        importance: 5,
        kind: "fact",
        scope: "project",
      });
      expect(updated).toMatchObject({
        id: record.id,
        text: "Build uses vite",
        tags: ["tooling"],
        importance: 5,
        kind: "fact",
        scope: "project",
        createdAt: T0,
        updatedAt: "2026-01-03T00:00:00.000Z",
      });
      expect(await store.search({ query: "webpack" })).toEqual([]);
      expect((await store.search({ query: "vite" }))[0]?.record.id).toBe(record.id);
      expect(await store.update("mem_missing", { text: "x" })).toBeUndefined();
      await expect(store.update(record.id, { text: " " })).rejects.toThrow(ValidationError);
      expect((await store.get(record.id))?.text).toBe("Build uses vite");
    });

    it("deletes records", async () => {
      const { record } = await store.add({ text: "Temporary note about kubernetes" });
      expect(await store.delete(record.id)).toBe(true);
      expect(await store.delete(record.id)).toBe(false);
      expect(await store.get(record.id)).toBeUndefined();
      expect(await store.search({ query: "kubernetes" })).toEqual([]);
      expect(await store.list()).toEqual([]);
    });

    it("lists newest first with scope / kind / limit filters", async () => {
      const a = await store.add({ text: "first memory alpha", kind: "fact" });
      clock.advanceDays(1);
      const b = await store.add({ text: "second memory bravo", scope: "project" });
      clock.advanceDays(1);
      const c = await store.add({ text: "third memory charlie", kind: "preference" });
      const ids = (records: { id: string }[]) => records.map((r) => r.id);
      expect(ids(await store.list())).toEqual([c.record.id, b.record.id, a.record.id]);
      expect(ids(await store.list({ scope: "global" }))).toEqual([c.record.id, a.record.id]);
      expect(ids(await store.list({ kind: "note" }))).toEqual([b.record.id]);
      expect(ids(await store.list({ limit: 2 }))).toEqual([c.record.id, b.record.id]);
      expect(await store.list({ limit: 0 })).toEqual([]);
    });

    it("hands out copies, never internal state", async () => {
      const { record } = await store.add({ text: "Copy safety check", tags: ["x"] });
      record.tags.push("mutated");
      record.text = "changed";
      const got = await store.get(record.id);
      expect(got).toMatchObject({ text: "Copy safety check", tags: ["x"] });
      if (got) got.tags.push("again");
      const [hit] = await store.search({ query: "copy safety" });
      expect(hit?.record.tags).toEqual(["x"]);
    });
  });

  describe("search", () => {
    const scopesOf = (hits: MemoryHit[]) => hits.map((h) => h.record.scope).sort();

    it("filters by scopes, kinds and tags and also matches tags", async () => {
      await store.add({ text: "Deploy with the blue green strategy", kind: "fact", tags: ["ops"] });
      await store.add({ text: "Deploy checklist for the coder agent", scope: "agent:coder", tags: ["checklist"] });
      await store.add({ text: "Deploy credentials live in the vault", scope: "agent:reviewer", kind: "fact" });

      expect(scopesOf(await store.search({ query: "deploy" }))).toEqual(["agent:coder", "agent:reviewer", "global"]);
      expect(scopesOf(await store.search({ query: "deploy", scopes: ["global", "agent:coder"] }))).toEqual([
        "agent:coder",
        "global",
      ]);
      expect(await store.search({ query: "deploy", scopes: [] })).toEqual([]);
      expect(scopesOf(await store.search({ query: "deploy", kinds: ["fact"] }))).toEqual(["agent:reviewer", "global"]);
      expect(scopesOf(await store.search({ query: "deploy", tags: ["OPS", "checklist"] }))).toEqual([
        "agent:coder",
        "global",
      ]);
      expect(scopesOf(await store.search({ query: "ops" }))).toEqual(["global"]); // tag-only match
      expect(await store.search({ query: "deploy", k: 2 })).toHaveLength(2);
      expect(await store.search({ query: "deploy", k: 0 })).toEqual([]);
      expect(await store.search({ query: "the and of" })).toEqual([]); // stopwords only
      expect(await store.search({ query: "zebra" })).toEqual([]);
    });

    it("weights importance when relevance is equal", async () => {
      const low = await store.add({ text: "deploy target is staging cluster alpha", importance: 1 });
      const high = await store.add({ text: "deploy target is staging cluster bravo", importance: 5 });
      const mid = await store.add({ text: "deploy target is staging cluster charlie" });
      const hits = await store.search({ query: "deploy staging" });
      expect(hits.map((h) => h.record.id)).toEqual([high.record.id, mid.record.id, low.record.id]);
      const [h, m, l] = hits.map((x) => x.score);
      expect((h ?? 0) / (m ?? 1)).toBeCloseTo(1 + 2 * MEMORY_RANKING.importanceStep, 9);
      expect((l ?? 0) / (m ?? 1)).toBeCloseTo(1 - 2 * MEMORY_RANKING.importanceStep, 9);
    });

    it("decays with age (half-life 30 days) down to the floor", async () => {
      const old = await store.add({ text: "release notes live in the wiki alpha" });
      clock.advanceDays(30);
      const mid = await store.add({ text: "release notes live in the wiki bravo" });
      clock.advanceDays(30);
      const fresh = await store.add({ text: "release notes live in the wiki charlie" });
      const hits = await store.search({ query: "release notes wiki" });
      expect(hits.map((h) => h.record.id)).toEqual([fresh.record.id, mid.record.id, old.record.id]);
      const [f, m, o] = hits.map((x) => x.score);
      expect((m ?? 0) / (f ?? 1)).toBeCloseTo(0.5, 9);
      expect((o ?? 0) / (f ?? 1)).toBeCloseTo(MEMORY_RANKING.recencyFloor, 9); // 0.25 floored to 0.3

      // re-adding a duplicate refreshes its age
      clock.advanceDays(1);
      await store.add({ text: "Release notes live in the wiki alpha." });
      expect((await store.search({ query: "release notes wiki" }))[0]?.record.id).toBe(old.record.id);
    });

    it("keeps old but clearly relevant memories retrievable, and applies minScore", async () => {
      const old = await store.add({ text: "postgres connection pool size is 20" });
      clock.advanceDays(365);
      const fresh = await store.add({ text: "postgres runs in docker locally" });
      const hits = await store.search({ query: "postgres pool size" });
      expect(hits.map((h) => h.record.id)).toEqual([old.record.id, fresh.record.id]);
      const threshold = ((hits[0]?.score ?? 0) + (hits[1]?.score ?? 0)) / 2;
      const strong = await store.search({ query: "postgres pool size", minScore: threshold });
      expect(strong.map((h) => h.record.id)).toEqual([old.record.id]);
    });

    it("bumps access stats of returned hits only", async () => {
      const a = await store.add({ text: "alpha topic one" });
      const b = await store.add({ text: "beta topic two" });
      clock.advanceDays(1);
      const [hit] = await store.search({ query: "alpha" });
      expect(hit?.record).toMatchObject({ id: a.record.id, accessCount: 1, lastAccessedAt: "2026-01-02T00:00:00.000Z" });
      await store.search({ query: "alpha" });
      expect((await store.get(a.record.id))?.accessCount).toBe(2);
      expect((await store.get(b.record.id))?.accessCount).toBe(0);
      expect((await store.get(a.record.id))?.updatedAt).toBe(T0); // access is not an update
    });
  });
});

describe("reproducible ids", () => {
  it("names new memories with an injected id generator (a duplicate keeps its id)", async () => {
    let n = 0;
    const store = new InMemoryStore({ newId: () => `mem_fixed${++n}`, now: () => new Date("2026-12-01T00:00:00.000Z") });
    const a = await store.add({ text: "We deploy on Fridays", scope: "project" });
    const b = await store.add({ text: "Refunds within 30 days", scope: "project" });
    const again = await store.add({ text: "We deploy on Fridays", scope: "project" });
    expect([a.record.id, b.record.id, again.record.id]).toEqual(["mem_fixed1", "mem_fixed2", "mem_fixed1"]);
    expect(a.record.createdAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("refuses an id the generator gives twice instead of overwriting a memory (a sequence restarted in a new session)", async () => {
    const session = (n = 0) => new FileMemoryStore(join(dir, "memory"), { newId: () => `mem_fixed${++n}` });
    const first = session();
    await first.add({ text: "We deploy on Fridays", scope: "project" });
    await first.add({ text: "Refunds within 30 days", scope: "project" });
    const second = session();
    await expect(second.add({ text: "The staging DB is read-only", scope: "project" })).rejects.toThrow('memory id "mem_fixed1" is already used');
    const texts = (await session().list()).map((m) => m.text).sort();
    expect(texts).toEqual(["Refunds within 30 days", "We deploy on Fridays"]);
  });
});
