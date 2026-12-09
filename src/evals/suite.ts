import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { errorMessage, ValidationError } from "../core/errors.js";

/**
 * Eval suites: fixed tasks with checks on what the agent did, e.g.
 * `.forge/evals/support.yaml`:
 *
 * name: support
 * agent: assistant          # default agent for the cases
 * cases:
 *   - id: refund-window
 *     task: "How many days do customers have to ask for a refund?"
 *     expect:
 *       - contains: "30 days"
 *       - notContains: ["60 days", "90 days"]
 *       - toolCalled: read_file
 *       - maxCostUsd: 0.02
 *       - judge: "States the 30-day window and nothing that contradicts it."
 *
 * Every case also has an implicit `status: ok` check unless it lists its own.
 */

/** How a run may end (RunOutcome["status"]). */
export const RUN_STATUSES = ["ok", "error", "budget_exceeded", "max_turns", "aborted"] as const;
export type EvalRunStatus = (typeof RUN_STATUSES)[number];

export type EvalCheck =
  | { kind: "contains"; values: string[]; ignoreCase: boolean }
  | { kind: "notContains"; values: string[]; ignoreCase: boolean }
  | { kind: "equals"; value: string; ignoreCase: boolean }
  | { kind: "regex"; pattern: string; flags: string }
  | { kind: "toolCalled"; tools: string[] }
  | { kind: "toolNotCalled"; tools: string[] }
  | { kind: "maxCostUsd"; value: number }
  | { kind: "maxTokens"; value: number }
  | { kind: "maxTurns"; value: number }
  | { kind: "maxSeconds"; value: number }
  /** The answer's length in characters as a reader counts them (an emoji or a CJK character is one); `output`: one declared text output of a workflow case. */
  | { kind: "maxChars"; value: number; output?: string }
  | { kind: "minChars"; value: number; output?: string }
  | { kind: "status"; value: EvalRunStatus }
  /** A workflow case: these declared outputs (or "all") ended final — not partial, not missing. */
  | { kind: "finalOutputs"; names: string[] | "all" }
  /** Graded by a model against the rubric (costs one extra model call). */
  | { kind: "judge"; rubric: string };

export type EvalCheckKind = EvalCheck["kind"];

export interface EvalCase {
  id: string;
  /** The task; for a multi-turn case, its turns joined for display. */
  task: string;
  /**
   * A conversation: each turn is sent after the previous answer, in one
   * trace, with the history (so memory and chat behaviour can be tested).
   * Checks look at the last answer; cost, tokens and turns cover all of it.
   */
  turns?: string[];
  /** Agent for this case; overrides the suite's (and --agent). */
  agent?: string;
  /**
   * Run this workflow (.forge/workflows) on the task instead of an agent; checks look at its final
   * text outputs (joined) and, with `finalOutputs`, at which declared outputs it produced.
   */
  workflow?: string;
  expect: EvalCheck[];
  /** Abort the case after this many seconds. */
  timeoutSeconds?: number;
}

export interface EvalSuite {
  name: string;
  description?: string;
  /** Default agent for cases that name none (default "assistant"). */
  agent?: string;
  /** Default workflow: cases that name no agent run it (see EvalCase.workflow). */
  workflow?: string;
  /** Model for the cases' top-level agent, replacing the agent's own (delegates keep theirs); a workflow case's every agent step. */
  model?: string;
  /** Model that grades `judge` checks (default: the workspace default model). */
  judgeModel?: string;
  /** Run every case this many times (models are not deterministic). */
  repeat?: number;
  concurrency?: number;
  timeoutSeconds?: number;
  cases: EvalCase[];
  file?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHECK_KINDS: readonly EvalCheckKind[] = ["contains", "notContains", "equals", "regex", "toolCalled", "toolNotCalled", "maxCostUsd", "maxTokens", "maxTurns", "maxSeconds", "maxChars", "minChars", "status", "finalOutputs", "judge"];
/** Keys allowed next to a check's own key. */
const MODIFIERS: Partial<Record<EvalCheckKind, readonly string[]>> = {
  contains: ["ignoreCase"],
  notContains: ["ignoreCase"],
  equals: ["ignoreCase"],
  regex: ["flags"],
  maxChars: ["output"],
  minChars: ["output"],
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function strings(v: unknown, at: string): string[] {
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || !list.every((s) => typeof s === "string" && s.length > 0)) throw new ValidationError(`${at} must be a non-empty string or a list of them`);
  return list as string[];
}

function positive(v: unknown, at: string, integer = false): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || (integer && !Number.isInteger(v))) {
    throw new ValidationError(`${at} must be a positive ${integer ? "integer" : "number"}`);
  }
  return v;
}

export function parseCheck(raw: unknown, at: string): EvalCheck {
  if (!isObj(raw)) throw new ValidationError(`${at} must be a mapping such as { contains: "text" }`);
  const keys = Object.keys(raw);
  const kinds = keys.filter((k): k is EvalCheckKind => (CHECK_KINDS as readonly string[]).includes(k));
  if (kinds.length !== 1) throw new ValidationError(`${at} needs exactly one of ${CHECK_KINDS.join(", ")} (got ${keys.join(", ") || "nothing"})`);
  const kind = kinds[0] as EvalCheckKind;
  const extra = keys.filter((k) => k !== kind && !(MODIFIERS[kind] ?? []).includes(k));
  if (extra.length > 0) throw new ValidationError(`${at}: unexpected ${extra.join(", ")} next to ${kind}`);
  const v = raw[kind];
  const ignoreCase = raw["ignoreCase"];
  if (ignoreCase !== undefined && typeof ignoreCase !== "boolean") throw new ValidationError(`${at}.ignoreCase must be true or false`);
  const at2 = `${at}.${kind}`;
  switch (kind) {
    case "contains":
    case "notContains":
      return { kind, values: strings(v, at2), ignoreCase: ignoreCase === true };
    case "equals":
      if (typeof v !== "string") throw new ValidationError(`${at2} must be a string`);
      return { kind, value: v, ignoreCase: ignoreCase === true };
    case "regex": {
      const flags = raw["flags"] ?? "";
      if (typeof v !== "string" || !v) throw new ValidationError(`${at2} must be a regular expression (string)`);
      if (typeof flags !== "string" || !/^[imsu]*$/.test(flags)) throw new ValidationError(`${at}.flags may only use i, m, s, u`);
      try {
        new RegExp(v, flags);
      } catch (err) {
        throw new ValidationError(`${at2}: ${errorMessage(err)}`);
      }
      return { kind, pattern: v, flags };
    }
    case "toolCalled":
    case "toolNotCalled":
      return { kind, tools: strings(v, at2) };
    case "maxCostUsd":
    case "maxSeconds":
      return { kind, value: positive(v, at2) };
    case "maxTokens":
    case "maxTurns":
      return { kind, value: positive(v, at2, true) };
    case "maxChars":
    case "minChars": {
      const output = raw["output"];
      if (output !== undefined && (typeof output !== "string" || !output.trim())) throw new ValidationError(`${at}.output must be a declared output's label or step id`);
      return { kind, value: positive(v, at2, true), ...(typeof output === "string" ? { output: output.trim() } : {}) };
    }
    case "status":
      if (typeof v !== "string" || !(RUN_STATUSES as readonly string[]).includes(v)) throw new ValidationError(`${at2} must be one of ${RUN_STATUSES.join(", ")}`);
      return { kind, value: v as EvalRunStatus };
    case "finalOutputs":
      if (v === "all") return { kind, names: "all" };
      return { kind, names: strings(v, at2) };
    case "judge":
      if (typeof v !== "string" || !v.trim()) throw new ValidationError(`${at2} must be a rubric (non-empty string)`);
      return { kind, rubric: v.trim() };
  }
}

export function parseEvalSuite(text: string, file?: string): EvalSuite {
  const where = file ? ` (${file})` : "";
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new ValidationError(`eval suite${where}: invalid YAML: ${errorMessage(err)}`);
  }
  if (!isObj(raw)) throw new ValidationError(`eval suite${where}: must be a mapping`);
  const at = `eval suite${where}`;
  if (typeof raw["name"] !== "string" || !ID_RE.test(raw["name"])) throw new ValidationError(`${at}: "name" must match ${ID_RE}`);
  if (!Array.isArray(raw["cases"]) || raw["cases"].length === 0) throw new ValidationError(`${at}: "cases" must be a non-empty list`);
  const optName = (key: string): string | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v.trim()) throw new ValidationError(`${at}: "${key}" must be a non-empty string`);
    return v.trim();
  };
  const optInt = (o: Obj, key: string, where2: string): number | undefined => (o[key] === undefined ? undefined : positive(o[key], `${where2}.${key}`, true));

  const seen = new Set<string>();
  const cases = raw["cases"].map((c: unknown, i: number): EvalCase => {
    const cat = `${at}: cases[${i}]`;
    if (!isObj(c)) throw new ValidationError(`${cat} must be a mapping`);
    if (typeof c["id"] !== "string" || !ID_RE.test(c["id"])) throw new ValidationError(`${cat}.id must match ${ID_RE}`);
    if (seen.has(c["id"])) throw new ValidationError(`${cat}: duplicate case id "${c["id"]}"`);
    seen.add(c["id"]);
    const turnsRaw = c["turns"];
    if (turnsRaw !== undefined && c["task"] !== undefined) throw new ValidationError(`${cat}: give either task or turns, not both`);
    let turns: string[] | undefined;
    if (turnsRaw !== undefined) {
      if (!Array.isArray(turnsRaw) || turnsRaw.length === 0 || !turnsRaw.every((t) => typeof t === "string" && t.trim())) {
        throw new ValidationError(`${cat}.turns must be a non-empty list of messages`);
      }
      turns = turnsRaw as string[];
    } else if (typeof c["task"] !== "string" || !c["task"].trim()) throw new ValidationError(`${cat}.task must be a non-empty string (or give turns: [...])`);
    const expectRaw = c["expect"] ?? [];
    if (!Array.isArray(expectRaw)) throw new ValidationError(`${cat}.expect must be a list of checks`);
    const task = turns ? turns.join(" ⏎ ") : (c["task"] as string);
    const out: EvalCase = { id: c["id"], task, ...(turns ? { turns } : {}), expect: expectRaw.map((e, j) => parseCheck(e, `${cat}.expect[${j}]`)) };
    if (c["agent"] !== undefined) {
      if (typeof c["agent"] !== "string" || !c["agent"]) throw new ValidationError(`${cat}.agent must be an agent name`);
      out.agent = c["agent"];
    }
    if (c["workflow"] !== undefined) {
      if (typeof c["workflow"] !== "string" || !ID_RE.test(c["workflow"])) throw new ValidationError(`${cat}.workflow must be a workflow name`);
      if (out.agent) throw new ValidationError(`${cat}: give either agent or workflow, not both`);
      out.workflow = c["workflow"];
    }
    const timeout = c["timeoutSeconds"] === undefined ? undefined : positive(c["timeoutSeconds"], `${cat}.timeoutSeconds`);
    if (timeout !== undefined) out.timeoutSeconds = timeout;
    const unknown = Object.keys(c).filter((k) => !["id", "task", "turns", "agent", "workflow", "expect", "timeoutSeconds"].includes(k));
    if (unknown.length > 0) throw new ValidationError(`${cat}: unknown field(s) ${unknown.join(", ")}`);
    return out;
  });

  const suite: EvalSuite = { name: raw["name"], cases };
  const description = optName("description");
  if (description) suite.description = description;
  for (const key of ["agent", "workflow", "model", "judgeModel"] as const) {
    const v = optName(key);
    if (v) suite[key] = v;
  }
  if (suite.workflow && !ID_RE.test(suite.workflow)) throw new ValidationError(`${at}: "workflow" must be a workflow name`);
  // A case runs a workflow when it names one, or names no agent in a suite that has one.
  for (const [i, c] of cases.entries()) {
    const workflow = c.workflow ?? (c.agent ? undefined : suite.workflow);
    if (workflow && c.turns) throw new ValidationError(`${at}: cases[${i}] runs workflow ${workflow}: it takes one task, not turns`);
    if (!workflow && c.expect.some((e) => e.kind === "finalOutputs")) throw new ValidationError(`${at}: cases[${i}]: finalOutputs is for a case that runs a workflow`);
  }
  const repeat = optInt(raw, "repeat", at);
  if (repeat !== undefined) suite.repeat = repeat;
  const concurrency = optInt(raw, "concurrency", at);
  if (concurrency !== undefined) suite.concurrency = concurrency;
  if (raw["timeoutSeconds"] !== undefined) suite.timeoutSeconds = positive(raw["timeoutSeconds"], `${at}.timeoutSeconds`);
  const unknown = Object.keys(raw).filter((k) => !["name", "description", "agent", "workflow", "model", "judgeModel", "repeat", "concurrency", "timeoutSeconds", "cases"].includes(k));
  if (unknown.length > 0) throw new ValidationError(`${at}: unknown field(s) ${unknown.join(", ")}`);
  if (file) suite.file = file;
  return suite;
}

export interface LoadedEvalSuites {
  suites: EvalSuite[];
  errors: { file: string; message: string }[];
}

/** Read every `*.yaml` / `*.yml` suite in `dir` (missing dir = none). */
export async function loadEvalSuites(dir: string): Promise<LoadedEvalSuites> {
  const out: LoadedEvalSuites = { suites: [], errors: [] };
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch {
    return out;
  }
  const byName = new Map<string, string>();
  for (const n of names) {
    const file = join(dir, n);
    try {
      const suite = parseEvalSuite(await readFile(file, "utf8"), file);
      const prev = byName.get(suite.name);
      if (prev) {
        out.errors.push({ file, message: `suite name "${suite.name}" is already used by ${prev}` });
        continue;
      }
      byName.set(suite.name, file);
      out.suites.push(suite);
    } catch (err) {
      out.errors.push({ file, message: errorMessage(err) });
    }
  }
  return out;
}
