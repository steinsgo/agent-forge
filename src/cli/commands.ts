import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ParseArgsConfig } from "node:util";
import { loadAgentDefinitions } from "../agents/definitions.js";
import { ValidationError } from "../core/errors.js";
import type { ForgeEvent } from "../core/events.js";
import { totalInputTokens } from "../core/types.js";
import { loadPricingFile } from "../pricing/file.js";
import { clearWorkspacePricing, formatUsd, listPricing, setWorkspacePricing } from "../pricing/models.js";
import { ensureWorkspace, findWorkspaceRoot, homeDir, workspacePaths, type WorkspacePaths } from "../storage/workspace.js";
import { findTrace, findTraces, listRuns, readTrace, type RunSummary } from "../tracing/recorder.js";
import { readArtifact } from "../orchestration/artifacts.js";
import { compareTraces } from "./trace-compare.js";
import { traceOutputs } from "./trace-outputs.js";
import { formatDuration, formatTokens, style, table, truncate, type Io } from "./format.js";

export interface CommandArgs {
  values: Record<string, unknown>;
  positionals: string[];
}

export interface Command {
  usage: string;
  summary: string;
  help?: string;
  options?: ParseArgsConfig["options"];
  run(args: CommandArgs, io: Io): Promise<number>;
}

export function resolvePaths(args: CommandArgs, io: Io): WorkspacePaths {
  const root = typeof args.values["root"] === "string" ? (args.values["root"] as string) : findWorkspaceRoot(io.cwd, homeDir(io.env));
  return workspacePaths(root);
}

/** A whole-number option above zero (`--limit`, `--repeat`); undefined when not given. A typo is an error, never NaN. */
export function positiveInt(v: unknown, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ValidationError(`--${flag} must be a positive integer (got ${JSON.stringify(v)})`);
  return n;
}

/** C1 controls, bidi marks and line separators: JSON.stringify leaves them raw, a terminal would act on them. */
const JSON_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

/** JSON for --json: those characters written as \uXXXX escapes (the same JSON, inert on a terminal). */
export function printJson(io: Io, value: unknown): void {
  io.out(JSON.stringify(value, null, 2).replace(JSON_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

const DEFAULT_AGENT = `---
name: assistant
description: General-purpose assistant for this workspace
tools: [read_file, list_files, search_text, repo_map]
skills: true
memory: true
maxTurns: 20
---
You are a careful, concise assistant working inside this project's workspace.
Use the file tools to ground answers in the actual files; cite paths you used.
Start with repo_map to see where things live before reading files.
Load a skill with load_skill before doing a task one of the listed skills covers.
Use remember for durable facts or preferences the user states; use recall when
earlier knowledge could help.
`;

const DEFAULT_BUDGETS = {
  limits: [
    { id: "per-run", scope: "run", maxUsd: 1, warnAt: 0.8 },
    { id: "daily", scope: "global", window: "day", maxUsd: 20, warnAt: 0.8 },
  ],
};

const FORGE_GITIGNORE = `# runtime data (keep agents/, skills/, workflows/, evals/, budgets.json, mcp.json under version control)
ledger.jsonl
runs.jsonl
traces/
memory/
checkpoints/
artifacts/
eval-runs/
plugin-data/
*.state.json
`;

/** A path as a shell argument (quoted when it has spaces or quotes). */
function shellArg(path: string): string {
  if (/^[\w@%+=:,./\\-]+$/.test(path)) return path;
  // cmd.exe and PowerShell take double quotes; POSIX shells single quotes.
  return process.platform === "win32" ? `"${path}"` : `'${path.replace(/'/g, "'\\''")}'`;
}

/** `forge init --template team`, for this workspace (with --root when run from below its root). */
export function initTeamHint(paths: WorkspacePaths, io: Io): string {
  return `forge init --template team${resolve(io.cwd) === paths.root ? "" : ` --root ${shellArg(paths.root)}`}`;
}

export function templatesDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates");
}

/** Where a doc is on this machine (the package ships docs/), for help texts; `docs/<name>` if it is not there. */
export function docPath(name: string): string {
  const file = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", name);
  return existsSync(file) ? file : `docs/${name}`;
}

export const initCommand: Command = {
  usage: "init [--force] [--template team|cross-vendor|promo]",
  summary: "Create .forge/ (agents, skills, budgets) in the current directory",
  help:
    "--template team adds a lead/researcher/critic/writer team and a `report` workflow.\n" +
    "--template cross-vendor adds agents that run in Codex CLI, Gemini CLI and Claude Code, and a `second-opinion` workflow (one implements, the other two check).\n" +
    "--template promo adds a `promote` workflow: a social post drafted and edited, plus its cover rendered as an image (final outputs in the dashboard trace).",
  options: { force: { type: "boolean" }, template: { type: "string" } },
  async run(args, io) {
    const root = typeof args.values["root"] === "string" ? (args.values["root"] as string) : io.cwd;
    // Inside an existing workspace (a parent has .forge/): say so — this makes a separate one, with its own ledger and budgets.
    const enclosing = findWorkspaceRoot(dirname(resolve(root)), homeDir(io.env));
    // (The home folder's .forge holds personal skills: not a workspace for the folders below it.)
    if (!existsSync(join(resolve(root), ".forge")) && existsSync(join(enclosing, ".forge")) && enclosing !== resolve(homeDir(io.env))) {
      io.err(
        `note: ${enclosing} is a forge workspace already; this creates a separate one in ${resolve(root)} (its own agents, ledger and budgets). ` +
          `To add to that one instead: forge init${args.values["template"] ? ` --template ${String(args.values["template"])}` : ""} --root ${shellArg(enclosing)}`,
      );
    }
    const paths = await ensureWorkspace(workspacePaths(root));
    const force = Boolean(args.values["force"]);
    const created: string[] = [];
    const put = async (file: string, content: string) => {
      if (existsSync(file) && !force) return;
      await writeFile(file, content, "utf8");
      created.push(file);
    };
    await mkdir(join(paths.forgeDir, "agents"), { recursive: true });
    await put(join(paths.forgeDir, "agents", "assistant.md"), DEFAULT_AGENT);
    await put(paths.budgetsFile, JSON.stringify(DEFAULT_BUDGETS, null, 2) + "\n");
    await put(join(paths.forgeDir, ".gitignore"), FORGE_GITIGNORE);
    const template = args.values["template"] as string | undefined;
    if (template !== undefined) {
      const dir = join(templatesDir(), template);
      if (!/^[a-z0-9-]+$/.test(template) || !existsSync(dir)) {
        io.err(`unknown template "${template}" (available: ${(await readdir(templatesDir())).join(", ")})`);
        return 1;
      }
      for (const sub of ["agents", "workflows", "skills", "evals"]) {
        const from = join(dir, sub);
        if (!existsSync(from)) continue;
        await mkdir(join(paths.forgeDir, sub), { recursive: true });
        for (const f of await readdir(from)) {
          await put(join(paths.forgeDir, sub, f), await readFile(join(from, f), "utf8"));
        }
      }
    }
    io.out(`Initialized agent-forge workspace at ${paths.forgeDir}`);
    for (const f of created) io.out(`  created ${f.slice(paths.root.length + 1)}`);
    io.out(`\nNext: forge run "summarize this project"   (needs ANTHROPIC_API_KEY — or add --provider claude-code to use your Claude Code login, or --provider echo offline)`);
    io.out(`      Using your Claude Code login every time? export FORGE_PROVIDER=claude-code`);
    if (template === "team") {
      io.out(`      forge workflow run report "How is this project structured?"`);
      io.out(`      forge eval run team-smoke   (checks the agents; edit .forge/evals/team-smoke.yaml for your project)`);
    }
    if (template === "promo") {
      io.out(`      forge workflow run promote "<what to promote>"   (then open the trace in forge dashboard: copy the post, download the cover)`);
      io.out(`      forge workflow run promote --tasks week.txt --save posts --png   (a run per line; each post, its cover as SVG and PNG, in posts/)`);
      io.out(`      forge eval run promote-check   (the post and cover come out final, the post within the length limit)`);
    }
    if (template === "cross-vendor") {
      io.out(`      forge doctor   (shows which agent CLIs are installed)`);
      io.out(`      forge workflow run second-opinion "<change to make>" --access workspace-write   (add --provider claude-code if you have no API key)`);
    }
    return 0;
  },
};

export const modelsCommand: Command = {
  usage: "models",
  summary: "List known models and prices (USD per million tokens), including .forge/pricing.json",
  help: `Add prices for other models (OpenRouter, Azure, self-hosted, fine-tunes) to .forge/pricing.json; see ${docPath("PROVIDERS.md")}.`,
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const custom = await loadPricingFile(join(paths.forgeDir, "pricing.json"));
    const token = setWorkspacePricing(custom.models);
    for (const e of custom.errors) io.err(`warning: ${e}`);
    const rows = listPricing();
    clearWorkspacePricing(token);
    if (args.values["json"]) {
      printJson(io, rows);
      return 0;
    }
    io.out(
      table(
        ["model", "vendor", "input", "output", "cache read", "cache write 5m", "context"],
        rows.map((p) => [
          p.id,
          p.custom ? "custom" : (p.vendor ?? "anthropic"),
          `$${p.inputPerMTok}`,
          `$${p.outputPerMTok}`,
          `$${p.cacheReadPerMTok}`,
          `$${p.cacheWrite5mPerMTok}`,
          p.contextWindow > 0 ? formatTokens(p.contextWindow) : "—",
        ]),
      ),
    );
    return 0;
  },
};

function statusText(io: Io, status: string): string {
  const s = status === "ok" ? "green" : status === "error" || status === "budget_exceeded" ? "red" : "yellow";
  return style(io, s, status);
}

export const runsCommand: Command = {
  usage: "runs [--limit N] [--all]",
  summary: "List recent runs (root runs; --all includes sub-agents)",
  options: { limit: { type: "string" }, all: { type: "boolean" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const limit = positiveInt(args.values["limit"], "limit") ?? 20;
    const runs = await listRuns(paths, { limit, rootOnly: !args.values["all"] });
    if (args.values["json"]) {
      printJson(io, runs);
      return 0;
    }
    if (runs.length === 0) {
      io.out("No runs yet. Try: forge run \"hello\"");
      return 0;
    }
    io.out(
      table(
        ["started", "trace", "agent", "status", "turns", "tokens", "cost", "time", "task"],
        runs.map((r) => [
          r.startedAt.slice(5, 19).replace("T", " "),
          r.traceId,
          r.parentRunId ? `↳ ${r.agent}` : r.agent,
          statusText(io, r.status),
          String(r.turns),
          formatTokens(totalInputTokens(r.usage) + r.usage.outputTokens),
          // "sim": made up by an offline provider (echo, scripted), not spent; "~": partly.
          `${formatUsd(r.costUsd)}${r.simulatedCostUsd || r.simulatedCalls ? ((r.simulatedCalls !== undefined ? r.simulatedCalls >= r.turns : (r.simulatedCostUsd ?? 0) >= r.costUsd - 1e-9) ? " sim" : " ~sim") : ""}`,
          formatDuration(r.durationMs),
          truncate(r.task, 48),
        ]),
      ),
    );
    if (runs.some((r) => r.simulatedCostUsd || r.simulatedCalls)) io.out(style(io, "gray", "sim: cost simulated by an offline provider (--provider echo), not spent; ~sim: partly"));
    return 0;
  },
};

export function describeEvent(e: ForgeEvent): string {
  switch (e.type) {
    case "run.start":
      return `run.start   ${e.agent} — ${truncate(e.task, 80)}`;
    case "run.end":
      return `run.end     ${e.agent} ${e.status} · ${e.turns} turns · ${formatUsd(e.costUsd)} · ${formatDuration(e.durationMs)}`;
    case "model.request":
      return `  → model   turn ${e.turn} · ~${formatTokens(e.estInputTokens)} tokens (est.)`;
    case "model.response":
      return `  ← model   ${e.stopReason} · in ${formatTokens(e.usage.inputTokens)} + cache r/w ${formatTokens(e.usage.cacheReadTokens)}/${formatTokens(e.usage.cacheWriteTokens)} · out ${formatTokens(e.usage.outputTokens)} · ${formatUsd(e.costUsd)}`;
    case "tool.call":
      return `  ⚙ ${e.tool}(${truncate(JSON.stringify(e.input), 70)})`;
    case "tool.result":
      return `    ${e.isError ? "✗" : "✓"} ${e.tool} · ~${formatTokens(e.estTokens)} tokens · ${formatDuration(e.durationMs)}`;
    case "context.compact":
      return `  ⇣ compact ${e.strategy}: ${formatTokens(e.beforeTokens)} → ${formatTokens(e.afterTokens)}`;
    case "skill.load":
      return `  ★ skill   ${e.skill} L${e.level}${e.resource ? ` ${e.resource}` : ""} (~${formatTokens(e.estTokens)})`;
    case "memory.recall":
      return `  ◇ recall  "${truncate(e.query, 40)}" → ${e.hits} hits`;
    case "memory.write":
      return `  ◆ remember ${e.memoryId} (${e.scope})`;
    case "budget.warn":
    case "budget.exceeded":
      return `  ! ${e.type} ${e.scope} ${e.used.toFixed(4)}/${e.limit} ${e.metric}`;
    case "agent.delegate":
      return `  ⇢ delegate ${e.from} → ${e.to}: ${truncate(e.task, 60)}`;
    case "agent.handoff":
      return `  ⇄ handoff ${e.from} → ${e.to}${e.reason ? ` (${e.reason})` : ""}`;
    case "workflow.start":
      return `  ▣ workflow ${e.workflow} (${e.nodes.length} nodes): ${truncate(e.task, 60)}`;
    case "workflow.node":
      return `  ▢ node ${e.workflow}/${e.node} ${e.status}${e.detail ? ` ${e.detail}` : ""}${e.artifacts?.length ? ` · ${e.artifacts.map((a) => a.path).join(", ")}` : ""}`;
    case "workflow.end":
      return `  ▣ workflow ${e.workflow} ${e.status} · ${formatDuration(e.durationMs)}`;
    case "log":
      return `  [${e.level}] ${e.message}`;
  }
}

export const traceCommand: Command = {
  usage: "trace <traceId|latest> [--outputs [--save <dir> [--force] [--png]] | --compare <traceId|rerun|latest>]",
  summary: "Show the event timeline of a trace, or (--outputs) a workflow run's final outputs",
  help:
    "--outputs prints a workflow run's declared outputs as the run printed them: texts on stdout, images and\n" +
    "what is partial or missing on stderr (`latest`: the newest run that declares outputs). --save <dir> writes\n" +
    "them into a folder instead (01 <label>.txt, the images, outputs.txt), as the dashboard's Download all does;\n" +
    "--png adds a PNG of each SVG, drawn by Chrome, Chromium or Edge (FORGE_CHROME_BIN picks one).\n" +
    "--compare <traceId> compares two runs of a workflow, as the dashboard's compare page does: how each ended,\n" +
    "its cost, steps whose model or effort differ, and each output (text as a line difference); `rerun`: the run\n" +
    "this one re-ran (forge trace latest --compare rerun, after forge workflow run --rerun); `latest`: the newest\n" +
    "other run of the same workflow.",
  options: {
    outputs: { type: "boolean" },
    save: { type: "string" },
    force: { type: "boolean" },
    png: { type: "boolean" },
    compare: { type: "string" },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    let id = args.positionals[0] ?? "latest";
    const compare = args.values["compare"];
    const wantOutputs = Boolean(args.values["outputs"]) || args.values["save"] !== undefined || compare !== undefined;
    if (args.values["force"] && args.values["save"] === undefined) throw new ValidationError("--force is for --save");
    if (args.values["png"] && args.values["save"] === undefined) throw new ValidationError("--png goes with --save: a PNG next to each SVG saved");
    if (compare !== undefined && (typeof compare !== "string" || !compare.trim())) throw new ValidationError("--compare needs a trace id, or rerun (the run this one re-ran)");
    if (compare !== undefined && (args.values["outputs"] || args.values["save"] !== undefined)) throw new ValidationError("--compare is a view of its own: leave out --outputs / --save");
    if (id === "latest" && wantOutputs) {
      const found = await findTrace(paths, (e) => e["type"] === "workflow.start" && Array.isArray(e["outputs"]) && e["outputs"].length > 0);
      if (!found) {
        io.err("No workflow run with declared outputs recorded yet.");
        return 1;
      }
      id = found;
    } else if (id === "latest") {
      const [last] = await listRuns(paths, { limit: 1, rootOnly: true });
      if (!last) {
        io.err("No runs recorded yet.");
        return 1;
      }
      id = last.traceId;
    }
    const events = await readTrace(paths, id);
    if (typeof compare === "string") {
      if (!events.length) throw new ValidationError(`No events for trace ${id}`);
      const start = events.find((e) => e.type === "workflow.start");
      const want = compare.trim();
      const workflow = start?.type === "workflow.start" ? start.workflow : undefined;
      if (want === "latest" && !workflow) throw new ValidationError(`trace ${id} is not a workflow run: --compare latest compares two runs of one workflow`);
      // latest: the newest other run of the same workflow that declares outputs; rerun: the run this one re-ran.
      const other =
        want === "rerun"
          ? start?.type === "workflow.start"
            ? start.rerunOf?.traceId
            : undefined
          : want === "latest"
            ? (await findTraces(paths, (e) => e["type"] === "workflow.start" && e["workflow"] === workflow && Array.isArray(e["outputs"]) && e["outputs"].length > 0, 500, 2)).find((t) => t !== id)
            : want;
      if (!other) throw new ValidationError(want === "latest" ? `No other run of ${workflow} with declared outputs recorded yet.` : `trace ${id} is not a re-run: --compare rerun needs a run made with forge workflow run --rerun / --edit`);
      if (other === id) throw new ValidationError("--compare needs another run than this one");
      const otherEvents = await readTrace(paths, other);
      if (!events.length || !otherEvents.length) throw new ValidationError(`No events for trace ${!events.length ? id : other}`);
      const read = async (path: string) => (await readArtifact(paths.root, paths.forgeDir, path).catch(() => undefined))?.data;
      return compareTraces(io, { traceId: id, events }, { traceId: other, events: otherEvents }, Boolean(args.values["json"]), read);
    }
    if (wantOutputs) return traceOutputs(io, paths, id, events, args);
    if (args.values["json"]) {
      printJson(io, events);
      return 0;
    }
    if (events.length === 0) {
      io.err(`No events for trace ${id}`);
      return 1;
    }
    io.out(style(io, "bold", `trace ${id}`));
    const depth = new Map<string, number>();
    for (const e of events) {
      if (e.type === "run.start" && e.runId) depth.set(e.runId, e.parentRunId ? (depth.get(e.parentRunId) ?? 0) + 1 : 0);
      const indent = "    ".repeat(e.runId ? (depth.get(e.runId) ?? 0) : 0);
      io.out(indent + describeEvent(e));
    }
    return 0;
  },
};

export const agentsCommand: Command = {
  usage: "agents",
  summary: "List agent definitions in .forge/agents",
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const { agents, errors } = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
    if (args.values["json"]) {
      printJson(io, { agents, errors });
      return 0;
    }
    if (agents.length === 0) io.out("No agents defined. Run `forge init` to create a default one.");
    else
      io.out(
        table(
          ["name", "model", "tools", "skills", "memory", "delegates", "description"],
          agents.map((a) => [
            a.name,
            a.model ?? "(default)",
            a.tools.join(",") || "-",
            a.skills === true ? "all" : a.skills === false ? "-" : a.skills.join(","),
            a.memory ? "yes" : "-",
            a.delegates.join(",") || "-",
            truncate(a.description ?? "", 40),
          ]),
        ),
      );
    for (const e of errors) io.err(`${e.file}: ${e.message}`);
    return errors.length ? 1 : 0;
  },
};

export const COMMANDS: Record<string, Command> = {
  init: initCommand,
  agents: agentsCommand,
  runs: runsCommand,
  trace: traceCommand,
  models: modelsCommand,
};

/** Register additional commands (keeps feature modules out of this file's imports). */
export function registerCommands(extra: Record<string, Command>): void {
  Object.assign(COMMANDS, extra);
}

export type { RunSummary };
