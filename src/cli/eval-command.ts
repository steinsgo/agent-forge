import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import { compareEvalRuns, evalGates, listEvalRuns, notCompared, pickBaseline, ranCaseIds, readEvalRun, readEvalRunFile, saveEvalRun, settingsDiff, summarizeCases, type EvalComparison, type EvalGate, type EvalGateLimits } from "../evals/store.js";
import { loadEvalSuites, type EvalSuite } from "../evals/suite.js";
import { isEvalTrace, JUDGE_AGENT, plannedEvalSettings, runEvalSuite, snapshotMemory, type EvalCaseResult, type EvalRunOptions, type EvalRunRecord } from "../evals/runner.js";
import { addRecordedCase } from "../evals/record.js";
import { listRuns, readTrace } from "../tracing/recorder.js";
import { totalTokens } from "../evals/checks.js";
import { evalRunsToJUnit } from "../evals/junit.js";
import { Forge, type ContextPreset, type ForgeOptions } from "../forge.js";
import { formatUsd } from "../pricing/models.js";
import { describeFileError } from "../storage/workspace.js";
import { docPath, initTeamHint, positiveInt, printJson, resolvePaths, type Command } from "./commands.js";
import { formatDuration, formatPct, formatTokens, simulatedNote, style, table, truncate, type Io } from "./format.js";
import { parseProviderFlags, PROVIDER_HELP, providerOptions } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, printWarnings, printWorkspaceWarnings } from "./session.js";

const PRESETS: readonly string[] = ["off", "light", "balanced", "aggressive", "server"];
/** Pass rates as whole percents ("67%"); formatPct's extra digit below 10% is noise here. */
const rate = (x: number) => `${Math.round(x * 100)}%`;

function positiveNum(v: unknown, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!(n > 0) || !Number.isFinite(n)) throw new ValidationError(`--${flag} must be a positive number`);
  return n;
}

/** "-12%" style change; "" when there is no base to compare with. */
function delta(base: number, head: number): string {
  if (base === 0) return head === 0 ? "±0%" : "";
  const d = (head - base) / base;
  return `${d > 0 ? "+" : d < 0 ? "−" : "±"}${formatPct(Math.abs(d))}`;
}

const passCell = (io: Io, passed: number, attempts: number) =>
  attempts === 0 ? style(io, "gray", "skipped") : passed === attempts ? style(io, "green", attempts > 1 ? `${passed}/${attempts}` : "pass") : style(io, "red", attempts > 1 ? `${passed}/${attempts}` : "FAIL");

function caseLine(io: Io, r: EvalCaseResult, repeat: number): string {
  const name = repeat > 1 ? `${r.id} #${r.attempt}` : r.id;
  if (r.status === "skipped") return `${style(io, "gray", "–")} ${name}  ${style(io, "gray", r.error ?? "skipped")}`;
  const mark = r.pass ? style(io, "green", "✓") : style(io, "red", "✗");
  const stats = `${formatUsd(r.costUsd)} · ${formatTokens(totalTokens(r.usage))} tok · ${formatDuration(r.durationMs)}`;
  const failed = r.checks.filter((c) => !c.pass && !c.skipped).map((c) => truncate(c.detail, 110));
  return `${mark} ${name}  ${style(io, "gray", stats)}${failed.map((f) => `\n    ${style(io, "red", f)}`).join("")}`;
}

/** A run's agent + judge cost, "sim" when an offline provider made it all up, "~sim" when part of it. */
function runCostCell(r: Pick<EvalRunRecord, "totals">): string {
  const t = r.totals;
  const total = t.costUsd + t.judgeCostUsd;
  if (!t.simulatedCostUsd && !t.simulatedCalls) return formatUsd(total);
  return `${formatUsd(total)}${allSimulated(t) ? " sim" : " ~sim"}`;
}

/** Every call of the run was made up by an offline provider (by calls when the record has them: a real unpriced call costs $0). */
function allSimulated(t: EvalRunRecord["totals"]): boolean {
  return t.simulatedCalls !== undefined && t.calls !== undefined ? t.simulatedCalls >= t.calls : (t.simulatedCostUsd ?? 0) >= t.costUsd + t.judgeCostUsd - 1e-9;
}

const SIM_LEGEND = "sim: cost simulated by an offline provider (--provider echo), not spent; ~sim: partly";

/** A note when only one of two compared runs has simulated cost: its cost is list prices, not spend. */
function simulatedComparisonNote(io: Io, base: Pick<EvalRunRecord, "totals">, head: Pick<EvalRunRecord, "totals">): string | undefined {
  const sim = (r: Pick<EvalRunRecord, "totals">) => Boolean(r.totals.simulatedCostUsd || r.totals.simulatedCalls);
  if (sim(base) === sim(head)) return undefined;
  return style(io, "yellow", `note: the ${sim(base) ? "earlier" : "later"} run's cost is (partly) simulated by an offline provider: the cost comparison is not spend against spend`);
}

function summaryLine(io: Io, r: EvalRunRecord): string {
  const t = r.totals;
  const ran = t.attempts - t.skipped;
  const passed = `${t.passed}/${ran} passed (${rate(t.passRate)})`;
  return [
    t.passed === ran && t.skipped === 0 ? style(io, "green", passed) : style(io, "red", passed),
    ...(t.skipped ? [style(io, "yellow", `${t.skipped} skipped${r.stopped ? ` (${r.stopped})` : ""}`)] : []),
    `${formatUsd(t.costUsd)}${t.judgeCostUsd > 0 ? ` + judge ${formatUsd(t.judgeCostUsd)}` : ""}${simulatedNote({ simulatedCostUsd: t.simulatedCostUsd, costUsd: t.costUsd + t.judgeCostUsd, ...(t.calls !== undefined ? { simulatedCalls: t.simulatedCalls ?? 0, calls: t.calls } : {}) })}`,
    ...(r.unpriced?.length ? [style(io, "yellow", `no price for ${r.unpriced.join(", ")}: costs incomplete`)] : []),
    `${formatTokens(t.tokens)} tokens`,
    formatDuration(t.durationMs),
  ].join(" · ");
}

function comparisonLine(cmp: EvalComparison): string {
  const { base, head, cases } = cmp.common;
  const missing = notCompared(cmp);
  const lacking = missing.length ? ` · not compared (not run there): ${missing.join(", ")}` : "";
  if (cases === 0) return `no cases in common${lacking}`;
  const parts = [
    `pass ${rate(base.passRate)} → ${rate(head.passRate)}${cmp.improved || cmp.regressed ? ` (${cmp.improved} improved, ${cmp.regressed} regressed)` : ""}`,
    `cost ${formatUsd(base.costUsd)} → ${formatUsd(head.costUsd)} ${delta(base.costUsd, head.costUsd)}`.trimEnd(),
    `tokens ${formatTokens(base.tokens)} → ${formatTokens(head.tokens)} ${delta(base.tokens, head.tokens)}`.trimEnd(),
  ];
  return parts.join(" · ") + lacking;
}

/** A note when two compared runs were configured differently (model, context, provider, …). */
function settingsNote(io: Io, base: EvalRunRecord, head: EvalRunRecord): string | undefined {
  const diff = settingsDiff(base.settings, head.settings);
  return diff.length ? style(io, "yellow", `note: the runs differ in ${diff.join(", ")}`) : undefined;
}

const runRef = (r: { id: string; label?: string }) => (r.label ? `${r.id} (${r.label})` : r.id);

const signedPct = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : "±"}${Math.abs(x) < 10 ? Math.abs(x).toFixed(1) : Math.round(Math.abs(x))}%`;

function gateLine(io: Io, g: EvalGate, cmp: EvalComparison): string {
  const what = g.metric === "cost" ? `cost ${formatUsd(g.base)} → ${formatUsd(g.head)}` : `tokens ${formatTokens(g.base)} → ${formatTokens(g.head)}`;
  const change = g.changePct === null ? (g.head === 0 ? "±0%" : "up from 0") : signedPct(g.changePct);
  const verdict = g.ok ? style(io, "green", "ok") : style(io, "red", "FAIL");
  const ran = cmp.cases.filter((c) => c.head && c.head.attempts > 0).length;
  const over = cmp.common.cases < ran ? `, over ${cmp.common.cases} of ${ran} cases` : "";
  if (g.unpriced?.length) return `gate cost unknown (no price for ${g.unpriced.join(", ")}: add it to .forge/pricing.json): ${verdict}`;
  return `gate ${what} (${change}, at most +${g.limitPct}%${over}): ${verdict}`;
}

/** A saved run named by id, or by the path of a run JSON file (e.g. a baseline committed to the repository). */
async function loadRun(forgeDir: string, cwd: string, suite: string, ref: string): Promise<EvalRunRecord> {
  const isFile = ref.endsWith(".json") || ref.includes("/") || ref.includes("\\");
  const r = isFile ? await readEvalRunFile(resolve(cwd, ref)) : await readEvalRun(forgeDir, suite, ref);
  if (!r) throw new ValidationError(isFile ? `${ref} is not a saved eval run` : `no saved run "${ref}" of "${suite}" (see forge eval history ${suite})`);
  if (r.suite !== suite) throw new ValidationError(`${ref} is a run of suite "${r.suite}", not "${suite}"`);
  return r;
}

/** Workspaces created before evals existed have a .forge/.gitignore that does not exclude saved runs. */
async function gitignoreHint(forgeDir: string, io: Io): Promise<void> {
  const file = join(forgeDir, ".gitignore");
  if (!existsSync(file)) return;
  const text = await readFile(file, "utf8").catch(() => "");
  if (!/^\/?eval-runs\/?\s*$/m.test(text)) io.err(style(io, "yellow", "note: .forge/.gitignore does not list eval-runs/ — add it unless you want saved runs (with answers) in git"));
}

export const evalCommand: Command = {
  usage:
    'eval [list | run <suite> | history <suite> | show <suite> [run] | compare <suite> [base] [head] | add <suite> --from-trace <id|latest> [--id case]] [--case id] [--agent name] [--model id] [--judge-model id] [--context preset] [--skills on,off,preload] [--provider …] [--access mode] [--repeat N] [--concurrency N] [--max-cost usd] [--timeout sec] [--label text] [--junit file] [--baseline run|file.json] [--max-cost-increase pct] [--max-token-increase pct] [--yes]',
  summary: "Run eval suites (.forge/evals/*.yaml): pass rate, cost and tokens per case; compare runs",
  help:
    `A suite is a list of tasks with checks (contains, notContains, equals, regex, toolCalled, toolNotCalled, maxCostUsd, maxTokens, maxTurns, maxSeconds, maxChars, minChars, status, finalOutputs, judge); see ${docPath("EVALS.md")}.\n` +
    "run: runs every case (or --case id, repeatable) and saves the result to .forge/eval-runs/<suite>/; exits 1 unless every case passed.\n" +
    "  --model a,b, --context x,y and/or --skills on,off run the suite once per combination and print them side by side (cheapest at the best pass rate first named).\n" +
    "  --skills: on = as the agent definitions say, off = no skills at all, preload = also preload the skill that clearly matches each task.\n" +
    "  --model replaces the top-level agent's model, --context picks the context preset, --label names the run for later comparison.\n" +
    "  --repeat N runs each case N times; --max-cost stops starting cases once agent + judge spend reaches the cap.\n" +
    "  Memory writes during a run go to a scratch copy of .forge/memory. Side-effecting tools need --yes, as in workflows.\n" +
    "  --junit report.xml also writes the result as JUnit XML for CI test reports.\n" +
    "history: saved runs, newest first. show: one run case by case (default: the latest). compare: two runs (default: the latest two); a run may be given as the path of a saved run file.\n" +
    "add: turn a recorded run (forge runs) into a case of the suite — its task and agent, with cost and turn limits from the run; the file is created when missing.\n" +
    "Gates (run and compare): --max-cost-increase / --max-token-increase N fail when the cases both runs ran cost / use more than N% more than the baseline\n" +
    "  (run: --baseline <run id or file>, else the previous run; compare: the first run). Commit a saved run file as the baseline for CI.\n" +
    PROVIDER_HELP,
  options: {
    ...providerOptions,
    case: { type: "string", multiple: true },
    agent: { type: "string" },
    model: { type: "string" },
    "judge-model": { type: "string" },
    context: { type: "string" },
    skills: { type: "string" },
    repeat: { type: "string" },
    concurrency: { type: "string" },
    "max-cost": { type: "string" },
    timeout: { type: "string" },
    label: { type: "string" },
    junit: { type: "string" },
    baseline: { type: "string" },
    "from-trace": { type: "string" },
    id: { type: "string" },
    "max-cost-increase": { type: "string" },
    "max-token-increase": { type: "string" },
    limit: { type: "string" },
    yes: { type: "boolean", short: "y" },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const json = Boolean(args.values["json"]);
    const [action = "list", name, ...rest] = args.positionals;
    const pct = (flag: string): number | undefined => {
      const v = args.values[flag];
      if (v === undefined) return undefined;
      const n = Number(String(v).replace(/%$/, ""));
      if (!Number.isFinite(n) || n < 0) throw new ValidationError(`--${flag} must be a percentage (e.g. 10)`);
      return n;
    };
    const limits: EvalGateLimits = {};
    const costLimit = pct("max-cost-increase");
    if (costLimit !== undefined) limits.maxCostIncreasePct = costLimit;
    const tokenLimit = pct("max-token-increase");
    if (tokenLimit !== undefined) limits.maxTokenIncreasePct = tokenLimit;
    const gated = costLimit !== undefined || tokenLimit !== undefined;
    const { suites, errors } = await loadEvalSuites(join(paths.forgeDir, "evals"));
    for (const e of errors) {
      const d = describeFileError(paths.root, e.file, e.message);
      io.err(`warning: ${d.file}: ${d.message}`);
    }
    const suiteNamed = (n: string | undefined): EvalSuite => {
      if (!n) throw new ValidationError(`eval ${action} needs a suite name (suites: ${suites.map((s) => s.name).join(", ") || "none"})`);
      const s = suites.find((x) => x.name === n);
      if (!s) throw new ValidationError(`unknown eval suite "${n}" (suites: ${suites.map((x) => x.name).join(", ") || "none — add YAML files to .forge/evals/"})`);
      return s;
    };

    if (action === "list") {
      const runs = await listEvalRuns(paths.forgeDir);
      if (json) {
        printJson(io, suites.map((s) => ({ ...s, lastRun: runs.find((r) => r.suite === s.name) ?? null })));
      } else if (suites.length === 0) {
        // docs/ is not in the npm package: name the commands that make a first suite.
        io.out(
          "No eval suites yet. Turn a run into a test case: forge eval add <suite> --from-trace latest (writes .forge/evals/<suite>.yaml),\n" +
            `or add an example suite to edit: ${initTeamHint(paths, io)} (.forge/evals/team-smoke.yaml).`,
        );
      } else {
        io.out(
          table(
            ["suite", "cases", "last run", "passed", "cost", "description"],
            suites.map((s) => {
              const last = runs.find((r) => r.suite === s.name);
              return [
                s.name,
                String(s.cases.length),
                last ? last.startedAt.slice(0, 16).replace("T", " ") : "—",
                last ? rate(last.totals.passRate) : "—",
                last ? runCostCell(last) : "—",
                truncate(s.description ?? "", 50),
              ];
            }),
          ),
        );
        if (suites.some((s) => runs.find((r) => r.suite === s.name)?.totals.simulatedCostUsd)) io.out(style(io, "gray", SIM_LEGEND));
      }
      return errors.length ? 1 : 0;
    }

    if (action === "add") {
      if (!name) throw new ValidationError("eval add needs a suite name (an existing suite, or a new one to create)");
      const ref = typeof args.values["from-trace"] === "string" ? (args.values["from-trace"] as string).trim() : "latest";
      const roots = await listRuns(paths, { rootOnly: true });
      // "latest": the newest run a person started — not an eval case or a judge's grading run.
      const root = ref === "latest" ? roots.find((r) => r.agent !== JUDGE_AGENT && !isEvalTrace(r.traceId)) : roots.find((r) => r.traceId === ref);
      if (!root) throw new ValidationError(ref === "latest" ? "no runs recorded yet (forge runs)" : `no run with trace id "${ref}" (see forge runs)`);
      const inTrace = (await listRuns(paths)).filter((r) => r.traceId === root.traceId);
      // A chat session is one trace with a root run per message: record the conversation that led to
      // this run — the runs before it that each continued the previous one's history. Runs that started
      // afresh (workflow nodes sharing a trace, a chat after /new) are not part of it.
      // Oldest first; runs started in the same millisecond keep the run index's (chronological) order.
      const turnsOf = [...inTrace]
        .reverse()
        .filter((r) => !r.parentRunId && r.agent === root.agent)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const end = turnsOf.findIndex((r) => r.runId === root.runId);
      let start = end;
      // Runs recorded before runs noted their history: a chat trace's messages were one conversation.
      const legacy = turnsOf.every((r) => r.history === undefined);
      if (legacy) start = 0;
      else while (start > 0 && (turnsOf[start]?.history ?? 0) > 0) start--;
      const conversation = end >= 0 ? turnsOf.slice(start, end + 1) : [root];
      const last = conversation.at(-1) ?? root;
      // Its runs and every sub-agent run below them: cost and tools of this conversation only.
      const runIds = new Set(conversation.map((r) => r.runId));
      for (let grew = true; grew; ) {
        grew = false;
        for (const r of inTrace) {
          if (r.parentRunId && runIds.has(r.parentRunId) && !runIds.has(r.runId)) {
            runIds.add(r.runId);
            grew = true;
          }
        }
      }
      const tools = new Set<string>();
      for (const e of await readTrace(paths, root.traceId)) {
        if (!e.runId || !runIds.has(e.runId)) continue;
        if (e.type === "tool.result" && e.executed) tools.add(e.tool);
        if (e.type === "log" && e.activity && !e.activity.bridged) tools.add(e.activity.tool);
      }
      const existing = suites.find((x) => x.name === name);
      const id = typeof args.values["id"] === "string" ? (args.values["id"] as string).trim() : undefined;
      const added = await addRecordedCase(
        join(paths.forgeDir, "evals"),
        name,
        {
          task: root.task,
          ...(conversation.length > 1 ? { messages: conversation.map((r) => r.task) } : {}),
          agent: root.agent,
          traceId: root.traceId,
          startedAt: (conversation[0] ?? root).startedAt,
          status: conversation.find((r) => r.status !== "ok")?.status ?? root.status,
          costUsd: inTrace.filter((r) => runIds.has(r.runId)).reduce((n, r) => n + r.costUsd, 0),
          simulatedCostUsd: inTrace.filter((r) => runIds.has(r.runId)).reduce((n, r) => n + (r.simulatedCostUsd ?? 0), 0),
          turns: conversation.length > 1 ? conversation.reduce((n, r) => n + r.turns, 0) : root.turns,
          ...(last.output ? { output: last.output } : {}),
          tools: [...tools],
        },
        { ...(id ? { id } : {}), ...(existing?.file ? { file: existing.file } : {}) },
      );
      if (json) printJson(io, added);
      else {
        const what = conversation.length > 1 ? `${conversation.length} turns: ${truncate(conversation[0]?.task ?? "", 40)} …` : truncate(root.task, 60);
        io.out(`${added.created ? "created" : "updated"} ${relative(paths.root, added.file) || added.file}: case "${added.id}" (${what})`);
        io.out(style(io, "gray", `checks: ${added.expect.map((e) => Object.entries(e).map(([k, v]) => `${k} ${String(v)}`).join("")).join(", ")} — add what a correct answer must contain, then: forge eval run ${name} --case ${added.id}`));
        if (root.status !== "ok") io.err(style(io, "yellow", `note: the recorded run ended "${root.status}"; the case expects ok`));
      }
      return 0;
    }

    if (action === "history") {
      const suite = name ?? "";
      if (!suites.some((s) => s.name === suite)) suiteNamed(suite);
      const limit = positiveInt(args.values["limit"], "limit") ?? 20;
      const runs = (await listEvalRuns(paths.forgeDir, suite)).slice(0, limit);
      if (json) printJson(io, runs);
      else if (runs.length === 0) io.out(`No saved runs of "${suite}" yet: forge eval run ${suite}`);
      else
        io.out(
          table(
            ["run", "started", "label", "model", "passed", "cost", "tokens", "time"],
            runs.map((r) => [
              r.id,
              r.startedAt.slice(0, 16).replace("T", " "),
              truncate(r.label ?? "", 24),
              truncate(String(r.settings["model"] ?? r.settings["provider"] ?? "default"), 24),
              `${r.totals.passed}/${r.totals.attempts - r.totals.skipped}`,
              runCostCell(r),
              formatTokens(r.totals.tokens),
              formatDuration(r.totals.durationMs),
            ]),
          ),
        );
      if (!json && runs.some((r) => r.totals.simulatedCostUsd)) io.out(style(io, "gray", SIM_LEGEND));
      return 0;
    }

    if (action === "show" || action === "compare") {
      const suite = suiteNamed(name).name;
      const saved = await listEvalRuns(paths.forgeDir, suite);
      const load = async (id: string | undefined, fallback: number, what: string): Promise<EvalRunRecord> => {
        const pick = id ?? saved[fallback]?.id;
        if (!pick) throw new ValidationError(`no ${what} run of "${suite}" saved (forge eval run ${suite})`);
        const r = await readEvalRun(paths.forgeDir, suite, pick);
        if (!r) throw new ValidationError(`no saved run "${pick}" of "${suite}" (see forge eval history ${suite})`);
        return r;
      };
      if (action === "show") {
        const r = await load(name ? rest[0] : undefined, 0, "saved");
        if (json) {
          printJson(io, r);
          return 0;
        }
        io.out(style(io, "bold", `${suite} · ${runRef(r)} · ${r.startedAt}`));
        io.out(style(io, "gray", Object.entries(r.settings).map(([k, v]) => `${k}=${v}`).join(" ")));
        for (const c of r.cases) io.out(caseLine(io, c, Number(r.settings["repeat"] ?? 1)));
        io.out(summaryLine(io, r));
        return 0;
      }
      // compare [base] [head]: defaults are the previous and the latest run; either may be a saved run file.
      const head = rest[1] ? await loadRun(paths.forgeDir, io.cwd, suite, rest[1]) : await load(undefined, 0, "latest");
      const base = rest[0] ? await loadRun(paths.forgeDir, io.cwd, suite, rest[0]) : await load(undefined, 1, "earlier");
      const cmp = compareEvalRuns(base, head);
      const gates = evalGates(cmp, limits);
      const failed = cmp.regressed > 0 || gates.some((g) => !g.ok);
      if (json) {
        printJson(io, { ...cmp, ...(gated ? { gates } : {}) });
        return failed ? 1 : 0;
      }
      io.out(`${style(io, "bold", suite)}: ${runRef(base)} → ${runRef(head)}`);
      io.out(
        table(
          ["case", "before", "after", "change", "cost", "tokens"],
          cmp.cases.map((c) => [
            c.id,
            c.base ? passCell(io, c.base.passed, c.base.attempts) : "—",
            c.head ? passCell(io, c.head.passed, c.head.attempts) : "—",
            c.change === "regressed" ? style(io, "red", c.change) : c.change === "improved" ? style(io, "green", c.change) : c.change,
            c.base && c.head ? `${formatUsd(c.base.avgCostUsd)} → ${formatUsd(c.head.avgCostUsd)}` : "—",
            c.base && c.head ? `${formatTokens(c.base.avgTokens)} → ${formatTokens(c.head.avgTokens)} ${delta(c.base.avgTokens, c.head.avgTokens)}`.trimEnd() : "—",
          ]),
        ),
      );
      io.out(comparisonLine(cmp));
      const note = settingsNote(io, base, head);
      if (note) io.out(note);
      const simNote = simulatedComparisonNote(io, base, head);
      if (simNote) io.out(simNote);
      for (const g of gates) io.out(gateLine(io, g, cmp));
      return failed ? 1 : 0;
    }

    if (action !== "run") throw new ValidationError(`unknown eval action "${action}" (list, run, history, show, compare, add)`);
    const suite = suiteNamed(name);
    if (rest.length > 0) throw new ValidationError(`unexpected argument "${rest[0]}" (use --case to pick cases)`);
    // Validate every flag before opening the workspace (which may start servers).
    const flags = parseProviderFlags(args.values, io.env);
    /** `--model a,b` / `--context x,y`: comma-separated variants (model ids and presets never contain commas). */
    const list = (flag: string): string[] | undefined => {
      const v = args.values[flag];
      if (v === undefined) return undefined;
      if (typeof v !== "string" || !v.trim()) throw new ValidationError(`--${flag} needs a value`);
      const items = v.split(",").map((x) => x.trim());
      if (items.some((x) => !x)) throw new ValidationError(`--${flag}: empty entry in "${v}"`);
      return [...new Set(items)];
    };
    const contexts = list("context") ?? ["balanced"];
    for (const c of contexts) if (!PRESETS.includes(c)) throw new ValidationError(`--context must be one of ${PRESETS.join(", ")} (got "${c}")`);
    const models = list("model");
    const skillModes = list("skills") ?? ["on"];
    for (const m of skillModes) {
      if (m !== "on" && m !== "off" && m !== "preload") throw new ValidationError(`--skills takes on, off and/or preload, e.g. on,off (got "${m}")`);
    }
    const runOpts: EvalRunOptions = {};
    const caseIds = args.values["case"] as string[] | undefined;
    if (caseIds?.length) runOpts.cases = caseIds;
    for (const [flag, key] of [["agent", "agent"], ["judge-model", "judgeModel"], ["label", "label"]] as const) {
      const v = args.values[flag];
      if (v === undefined) continue;
      if (typeof v !== "string" || !v.trim()) throw new ValidationError(`--${flag} needs a value`);
      runOpts[key] = v.trim();
    }
    const repeat = positiveInt(args.values["repeat"], "repeat");
    if (repeat !== undefined) runOpts.repeat = repeat;
    const concurrency = positiveInt(args.values["concurrency"], "concurrency");
    if (concurrency !== undefined) runOpts.concurrency = concurrency;
    const maxCost = positiveNum(args.values["max-cost"], "max-cost");
    if (maxCost !== undefined) runOpts.maxCostUsd = maxCost;
    const timeout = positiveNum(args.values["timeout"], "timeout");
    if (timeout !== undefined) runOpts.timeoutSeconds = timeout;
    const junit = args.values["junit"];
    if (junit !== undefined && (typeof junit !== "string" || !junit.trim())) throw new ValidationError("--junit needs a file path");
    const baselineRef = args.values["baseline"];
    if (baselineRef !== undefined && (typeof baselineRef !== "string" || !baselineRef.trim())) throw new ValidationError("--baseline needs a run id or a saved run file");

    // One run per (model, context) combination; a single one is the plain case.
    const variants = (models ?? [undefined]).flatMap((model) => contexts.flatMap((context) => skillModes.map((skills) => ({ model, context, skills }))));
    const matrix = variants.length > 1;
    const variantName = (v: { model: string | undefined; context: string; skills: string }) =>
      [models && models.length > 1 ? v.model : undefined, contexts.length > 1 ? `context ${v.context}` : undefined, skillModes.length > 1 ? `skills ${v.skills}` : undefined].filter(Boolean).join(" · ");
    const earlier = await listEvalRuns(paths.forgeDir, suite.name);
    if ((gated || baselineRef !== undefined) && matrix) {
      throw new ValidationError("--baseline and the cost/token gates take a single variant; compare variants with forge eval compare");
    }
    // Loaded before anything runs: a wrong baseline should not cost a whole eval run.
    const baseline = typeof baselineRef === "string" ? await loadRun(paths.forgeDir, io.cwd, suite.name, baselineRef.trim()) : undefined;
    // The default baseline is an earlier run with the same settings (see pickBaseline): with none saved at
    // all, refused at once; otherwise checked once the workspace is open, before any case runs (below).
    if (gated && !baseline && !earlier.length) throw new ValidationError(`the cost/token gates need a baseline: --baseline <run id or file>, or an earlier saved run of "${suite.name}"`);
    const repeatShown = runOpts.repeat ?? suite.repeat ?? 1;
    const done: { name: string; record: EvalRunRecord; file: string }[] = [];
    const warned = new Set<string>();
    let spent = 0;
    // Ctrl-C: running cases are aborted, the rest skipped, the partial run saved and the
    // memory copy removed; a second Ctrl-C quits at once (the default handler).
    const interrupt = new AbortController();
    const onSigint = () => {
      interrupt.abort(new Error("interrupted"));
      io.err("interrupted: stopping the running cases and saving what finished (Ctrl-C again to quit now)");
    };
    process.once("SIGINT", onSigint);
    try {
      for (const v of variants) {
        if (interrupt.signal.aborted) break;
        const name = variantName(v);
        const label = matrix ? [runOpts.label, name].filter(Boolean).join(" · ") : runOpts.label;
        // Every variant starts from the same memory: writes go to a fresh scratch copy.
        const memory = await snapshotMemory(join(paths.forgeDir, "memory"));
        try {
          const opts: ForgeOptions = { root: paths.root, context: v.context as ContextPreset, ...flags, cliEnv: io.env, memoryDir: memory.dir, ...(v.skills === "off" ? { skills: false } : v.skills === "preload" ? { skills: "preload" } : {}) };
          // Unattended like workflows: side-effecting tools need --yes, otherwise they are denied.
          if (args.values["yes"]) opts.approve = cliApprover({ yes: true, err: io.err });
          opts.trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), err: io.err });
          const forge = await Forge.open(opts);
          // Once per command (every variant opens the same workspace); runtime warnings once per message.
          if (done.length === 0) printWorkspaceWarnings(forge, io.err);
          printWarnings(forge, io.err, warned);
          let record: EvalRunRecord;
          try {
            if (gated && !baseline) {
              // As the run will record them (agent, model, the workflows' step models…): nothing is spent first.
              const judgeModel = runOpts.judgeModel ?? suite.judgeModel;
              const planned: Record<string, string> = {
                ...(await plannedEvalSettings(forge, suite, { ...(runOpts.cases ? { cases: runOpts.cases } : {}), ...(runOpts.agent ? { agent: runOpts.agent } : {}), ...(v.model ? { model: v.model } : {}) })),
                ...(judgeModel ? { judgeModel } : {}),
                context: v.context,
                provider: flags.provider ?? "default",
                ...(flags.cliAccess ? { access: flags.cliAccess } : {}),
                ...(v.skills !== "on" ? { skills: v.skills } : {}),
              };
              if (!earlier.some((r) => settingsDiff(r.settings, planned).length === 0)) {
                throw new ValidationError(`the cost/token gates need a baseline: no earlier run of "${suite.name}" has the same settings (agent, model, the workflows' step models, context, provider, skills); pass --baseline <run id or file>`);
              }
            }
            if (!json) io.err(style(io, "gray", `${suite.name}${name ? ` · ${name}` : ""}: ${(runOpts.cases?.length ?? suite.cases.length) * repeatShown} case run(s)…`));
            record = await runEvalSuite(forge, suite, {
              ...runOpts,
              ...(label ? { label } : {}),
              ...(v.model ? { model: v.model } : {}),
              spentUsd: spent,
              signal: interrupt.signal,
              settings: { context: v.context, provider: flags.provider ?? "default", ...(flags.cliAccess ? { access: flags.cliAccess } : {}), ...(v.skills !== "on" ? { skills: v.skills } : {}) },
              ...(json ? {} : { onCaseEnd: (r: EvalCaseResult) => io.err(caseLine(io, r, repeatShown)) }),
            });
          } finally {
            await forge.close();
          }
          spent += record.totals.costUsd + record.totals.judgeCostUsd;
          done.push({ name, record, file: await saveEvalRun(paths.forgeDir, record) });
        } finally {
          await memory.cleanup();
        }
      }
    } finally {
      process.off("SIGINT", onSigint);
    }
    if (!json && done.length > 0) await gitignoreHint(paths.forgeDir, io);

    const junitFile = typeof junit === "string" ? resolve(io.cwd, junit) : undefined;
    if (junitFile) {
      await mkdir(dirname(junitFile), { recursive: true });
      await writeFile(junitFile, evalRunsToJUnit(done.map((d) => d.record)), "utf8");
    }
    const allPassed = done.every((d) => d.record.totals.passed === d.record.totals.attempts);
    // 130: interrupted (as for SIGINT), 1: a case failed or was skipped, 0: all passed.
    const exitCode = interrupt.signal.aborted ? 130 : allPassed ? 0 : 1;
    if (done.length === 0) return exitCode;

    if (matrix) {
      if (json) {
        printJson(io, { runs: done.map((d) => ({ variant: d.name, ...d.record, file: d.file })), ...(junitFile ? { junit: junitFile } : {}) });
        return exitCode;
      }
      const total = (r: EvalRunRecord) => r.totals.costUsd + r.totals.judgeCostUsd;
      io.out(
        table(
          ["variant", "passed", "cost", "tokens", "time", "run"],
          done.map((d) => {
            const t = d.record.totals;
            const ran = t.attempts - t.skipped;
            const cost = d.record.unpriced?.length ? style(io, "yellow", `unknown (no price: ${d.record.unpriced.join(", ")})`) : runCostCell(d.record);
            return [d.name, `${t.passed}/${ran}${t.skipped ? ` (+${t.skipped} skipped)` : ""}`, cost, formatTokens(t.tokens), formatDuration(t.durationMs), d.record.id];
          }),
        ),
      );
      if (done.some((d) => d.record.totals.simulatedCostUsd || d.record.totals.simulatedCalls)) io.out(style(io, "gray", SIM_LEGEND));
      // The cheapest variant among those with the best pass rate. A variant whose model has no
      // price costs "$0" only on paper: it is never the cheapest, its cost is unknown.
      const ran = done.filter((d) => d.record.totals.attempts > d.record.totals.skipped);
      const bestRate = Math.max(...ran.map((d) => d.record.totals.passRate));
      const top = ran.filter((d) => d.record.totals.passRate === bestRate);
      const priced = (d: (typeof done)[number]) => !d.record.unpriced?.length;
      const best = [...top.filter(priced)].sort((a, b) => total(a.record) - total(b.record))[0] ?? top[0];
      const priciest = [...ran.filter(priced)].sort((a, b) => total(b.record) - total(a.record))[0];
      if (best && !priced(best)) {
        io.out(`best: ${best.name} — ${rate(bestRate)} passed (cost unknown: no price for ${best.record.unpriced?.join(", ")}; add it to .forge/pricing.json)`);
      } else if (best) {
        const vs = priciest && priciest !== best && total(priciest.record) > 0 ? ` (${delta(total(priciest.record), total(best.record))} cost vs ${priciest.name})` : "";
        // Comparing simulated (offline) costs is the point of a dry run, but they are not spend.
        const bt = best.record.totals;
        const sim = simulatedNote({ simulatedCostUsd: bt.simulatedCostUsd, costUsd: total(best.record), ...(bt.calls !== undefined ? { simulatedCalls: bt.simulatedCalls ?? 0, calls: bt.calls } : {}) });
        io.out(`best: ${best.name} — ${rate(bestRate)} passed at ${formatUsd(total(best.record))}${sim}${vs}`);
      }
      io.out(style(io, "gray", `saved ${done.length} runs in ${relative(paths.root, join(paths.forgeDir, "eval-runs", suite.name))} · compare two: forge eval compare ${suite.name} <run> <run>`));
      if (junitFile) io.out(style(io, "gray", `JUnit XML: ${relative(io.cwd, junitFile) || junitFile}`));
      return exitCode;
    }

    const { record, file } = done[0] as { record: EvalRunRecord; file: string };
    // Gates compare with a run configured the same way; the plain comparison with the newest run that ran these cases.
    const cmp = baseline ?? (await pickBaseline(paths.forgeDir, earlier, { suite: suite.name, settings: record.settings, caseIds: ranCaseIds(record) }, { sameSettings: gated }));
    const comparison = cmp ? compareEvalRuns(cmp, record) : undefined;
    const gates = comparison ? evalGates(comparison, limits) : [];
    // Gates without anything to compare with fail: they cannot vouch for the run.
    const gateFailed = gates.some((g) => !g.ok) || (gated && !comparison);
    if (json) {
      printJson(io, { ...record, file, ...(junitFile ? { junit: junitFile } : {}), ...(comparison ? { comparison } : {}), ...(gated ? { gates } : {}) });
    } else {
      const byCase = summarizeCases(record.cases);
      io.out(
        table(
          ["case", "result", "cost", "tokens", "time"],
          byCase.map((c) => [c.id, passCell(io, c.passed, c.attempts), formatUsd(c.avgCostUsd), formatTokens(c.avgTokens), formatDuration(c.avgDurationMs)]),
        ),
      );
      io.out(summaryLine(io, record));
      if (cmp && comparison) {
        io.out(`vs ${runRef(cmp)}${baseline ? " (baseline)" : ""}: ${comparisonLine(comparison)}`);
        const note = settingsNote(io, cmp, record);
        if (note) io.out(note);
        const simNote = simulatedComparisonNote(io, cmp, record);
        if (simNote) io.out(simNote);
      }
      for (const g of gates) io.out(gateLine(io, g, comparison as EvalComparison));
      if (gated && !comparison) io.out(style(io, "red", "gate: no earlier run with the same settings to compare with: FAIL"));
      io.out(style(io, "gray", `saved ${relative(paths.root, file)} · details: forge eval show ${suite.name} ${record.id}`));
      if (junitFile) io.out(style(io, "gray", `JUnit XML: ${relative(io.cwd, junitFile) || junitFile}`));
    }
    return exitCode === 0 && gateFailed ? 1 : exitCode;
  },
};
