import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../cli/main.js";
import type { Io } from "../cli/format.js";
import { EventBus } from "../core/events.js";
import { ensureWorkspace, workspacePaths } from "../storage/workspace.js";
import { TraceRecorder } from "./recorder.js";
import { skillUsage } from "./skill-usage.js";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-skill-usage-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-04T00:00:00.000Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

async function traces(): Promise<void> {
  const paths = await ensureWorkspace(workspacePaths(dir));
  const bus = new EventBus();
  const rec = new TraceRecorder(paths).attach(bus);
  const load = (traceId: string, skill: string, ts: string, level: 2 | 3 = 2, estTokens = 100) =>
    bus.emit({ type: "skill.load", skill, level, estTokens, ts, traceId, runId: `run_${traceId}`, ...(level === 3 ? { resource: "ref.md" } : {}) });
  load("trace_a", "pdf", daysAgo(1));
  load("trace_a", "pdf", daysAgo(1), 3, 40);
  load("trace_b", "pdf", daysAgo(2));
  load("trace_b", "commit-message", daysAgo(2), 2, 60);
  // In a recent file, but before the window: not counted.
  load("trace_b", "research-report", daysAgo(45));
  load("trace_old", "research-report", daysAgo(50));
  rec.detach();
  // A trace nobody wrote to within the window is not even read.
  const old = join(paths.tracesDir, "trace_old.jsonl");
  const t = new Date(NOW.getTime() - 50 * 86_400_000);
  await utimes(old, t, t);
  for (const id of ["trace_a", "trace_b"]) await utimes(join(paths.tracesDir, `${id}.jsonl`), NOW, NOW);
}

describe("skill usage", () => {
  it("counts loads and resource reads per skill in the window", async () => {
    await traces();
    const r = await skillUsage(workspacePaths(dir), { days: 30, now: NOW });
    expect(r).toMatchObject({ days: 30, traces: 2 });
    expect(r.skills).toEqual([
      { skill: "pdf", loads: 2, resourceReads: 1, tokens: 240, traces: 2, lastUsed: daysAgo(1) },
      { skill: "commit-message", loads: 1, resourceReads: 0, tokens: 60, traces: 1, lastUsed: daysAgo(2) },
    ]);
    // Over 60 days research-report has two loads (one in a file written long ago).
    expect((await skillUsage(workspacePaths(dir), { days: 60, now: NOW })).skills.map((s) => [s.skill, s.loads])).toEqual([["pdf", 2], ["research-report", 2], ["commit-message", 1]]);
    expect(await skillUsage(workspacePaths(join(dir, "empty")), { now: NOW })).toMatchObject({ traces: 0, skills: [] });
  });

  it("forge skills usage names enabled skills that were never loaded", async () => {
    await traces();
    // A project skill nobody loads: its index line is paid on every call.
    await mkdir(join(dir, ".forge", "skills", "never-used"), { recursive: true });
    await writeFile(join(dir, ".forge", "skills", "never-used", "SKILL.md"), "---\nname: never-used\ndescription: A skill nobody loads in these traces.\n---\nBody.\n");
    const out: string[] = [];
    const io: Io = { out: (s) => out.push(s), err: (s) => out.push(s), cwd: dir, env: {}, color: false };
    expect(await main(["skills", "usage", "--days", "3650", "--json"], io)).toBe(0);
    const r = JSON.parse(out.join("\n")) as { traces: number; skills: { skill: string }[]; unused: { skill: string; l1: number }[] };
    expect(r.skills.map((s) => s.skill)).toEqual(["pdf", "research-report", "commit-message"]);
    expect(r.unused.map((u) => u.skill)).toContain("never-used");
    expect(r.unused.find((u) => u.skill === "never-used")?.l1).toBeGreaterThan(0);
    out.length = 0;
    expect(await main(["skills", "usage", "--days", "3650"], io)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/pdf\s+(yes|no|removed)\s+\S+\s+2\s+1\s+240\s+2\s+\d{4}-\d\d-\d\d/);
    expect(text).toMatch(/never-used\s+yes\s+\S+\s+0\s+0\s+0\s+0\s+never/);
    expect(text).toMatch(/enabled skill\(s\) were never loaded; their index lines add ~[\d.k]+ tokens \(est\.\) to every model call/);
    out.length = 0;
    expect(await main(["skills", "usage", "--days", "0"], io)).toBe(1);
    expect(out.join("\n")).toContain("--days must be a positive number");
  });
});
