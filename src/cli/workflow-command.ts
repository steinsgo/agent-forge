import { access, constants, lstat, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describeFileError } from "../storage/workspace.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import { Forge, type ForgeOptions } from "../forge.js";
import { fileArtifactStore } from "../orchestration/artifacts.js";
import { checkpointPath, fileCheckpoint, listCheckpoints } from "../orchestration/checkpoint.js";
import { applyNodeSettings, checkNodeSettings, parseNodeSettings, resolveNodeSettings, type ResolvedNodeSettings } from "../orchestration/node-settings.js";
import type { ResolvedOutput } from "../orchestration/workflow.js";
import { buildWorkflow, loadWorkflowFiles, type WorkflowFile } from "../orchestration/workflow-file.js";
import { checkEditsRestorable, checkSettingsRun, EDIT_MAX, givenAgain, givenStillFits, latestFinishedRun, parseGiven, parseStepNotes, planEdits, progressWorthKeeping, recordedOutputs, recordedWorkflowRun, rerunCheckpoint, stepsReused, stepsRunning, type RecordedWorkflowRun } from "../orchestration/rerun.js";
import { readTrace } from "../tracing/recorder.js";
import { requirePngDrawer } from "../orchestration/png.js";
import { outputFileName, printOutputs, saveOutputs } from "./trace-outputs.js";
import { parseProviderFlags, providerOptions } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, printWarnings, printWorkspaceWarnings, terminalSafe } from "./session.js";
import { formatUsd } from "../pricing/models.js";
import { initTeamHint, printJson, resolvePaths, type Command } from "./commands.js";
import { formatDuration, simulatedNote, style, table, truncate, type Io } from "./format.js";
import type { CommandArgs } from "./commands.js";

export const workflowCommand: Command = {
  usage:
    'workflow [list|show <name>|run <name> "<task>" | run <name> --tasks <file>] [--save <dir> [--force] [--png]] [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode] [--concurrency N] [--resume | --rerun <step> | --edit <step>=@<file> [--trace <id>]] [--given <step>=@<file>] [--note <step>=<text>] [--node-model <node>=<model>] [--node-effort <node>=<level>] [--yes]',
  summary: "Run declarative multi-agent workflows from .forge/workflows/*.yaml",
  help:
    "Nodes reference agents from .forge/agents (or the built-in assistant). Prompts may use {{task}} and {{<node id>}}.\n" +
    "Progress is checkpointed per (workflow, task), also for runs started from the dashboard; --resume re-uses nodes that\n" +
    "already succeeded and runs only the rest. `list` shows runs that stopped part-way. A step that failed with a temporary\n" +
    "error on the model API's side (an agent CLI's broken-off stream, overload, a 5xx) is marked so: resuming usually works.\n" +
    "A workflow that declares outputs: prints their text (stdout) and where its images are (.forge/artifacts/<trace>/, stderr);\n" +
    "when a declared step fails, the result that stands in for it is printed and marked partial.\n" +
    "--node-model implement=codex:gpt-5.5 / --node-effort implement=max set one node's model or effort for this run only\n" +
    "(repeatable; the YAML and agent files stay as they are). --resume goes on with the settings the run started with.\n" +
    "--rerun cover runs that step of the last finished run of this task again, and the steps after it; every other step's\n" +
    "result (text and images) is reused from that run's trace (--trace <id> picks another run; the task may then be left out).\n" +
    "--note cover='a darker background' adds a note to that step's prompt for this run only (repeatable).\n" +
    "--edit review=@post.md gives an agent step of that finished run your own text instead (`step=text` inline, or\n" +
    "@file): it keeps that text, the steps after it run again (a cover or cards re-rendered from it), the rest is reused.\n" +
    "--given draft=@my-draft.md starts a new run with your own text for that agent step: it does not run, the rest\n" +
    "works from your text (the editor edits it, the cover and cards are drawn from it).\n" +
    "--tasks week.txt runs the workflow on each line of the file (# comments and blank lines skipped), one run after\n" +
    "another, each with its own trace; the other flags apply to every run; a summary at the end, exit 1 if any failed.\n" +
    "--save <dir> writes the declared outputs into a new or empty folder (--force: into one with files), one\n" +
    "subfolder per task with --tasks (01 <task>/), as forge trace --save does; --png adds a PNG of each SVG, drawn\n" +
    "at its size by Chrome, Chromium or Edge (found before anything runs; FORGE_CHROME_BIN picks one).",
  options: {
    ...providerOptions,
    concurrency: { type: "string" },
    resume: { type: "boolean" },
    rerun: { type: "string", multiple: true },
    trace: { type: "string" },
    note: { type: "string", multiple: true },
    edit: { type: "string", multiple: true },
    given: { type: "string", multiple: true },
    yes: { type: "boolean", short: "y" },
    tasks: { type: "string" },
    save: { type: "string" },
    force: { type: "boolean" },
    png: { type: "boolean" },
    "node-model": { type: "string", multiple: true },
    "node-effort": { type: "string", multiple: true },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const [action = "list", name, ...taskParts] = args.positionals;
    const { workflows, errors } = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
    for (const e of errors) {
      const d = describeFileError(paths.root, e.file, e.message);
      io.err(`warning: ${d.file}: ${d.message}`);
    }

    if (action === "list") {
      if (args.values["json"]) printJson(io, workflows);
      else if (workflows.length === 0) io.out(`No workflows yet. ${initTeamHint(paths, io)} adds one to start from (.forge/workflows/report.yaml: research, critique, write).`);
      else {
        io.out(table(["name", "nodes", "description"], workflows.map((w) => [w.name, String(w.nodes.length), truncate(w.description ?? "", 60)])));
        // Runs that stopped part-way (also ones started from the dashboard): resume them instead of starting over.
        const saved = (await listCheckpoints(paths.forgeDir)).filter((c) => workflows.some((w) => w.name === c.workflow && w.nodes.some((n) => c.nodes[n.id]?.status !== "ok")));
        if (saved.length) {
          io.out("\nStopped part-way (forge workflow run <name> \"<the same task>\" --resume runs only what did not finish):");
          for (const c of saved.slice(0, 10)) {
            const def = workflows.find((w) => w.name === c.workflow);
            const steps = (def?.nodes ?? []).map((n) => {
              const r = c.nodes[n.id];
              return `${n.id} ${r?.status === "ok" ? "done" : r?.status === "error" ? (r.errorCode === "backend_transient" ? "failed (temporary API error)" : "failed") : r?.status === "skipped" ? "skipped" : "not run"}`;
            });
            io.out(`  ${c.workflow}  ${JSON.stringify(truncate(c.task, 70))}  ${steps.join(" · ")}  (${c.savedAt.slice(0, 16).replace("T", " ")})`);
          }
        }
      }
      return errors.length ? 1 : 0;
    }

    const def = workflows.find((w) => w.name === name);
    if (!def) throw new ValidationError(`unknown workflow "${name ?? ""}"`);
    // --save <dir>: the run's outputs into a folder, as forge trace --save writes them; checked before anything runs.
    const saveDir = action === "run" ? await saveTarget(args, io) : undefined;
    // --png: a PNG next to each SVG saved — the browser that draws them found before anything runs too.
    if (args.values["png"] && saveDir === undefined) throw new ValidationError("--png goes with --save: a PNG next to each SVG saved");
    const png = saveDir !== undefined && args.values["png"] ? await requirePngDrawer(io.env) : undefined;
    // --tasks <file>: the workflow on each task of a file, each a run of its own.
    if (action === "run" && args.values["tasks"] !== undefined) return runTaskList(args, io, def, taskParts);
    const opts: ForgeOptions = { root: paths.root, ...parseProviderFlags(args.values, io.env), cliEnv: io.env };
    // Workflows run unattended: side-effecting tools need --yes, otherwise they are denied.
    if (args.values["yes"]) opts.approve = cliApprover({ yes: true, err: io.err });
    // Untrusted MCP configs start only with --yes (or after `forge mcp trust`).
    opts.trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), err: io.err });
    const forge = await Forge.open(opts);
    printWorkspaceWarnings(forge, io.err);
    printWarnings(forge, io.err);
    try {
      // Model settings per node for this run: --node-model <node>=<model>, --node-effort <node>=<level>.
      const overrides = parseNodeSettings(nodeSettingFlags(args), def.name, def.nodes);
      // --rerun <step>: that step and the ones after it run again; the rest comes from the recorded run.
      const rerunAsked = ((args.values["rerun"] as string[] | undefined) ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
      // --edit / --given <step>=@file (or =text): a step's text written by hand.
      const textPairs = async (flag: "edit" | "given") => {
        const out: [string, string][] = [];
        for (const pair of (args.values[flag] as string[] | undefined) ?? []) {
          const eq = pair.indexOf("=");
          if (eq <= 0) throw new ValidationError(`--${flag} takes <step>=<text> or <step>=@<file>, e.g. --${flag} ${flag === "edit" ? "review=@post.md" : "draft=@my-draft.md"}`);
          const step = pair.slice(0, eq).trim();
          let text = pair.slice(eq + 1);
          if (text.startsWith("@")) {
            const file = resolve(io.cwd, text.slice(1));
            const st = await stat(file).catch(() => undefined);
            if (!st?.isFile()) throw new ValidationError(`--${flag} ${step}: no such file: ${text.slice(1)}`);
            if (st.size > EDIT_MAX * 4) throw new ValidationError(`--${flag} ${step}: ${text.slice(1)} is too large for a step's text`);
            text = await readFile(file, "utf8");
          }
          out.push([step, text]);
        }
        return out;
      };
      // --edit: that agent step of a finished run keeps your text; the steps after it run again.
      const editPairs = await textPairs("edit");
      // --given: a new run in which that agent step does not run; its output is your text.
      const givenPairs = await textPairs("given");
      const rerunning = rerunAsked.length > 0 || editPairs.length > 0;
      if (args.values["trace"] !== undefined && !rerunning) throw new ValidationError("--trace picks the run --rerun or --edit starts from");
      if (rerunning && args.values["resume"]) throw new ValidationError("--rerun / --edit and --resume exclude each other: --resume finishes a run that stopped, --rerun and --edit start from a finished one");
      if (givenPairs.length && (rerunning || args.values["resume"])) throw new ValidationError("--given is for a new run (in a re-run, --edit gives a step your text)");
      let given = parseGiven(givenPairs.length ? Object.fromEntries(givenPairs) : undefined, def.nodes);
      let task = taskParts.join(" ").trim();
      let recorded: RecordedWorkflowRun | undefined;
      let rerunTrace: string | undefined;
      let again: string[] = [];
      let edits: Record<string, string> = {};
      if (action === "run" && rerunning) {
        ({ edits, again } = planEdits(editPairs.length ? Object.fromEntries(editPairs) : undefined, def.nodes, rerunAsked));
        // The newest run of this task that finished (or the one --trace names).
        const latest = args.values["trace"] === undefined && task ? await latestFinishedRun(paths, def.name, task) : undefined;
        rerunTrace = (args.values["trace"] as string | undefined) ?? latest?.traceId;
        if (!rerunTrace) throw new ValidationError(task ? `no finished run of ${def.name} with this task (run it first, or pick one with --trace <id>)` : `${rerunAsked.length ? "--rerun" : "--edit"} needs the task of the run, or --trace <id>`);
        recorded = latest?.recorded ?? recordedWorkflowRun(await readTrace(paths, rerunTrace));
        if (!recorded || recorded.workflow !== def.name) throw new ValidationError(`trace ${rerunTrace} is not a run of workflow ${def.name}`);
        if (task && recorded.task !== task) throw new ValidationError(`trace ${rerunTrace} ran another task: leave the task out to use its own`);
        if (!recorded.ended) throw new ValidationError(`the run in trace ${rerunTrace} has not finished (or its process stopped without a word): --resume goes on from its saved progress`);
        checkEditsRestorable(edits, def.nodes, recorded);
        task = recorded.task;
        // Another run of this task stopped part-way: re-running would replace its saved progress. The run being
        // re-run may own that progress itself (a failed run whose text is fixed by hand): it is replaced then.
        const cp = fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task });
        if (progressWorthKeeping(await cp.load(), await cp.loadGiven(), await cp.loadNotes()) && (await cp.loadTraceId()) !== rerunTrace) {
          throw new ValidationError(`a run of ${def.name} with this task stopped part-way and its progress is saved: finish it first (--resume), then re-run steps`);
        }
        // Text the run was given by hand stays given for steps that run again only because of what came before.
        given = givenAgain(recorded, rerunAsked);
      }
      const notePairs = ((args.values["note"] as string[] | undefined) ?? []).map((pair) => {
        const eq = pair.indexOf("=");
        if (eq <= 0) throw new ValidationError(`--note takes <step>=<text>, e.g. --note cover='a darker background'`);
        return [pair.slice(0, eq).trim(), pair.slice(eq + 1)] as const;
      });
      if (notePairs.length && args.values["resume"]) throw new ValidationError("--note is for a new run or --rerun (a resumed run keeps the notes its run started with)");
      const agentSteps = new Set(def.nodes.filter((n) => n.agent).map((n) => n.id));
      // A resume adds again the notes its run started with (they are saved with its progress).
      const savedNotes = args.values["resume"] && task ? await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).loadNotes() : undefined;
      // …and the text it was given for steps (those steps still do not run), where the workflow still has them.
      if (args.values["resume"] && task) {
        const fits = givenStillFits(await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).loadGiven(), def.nodes);
        if (fits.dropped.length) io.err(`warning: the text saved for ${fits.dropped.join(", ")} is not given again: ${fits.dropped.length === 1 ? "that step is" : "those steps are"} no longer an agent step of ${def.name}`);
        given = fits.given;
      }
      // The steps that run: what is set for the others would not be used, yet would be recorded as set.
      const savedNodes = args.values["resume"] && task ? await fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task }).load() : undefined;
      const running = stepsRunning(def.nodes, recorded ? { recorded, again } : savedNodes ? { saved: savedNodes } : {}, given, Object.keys(edits));
      const notes = savedNotes ?? parseStepNotes(Object.fromEntries(notePairs), running, agentSteps);
      checkSettingsRun(overrides, running);
      const checkpointFile = action === "run" && task ? checkpointPath(paths.forgeDir, def.name, task) : undefined;
      // A resume goes on with the settings the run started with (an agent file edited since does not change them).
      const saved = recorded ? recorded.settings : checkpointFile && args.values["resume"] ? await fileCheckpoint(checkpointFile, { workflow: def.name, task }).loadSettings() : undefined;
      const settings = resolveNodeSettings(def.nodes, (a) => forge.agentSettings(a), overrides, saved);
      const problems = checkNodeSettings(settings, (m) => forge.describeModel(m));
      if (problems.length) throw new ValidationError(`model settings: ${problems.join("; ")}`);
      const wf = buildWorkflow(def, (agentName, nodeId) => applyNodeSettings(forge.agent(agentName), settings[nodeId]));
      if (action === "show") {
        if (args.values["json"]) printJson(io, { ...def, layers: wf.layers, settings });
        else {
          io.out(style(io, "bold", `${def.name}${def.description ? ` — ${def.description}` : ""}`));
          wf.layers.forEach((layer, i) =>
            io.out(
              `  step ${i + 1}: ${layer
                .map((id) => {
                  const n = def.nodes.find((x) => x.id === id);
                  return `${id} (${n?.render ? (n.render.template === "cards" ? "renders text cards" : `renders a ${n.render.template}`) : n?.attach ? `attaches ${n.attach.length === 1 ? "1 file" : `${n.attach.length} files`}` : `${n?.agent} · ${describeSettings(settings[id])}`})`;
                })
                .join(" ∥ ")}`,
            ),
          );
          if (wf.outputs.length) io.out(`  outputs: ${wf.outputs.map((o) => `${o.label ? `${o.label} ← ` : ""}${o.node}${o.type === "image" ? " (image)" : ""}`).join(" · ")}`);
        }
        return 0;
      }
      if (action !== "run") throw new ValidationError(`unknown workflow action "${action}"`);
      if (!task) throw new ValidationError('workflow run needs a task, e.g. forge workflow run report "Q3 churn"');
      if (saveDir && !def.outputs?.length) throw new ValidationError(`--save writes a run's declared outputs, and ${def.name} declares none (add outputs: to the workflow)`);
      const concurrency = Number(args.values["concurrency"] ?? def.concurrency ?? 4);
      if (!Number.isInteger(concurrency) || concurrency < 1) throw new ValidationError("--concurrency must be a positive integer");
      // The run's trace is chosen now: it is saved with the progress (a later --edit of this run may replace it).
      const traceId = newId("trace");
      const saving = fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task, settings, traceId, ...(Object.keys(notes).length ? { notes } : {}), ...(Object.keys(given).length ? { given } : {}) });
      if (!args.values["resume"]) await saving.clear();
      // A re-run starts from the recorded steps that stay; it saves its own progress like any run.
      const checkpoint = recorded ? rerunCheckpoint(recorded, again, saving, edits) : saving;
      const edited = Object.keys(edits);
      if (recorded && rerunTrace) {
        const reused = stepsReused(def.nodes, recorded, again).filter((id) => !edited.includes(id));
        const running = def.nodes.filter((n) => !reused.includes(n.id) && !edited.includes(n.id) && given[n.id] === undefined).map((n) => n.id);
        io.err(`${running.length ? `running again: ${running.join(", ")}` : "nothing runs again"}${edited.length ? ` (edited: ${edited.join(", ")})` : ""}${reused.length ? ` (reusing ${reused.join(", ")} from ${rerunTrace})` : ""}`);
      }
      if (Object.keys(given).length) io.err(`given by hand: ${Object.keys(given).join(", ")} (${Object.keys(given).length === 1 ? "it does" : "they do"} not run)`);
      const changed = Object.entries(settings).filter(([, s]) => s.overridden?.length);
      if (changed.length) io.err(`for this run: ${changed.map(([id, s]) => `${id} → ${describeSettings(s)}`).join(", ")}`);
      const r = await wf.run(forge.runtime, task, {
        traceId,
        concurrency,
        checkpoint,
        nodeSettings: settings,
        artifacts: fileArtifactStore({ root: paths.root, forgeDir: paths.forgeDir }),
        ...(Object.keys(notes).length ? { notes } : {}),
        ...(Object.keys(given).length ? { given } : {}),
        ...(recorded && rerunTrace ? { rerunOf: { traceId: rerunTrace, steps: rerunAsked, ...(edited.length ? { edited } : {}) } } : {}),
      });
      if (r.status === "ok") await saving.clear();
      else {
        // A step that failed on the model API's side (an agent CLI's broken-off stream, overload, a 5xx) is worth running again.
        const transient = Object.entries(r.nodes).filter(([, n]) => n.status === "error" && n.errorCode === "backend_transient").map(([id]) => id);
        if (transient.length) io.err(`${transient.join(", ")}: a temporary error on the model API's side — running it again usually works`);
        const finished = Object.values(r.nodes).filter((n) => n.status === "ok").length;
        if (r.checkpointError) io.err(`could not save progress (${r.checkpointError}); --resume will start over`);
        else if (finished) io.err(`progress saved — rerun with --resume to skip the ${finished} finished node(s) and run only the rest`);
        // Nothing finished (a check before the run started failed, or the first steps failed): worth resuming
        // only for what the run was given (text by hand, notes), which --resume gives again.
        else if (Object.keys(given).length || Object.keys(notes).length) {
          io.err(`progress saved — --resume starts it again with ${[Object.keys(given).length ? `the text given for ${Object.keys(given).join(", ")}` : "", Object.keys(notes).length ? `the notes for ${Object.keys(notes).join(", ")}` : ""].filter(Boolean).join(" and ")}`);
        }
      }
      if (args.values["json"]) {
        printJson(io, { status: r.status, output: r.output, ...(r.outputs ? { outputs: r.outputs } : {}), nodes: r.nodes, traceId: r.traceId, costUsd: r.totalCostUsd, modelCalls: r.modelCalls, ...(r.simulatedCalls ? { simulatedCalls: r.simulatedCalls, simulatedCostUsd: r.simulatedCostUsd } : {}) });
      } else {
        if (r.outputs) printOutputs(io, r.outputs);
        else io.out(r.output);
        io.err(
          table(
            ["node", "status", "attempts", "time"],
            Object.entries(r.nodes).map(([id, n]) => [id, n.status === "ok" ? style(io, "green", "ok") : n.status === "skipped" ? style(io, "gray", "skipped") : style(io, "red", "error"), String(n.attempts), formatDuration(n.durationMs)]),
          ),
        );
        io.err(`${r.status} · ${r.modelCalls} model calls · ${formatUsd(r.totalCostUsd)}${simulatedNote({ simulatedCostUsd: r.simulatedCostUsd, costUsd: r.totalCostUsd, simulatedCalls: r.simulatedCalls ?? 0, calls: r.modelCalls })} · trace ${r.traceId}`);
        // What the re-run changed, next to the run it re-ran.
        if (recorded && rerunTrace && r.outputs) io.err(style(io, "gray", `compare with the run it re-ran: forge trace ${r.traceId} --compare rerun`));
      }
      if (saveDir) {
        const rec = recordedOutputs(await readTrace(paths, r.traceId));
        if (rec) {
          const written = await saveOutputs(paths, r.traceId, rec, saveDir, Boolean(args.values["force"]), { ...(png ? { png } : {}), onProblem: (m) => io.err(`warning: ${terminalSafe(m)}`) });
          io.err(`saved ${written.length} files to ${terminalSafe(String(args.values["save"]))}`);
        }
      }
      return r.status === "ok" ? 0 : 1;
    } finally {
      await forge.close();
    }
  },
};

/** "codex:gpt-5.5 · effort max" for a node's settings. */
function describeSettings(s: ResolvedNodeSettings | undefined): string {
  if (!s) return "?";
  return `${s.model}${s.effort ? ` · effort ${s.effort}` : ""}`;
}

/**
 * Declared outputs: text on stdout (a partial stand-in too, so nothing that was made is lost),
 * and on stderr where each image is and which outputs are partial or missing.
 */

/** Most tasks one `--tasks` file may hold (each is a run: a model call per agent step). */
const TASKS_MAX = 100;

/**
 * `forge workflow run <name> --tasks <file>`: the workflow on each task of a file (one per line; blank lines
 * and lines starting with # are skipped), one run after another — each a plain run with its own trace and
 * progress, the command's other flags applied to every one. A line per run as it ends, then a summary; exit 1
 * when any run did not end ok.
 */
async function runTaskList(args: CommandArgs, io: Io, def: WorkflowFile, taskParts: readonly string[]): Promise<number> {
  const file = args.values["tasks"];
  if (typeof file !== "string" || !file.trim()) throw new ValidationError("--tasks needs a file: one task per line");
  if (taskParts.length) throw new ValidationError("give the tasks in the --tasks file or one task on the command line, not both");
  for (const flag of ["resume", "rerun", "edit", "given", "trace"]) {
    const v = args.values[flag];
    if (v !== undefined && v !== false) throw new ValidationError(`--tasks starts new runs: --${flag} is for one run (the summary names the command that finishes a run that stopped)`);
  }
  const path = resolve(io.cwd, file);
  const st = await stat(path).catch(() => undefined);
  if (!st?.isFile()) throw new ValidationError(`--tasks: no such file: ${file}`);
  if (st.size > 1_000_000) throw new ValidationError(`--tasks: ${file} is over 1 MB`);
  const bytes = await readFile(path);
  // UTF-16 (Windows PowerShell's > writes it) would run garbled tasks, each a paid run.
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff) || bytes.includes(0)) throw new ValidationError(`--tasks: ${file} is not UTF-8 text (save it as UTF-8)`);
  // A tab (a list pasted from a spreadsheet) is a space. Other invisible characters (a right-to-left mark in a
  // Hebrew or Arabic task) stay: the command printed to finish a run quotes them so it gives back the same task.
  const tasks = bytes
    .toString("utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/\t/g, " ").trim())
    .filter((l) => l && !l.startsWith("#"));
  if (!tasks.length) throw new ValidationError(`--tasks: ${file} has no tasks (one per line; # starts a comment)`);
  if (tasks.length > TASKS_MAX) throw new ValidationError(`--tasks: at most ${TASKS_MAX} tasks in one command (${file} has ${tasks.length})`);
  // A run's progress is saved under its workflow and task: the same task twice would share it.
  const twice = tasks.find((t, i) => tasks.indexOf(t) !== i);
  if (twice !== undefined) throw new ValidationError(`--tasks: "${terminalSafe(cutChars(twice, 60))}" is in ${file} twice (each task is one run; its progress is saved under its text)`);
  // What would fail every run is said once, before any runs: outputs to save, the steps settings and notes name.
  const save = typeof args.values["save"] === "string" ? args.values["save"] : undefined;
  if (save !== undefined && !def.outputs?.length) throw new ValidationError(`--save writes a run's declared outputs, and ${def.name} declares none (add outputs: to the workflow)`);
  parseNodeSettings(nodeSettingFlags(args), def.name, def.nodes);
  const notePairs = ((args.values["note"] as string[] | undefined) ?? []).map((pair) => {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new ValidationError(`--note takes <step>=<text>, e.g. --note cover='a darker background'`);
    return [pair.slice(0, eq).trim(), pair.slice(eq + 1)] as const;
  });
  parseStepNotes(Object.fromEntries(notePairs), def.nodes.map((n) => n.id), new Set(def.nodes.filter((n) => n.agent).map((n) => n.id)));
  // Each run's outputs in a folder of its own: "01 <task>", "02 <task>" … (numbered as wide as the list, so they
  // sort in order); one that is a link, or a file, is refused before anything runs.
  const width = Math.max(2, String(tasks.length).length);
  const folders = tasks.map((task, i) => (save !== undefined ? join(save, `${String(i + 1).padStart(width, "0")} ${outputFileName(cutChars(task, 60))}`) : undefined));
  for (const folder of folders) {
    if (!folder) continue;
    const f = await lstat(resolve(io.cwd, folder)).catch(() => undefined);
    if (f && !f.isDirectory()) throw new ValidationError(`--save: ${terminalSafe(folder)} is ${f.isSymbolicLink() ? "a link" : "a file"}: each task's outputs go into a folder of their own there`);
  }
  const results: { task: string; status: string; traceId?: string; costUsd: number; modelCalls?: number; simulatedCalls?: number; simulatedCostUsd?: number; error?: string; saved?: string }[] = [];
  for (const [i, task] of tasks.entries()) {
    io.err(style(io, "gray", `[${i + 1}/${tasks.length}] ${terminalSafe(cutChars(task, 90))}`));
    const out: string[] = [];
    // The run's own "--resume" hint is for one run: the summary names the command for each task instead.
    const sub: Io = { ...io, out: (s) => out.push(s), err: (s) => (s.startsWith("progress saved") ? undefined : io.err(s)) };
    const folder = folders[i];
    let code = 1;
    let failure: unknown;
    try {
      code = await workflowCommand.run({ values: { ...args.values, tasks: undefined, json: true, ...(folder ? { save: folder } : {}) }, positionals: ["run", def.name, task] }, sub);
    } catch (err) {
      // One task's failure (a budget, a check before the run, saving its outputs) does not stop the others.
      failure = err;
    }
    // A run that ran and then could not save its outputs still cost what it cost: its result is kept.
    let r: { status?: string; traceId?: string; costUsd?: number; modelCalls?: number; simulatedCalls?: number; simulatedCostUsd?: number } | undefined;
    try {
      r = out.length ? (JSON.parse(out.join("\n")) as typeof r) : undefined;
    } catch {
      r = undefined;
    }
    const status = failure && !r ? "error" : (r?.status ?? (code === 0 ? "ok" : "error"));
    const error = failure ? (r ? `outputs not saved: ${errorMessage(failure)}` : errorMessage(failure)) : undefined;
    results.push({
      task,
      status,
      ...(r?.traceId ? { traceId: r.traceId } : {}),
      costUsd: r?.costUsd ?? 0,
      ...(r?.modelCalls !== undefined ? { modelCalls: r.modelCalls } : {}),
      ...(r?.simulatedCalls ? { simulatedCalls: r.simulatedCalls, simulatedCostUsd: r.simulatedCostUsd ?? 0 } : {}),
      ...(error ? { error } : {}),
      ...(folder && r && !failure ? { saved: folder } : {}),
    });
    const sim = simulatedNote({ costUsd: r?.costUsd ?? 0, simulatedCostUsd: r?.simulatedCostUsd ?? 0, simulatedCalls: r?.simulatedCalls ?? 0, ...(r?.modelCalls !== undefined ? { calls: r.modelCalls } : {}) });
    if (r) io.err(`  ${status === "ok" ? style(io, "green", "ok") : style(io, "red", status)} · ${formatUsd(r.costUsd ?? 0)}${sim} · trace ${r.traceId ?? "?"}`);
    if (error) io.err(`  ${style(io, "red", "error")}: ${terminalSafe(error)}`);
  }
  const ok = results.filter((r) => r.status === "ok" && !r.error).length;
  const total = results.reduce((sum, r) => sum + r.costUsd, 0);
  const totals = { costUsd: total, simulatedCostUsd: results.reduce((sum, r) => sum + (r.simulatedCostUsd ?? 0), 0), simulatedCalls: results.reduce((sum, r) => sum + (r.simulatedCalls ?? 0), 0), calls: results.reduce((sum, r) => sum + (r.modelCalls ?? 0), 0) };
  // A task that did not end ok and kept its progress: the command that finishes it, not a new list run — with
  // the flags that are not saved with its progress (notes and model settings are).
  const unfinished: { task: string; command: string }[] = [];
  const carried = [
    ...(typeof args.values["root"] === "string" ? [`--root ${shellQuote(resolve(io.cwd, args.values["root"] as string))}`] : []),
    ...(["provider", "access", "concurrency"] as const).flatMap((f) => (typeof args.values[f] === "string" ? [`--${f} ${shellQuote(args.values[f] as string)}`] : [])),
    ...(args.values["yes"] ? ["--yes"] : []),
    ...(save !== undefined && args.values["png"] ? ["--png"] : []),
  ].join(" ");
  for (const [i, r] of results.entries()) {
    if (r.status === "ok") continue;
    const cp = fileCheckpoint(checkpointPath(resolvePaths(args, io).forgeDir, def.name, r.task), { workflow: def.name, task: r.task });
    if (!progressWorthKeeping(await cp.load(), await cp.loadGiven(), await cp.loadNotes())) continue;
    const folder = folders[i];
    // The task last, after "--": one that starts with "-" (a list written as "- item") is not read as a flag.
    // The folder in full: the command works from any folder, as --root does.
    unfinished.push({ task: r.task, command: `forge workflow run ${def.name} --resume${folder ? ` --save ${shellQuote(resolve(io.cwd, folder))} --force` : ""}${carried ? ` ${carried}` : ""} -- ${shellQuote(r.task)}` });
  }
  if (args.values["json"]) printJson(io, results);
  else {
    io.out(table(["task", "status", "cost", "trace"], results.map((r) => [terminalSafe(cutChars(r.task, 60)), r.error && r.status === "ok" ? "ok (not saved)" : r.status, `${formatUsd(r.costUsd)}${r.simulatedCalls ? " sim" : ""}`, r.traceId ?? (r.error ? terminalSafe(cutChars(r.error, 60)) : "")])));
    const saved = results.filter((r) => r.saved).length;
    io.out(`${ok}/${results.length} ok · ${formatUsd(total)}${simulatedNote(totals)} · ${save !== undefined && saved ? `outputs in ${terminalSafe(save)}/` : "outputs: forge trace <trace> --outputs"}`);
    if (unfinished.length) {
      io.out(`\nProgress saved — to finish ${unfinished.length === 1 ? "that run" : "those runs"} (only the steps that did not end ok run):`);
      for (const u of unfinished) io.out(`  ${terminalSafe(u.command)}`);
    }
  }
  return ok === results.length ? 0 : 1;
}

/** The first `max` characters (code points, so an emoji is never cut in half), "…" when cut. */
function cutChars(s: string, max: number): string {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

/**
 * A word for a POSIX shell: as it is when plain, else in single quotes — or, with characters a terminal must not
 * be sent raw (controls, text-direction marks), as $'…' with those characters' UTF-8 bytes as \xHH, which bash
 * reads back the same in any locale (a \u escape needs a UTF-8 one).
 */
function shellQuote(s: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) return s;
  if (terminalSafe(s) === s) return `'${s.replace(/'/g, "'\\''")}'`;
  const bytes = (c: string) => [...Buffer.from(c, "utf8")].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("");
  const body = [...s].map((c) => (terminalSafe(c) !== c ? bytes(c) : c === "\\" || c === "'" ? `\\${c}` : c)).join("");
  return `$'${body}'`;
}

/** --node-model <node>=<model> and --node-effort <node>=<level> as { node: { model, effort } }. */
function nodeSettingFlags(args: CommandArgs): Record<string, Record<string, string>> {
  const raw: Record<string, Record<string, string>> = {};
  for (const [flag, key] of [["node-model", "model"], ["node-effort", "effort"]] as const) {
    for (const pair of (args.values[flag] as string[] | undefined) ?? []) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new ValidationError(`--${flag} takes <node>=<${key === "model" ? "model" : "level"}>, e.g. --${flag} implement=${key === "model" ? "codex:gpt-5.5" : "max"}`);
      (raw[pair.slice(0, eq).trim()] ??= {})[key] = pair.slice(eq + 1).trim();
    }
  }
  return raw;
}

/**
 * `--save <dir>` (with `--force` to write into a folder that has files): the folder, checked before anything
 * runs — a run that would end in "not empty" or "cannot write there" is not paid for. Undefined without --save.
 */
async function saveTarget(args: CommandArgs, io: Io): Promise<string | undefined> {
  const save = args.values["save"];
  if (args.values["force"] && save === undefined) throw new ValidationError("--force is for --save");
  if (save === undefined) return undefined;
  if (typeof save !== "string" || !save.trim()) throw new ValidationError("--save needs a folder");
  const dir = resolve(io.cwd, save);
  // Only a folder that is not there yet is new: any other error (a file on the way, no permission) is said now.
  const look = (p: string) =>
    stat(p).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw new ValidationError(`--save: cannot use ${save}: ${err.code === "ENOTDIR" ? "a file is in its way" : (err.code ?? err.message)}`);
    });
  const st = await look(dir);
  if (st && !st.isDirectory()) throw new ValidationError(`--save: ${save} is a file, not a folder`);
  if (st && !args.values["force"] && (await readdir(dir)).length) throw new ValidationError(`--save: ${save} is not empty (--force writes into it)`);
  // The folder, or the nearest one above it that is there, must take new files.
  let at = dir;
  for (let s = st; !s; ) {
    const up = dirname(at);
    if (up === at) break;
    at = up;
    s = await look(at);
    if (s && !s.isDirectory()) throw new ValidationError(`--save: cannot make ${save}: ${at} is a file`);
  }
  if (!(await access(at, constants.W_OK).then(() => true, () => false))) throw new ValidationError(`--save: cannot write in ${at === dir ? save : at}`);
  return dir;
}
