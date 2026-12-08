import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, ValidationError } from "../core/errors.js";
import { artifactsDir } from "../orchestration/artifacts.js";
import { readJsonl } from "../storage/jsonl.js";
import type { RunSummary } from "../tracing/recorder.js";
import { resolvePaths, type Command } from "./commands.js";
import { assertRealDirs, writeFileAtomic } from "../storage/safe-write.js";

function parseAge(s: string): number {
  const m = /^(\d+)([dh])$/.exec(s.trim());
  if (!m) throw new ValidationError('--older-than must look like "30d" or "12h"');
  return Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000);
}

export const pruneCommand: Command = {
  usage: "prune --older-than 30d [--dry-run]",
  summary: "Delete old traces, their run-index entries, the files their workflows made and stale workflow checkpoints (the cost ledger is kept)",
  help: "Run it while no agents are running: the run index is rewritten.",
  options: { "older-than": { type: "string" }, "dry-run": { type: "boolean" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const age = args.values["older-than"];
    if (typeof age !== "string") throw new ValidationError("prune needs --older-than (e.g. 30d)");
    const cutoff = Date.now() - parseAge(age);
    const dry = Boolean(args.values["dry-run"]);
    const doomed = new Set<string>();
    let bytes = 0;
    for (const dir of [paths.tracesDir, join(paths.forgeDir, "checkpoints")]) {
      let names: string[] = [];
      try {
        // A folder that is a symlink (a repository can ship one) points outside the workspace: never delete through it.
        await assertRealDirs(paths.root, dir);
        names = await readdir(dir);
      } catch (err) {
        if (err instanceof ValidationError) io.err(`skipped: ${errorMessage(err)}`);
        continue;
      }
      for (const n of names) {
        const file = join(dir, n);
        const s = await stat(file);
        if (s.mtimeMs >= cutoff) continue;
        bytes += s.size;
        if (dir === paths.tracesDir && n.endsWith(".jsonl")) doomed.add(n.slice(0, -".jsonl".length));
        if (!dry) await rm(file, { force: true });
      }
    }
    // The files workflow steps made (.forge/artifacts/<traceId>/) go with their trace; a folder whose trace is
    // already gone goes once it is as old as the cutoff.
    let artifactFolders = 0;
    const artDir = artifactsDir(paths.forgeDir);
    let folders: string[] = [];
    try {
      await assertRealDirs(paths.root, artDir);
      folders = await readdir(artDir);
    } catch (err) {
      if (err instanceof ValidationError) io.err(`skipped: ${errorMessage(err)}`);
    }
    for (const n of folders) {
      const folder = join(artDir, n);
      const st = await lstat(folder).catch(() => undefined);
      if (!st) continue;
      const traceGone = doomed.has(n) || !(await lstat(join(paths.tracesDir, `${n}.jsonl`)).catch(() => undefined));
      if (!doomed.has(n) && !(traceGone && st.mtimeMs < cutoff)) continue;
      if (st.isDirectory()) {
        for (const f of await readdir(folder).catch(() => [] as string[])) bytes += (await lstat(join(folder, f)).catch(() => undefined))?.size ?? 0;
      }
      artifactFolders++;
      if (!dry) await rm(folder, { recursive: true, force: true });
    }
    const runs = await readJsonl<RunSummary>(paths.runsFile);
    const keep = runs.filter((r) => !doomed.has(r.traceId));
    if (!dry && keep.length !== runs.length) {
      await writeFileAtomic(paths.runsFile, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""));
    }
    io.out(
      `${dry ? "would remove" : "removed"} ${doomed.size} trace(s), ${runs.length - keep.length} run summaries${artifactFolders ? `, ${artifactFolders} trace file folder(s)` : ""}, ${(bytes / 1024).toFixed(0)} KiB (ledger kept)`,
    );
    return 0;
  },
};
