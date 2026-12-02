import { readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ValidationError } from "../core/errors.js";
import { readJsonl } from "../storage/jsonl.js";
import type { RunSummary } from "../tracing/recorder.js";
import { resolvePaths, type Command } from "./commands.js";

function parseAge(s: string): number {
  const m = /^(\d+)([dh])$/.exec(s.trim());
  if (!m) throw new ValidationError('--older-than must look like "30d" or "12h"');
  return Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000);
}

export const pruneCommand: Command = {
  usage: "prune --older-than 30d [--dry-run]",
  summary: "Delete old traces, their run-index entries and stale workflow checkpoints (the cost ledger is kept)",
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
        names = await readdir(dir);
      } catch {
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
    const runs = await readJsonl<RunSummary>(paths.runsFile);
    const keep = runs.filter((r) => !doomed.has(r.traceId));
    if (!dry && keep.length !== runs.length) {
      const tmp = `${paths.runsFile}.${process.pid}.tmp`;
      await writeFile(tmp, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""), "utf8");
      await rename(tmp, paths.runsFile);
    }
    io.out(`${dry ? "would remove" : "removed"} ${doomed.size} trace(s), ${runs.length - keep.length} run summaries, ${(bytes / 1024).toFixed(0)} KiB (ledger kept)`);
    return 0;
  },
};
