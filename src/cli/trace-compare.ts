import type { ForgeEvent } from "../core/events.js";
import { compareRuns, diffHunks, type ComparedOutputSide, type ComparedRun } from "../orchestration/compare.js";
import { formatUsd } from "../pricing/models.js";
import { printJson } from "./commands.js";
import { style, truncate, type Io } from "./format.js";
import { terminalSafe } from "./session.js";

/**
 * `forge trace <id> --compare <id>`: two runs of a workflow ({@link compareRuns}), A the earlier, B the
 * later — how each ended, its cost, the steps whose model or effort differ and each declared output: text
 * as a line difference (hunks with two lines around each change), images as the files each run has.
 */
export function compareTraces(io: Io, a: { traceId: string; events: readonly ForgeEvent[] }, b: { traceId: string; events: readonly ForgeEvent[] }, json: boolean): number {
  const c = compareRuns(a, b);
  if (json) {
    printJson(io, { ...c, ...(c.settingsDiffer ? {} : { settingsNotRecorded: true }) });
    return 0;
  }
  const who = (s: ComparedRun, name: string) =>
    `${style(io, "bold", name)} ${s.traceId} · ${s.startedAt.slice(0, 16).replace("T", " ")} · ${s.status} · ${formatUsd(s.costUsd)}${s.simulated ? " simulated" : ""}${s.rerunOf ? ` · re-run of ${s.rerunOf}` : ""}`;
  io.out(style(io, "bold", c.a.workflow === c.b.workflow ? `compare two runs of ${c.a.workflow}` : `compare runs of ${c.a.workflow} and ${c.b.workflow} (outputs matched by label)`));
  io.out(`  ${who(c.a, "A")}`);
  io.out(`  ${who(c.b, "B")}`);
  if (c.a.task !== c.b.task) io.out(style(io, "gray", `  tasks: ${terminalSafe(truncate(c.a.task, 70))} → ${terminalSafe(truncate(c.b.task, 70))}`));
  else io.out(style(io, "gray", `  task: ${terminalSafe(truncate(c.a.task, 100))}`));
  if (!c.settingsDiffer) io.out(style(io, "gray", "  step settings: not recorded in both runs (a run started before forge recorded them): not compared"));
  else io.out(c.settingsDiffer.length ? `  settings that differ: ${c.settingsDiffer.join("; ")}` : style(io, "gray", "  every step ran with the same model and effort settings"));
  for (const r of c.outputs) {
    const state = (name: string, x: ComparedOutputSide | null) => (!x ? `${name}: not declared` : x.status === "final" ? "" : `${name}: ${x.status}${x.reason ? ` — ${x.reason}` : ""}`);
    const notes = [state("A", r.a), state("B", r.b)].filter(Boolean);
    let head: string;
    if (r.a && r.b && r.a.type !== r.b.type) head = `one run has a stand-in of another kind (A: ${r.a.type}, B: ${r.b.type})`;
    else if (r.type === "image") head = r.same ? `the same images${r.reused ? ` (${r.reused}: not run again)` : ""}` : `${r.a?.images?.join(", ") || "no image"} → ${r.b?.images?.join(", ") || "no image"}`;
    else if (r.same) head = `same text${r.reused ? ` (${r.reused}: not run again)` : ""}`;
    else if (r.diff) head = `${r.diff.filter((d) => d.op === "+").length} lines added, ${r.diff.filter((d) => d.op === "-").length} removed`;
    else head = "not in both runs";
    io.out("");
    io.out(`${style(io, "bold", `── ${terminalSafe(r.label)}`)} (${r.type}): ${head}`);
    for (const n of notes) io.out(style(io, "yellow", `  ${terminalSafe(n)}`));
    for (const d of r.diff ? diffHunks(r.diff) : []) {
      if (!d) io.out(style(io, "gray", "  …"));
      else io.out(d.op === "+" ? style(io, "green", `+ ${terminalSafe(d.line)}`) : d.op === "-" ? style(io, "red", `- ${terminalSafe(d.line)}`) : `  ${terminalSafe(d.line)}`);
    }
  }
  return 0;
}
