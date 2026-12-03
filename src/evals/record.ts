import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Document, isMap, isSeq, parseDocument, type YAMLSeq } from "yaml";
import { ValidationError } from "../core/errors.js";
import { parseEvalSuite } from "./suite.js";

/** What a recorded run contributes to a new eval case. */
export interface RecordedRun {
  task: string;
  /** Every user turn, oldest first, when the trace holds a conversation (forge chat). */
  messages?: string[];
  agent: string;
  traceId: string;
  startedAt: string;
  status: string;
  /** Whole trace (sub-agents included). */
  costUsd: number;
  /** Part of costUsd an offline provider made up (echo, scripted): not a real cost to check against. */
  simulatedCostUsd?: number;
  turns: number;
  output?: string;
  /** Tools that ran, for the comment. */
  tools: string[];
}

export interface AddedCase {
  file: string;
  id: string;
  created: boolean;
  expect: Record<string, unknown>[];
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** `What does this repo do?` → `what-does-this-repo-do`. */
export function caseIdFor(task: string, taken: readonly string[]): string {
  const slug = task
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  // At most 48 characters, cut at a word boundary when one is near.
  const cut = slug.length <= 48 ? slug : slug.slice(0, slug.lastIndexOf("-", 48) >= 24 ? slug.lastIndexOf("-", 48) : 48);
  const base = cut.replace(/-+$/, "") || "case";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * Limits that hold for the recorded run with some room: 1.5× its cost (2 significant digits, rounded up)
 * and 2 more turns. No cost limit from a run whose cost was (partly) simulated: it is not what a real run costs.
 */
export function startingChecks(run: Pick<RecordedRun, "costUsd" | "turns" | "simulatedCostUsd">): Record<string, unknown>[] {
  const checks: Record<string, unknown>[] = [];
  if (run.costUsd > 0 && !run.simulatedCostUsd) {
    const cap = run.costUsd * 1.5;
    const digits = Math.max(0, 1 - Math.floor(Math.log10(cap)));
    checks.push({ maxCostUsd: Math.ceil(cap * 10 ** digits) / 10 ** digits });
  }
  checks.push({ maxTurns: Math.max(1, run.turns) + 2 });
  return checks;
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * The suite text with `item` appended to its block `cases:` list as text, so
 * everything else (line widths, flow lists, blank lines, comments, CRLF line
 * endings) stays byte for byte; undefined when the list is not a block list
 * this can extend safely.
 */
function appendCaseText(text: string, cases: YAMLSeq, item: Record<string, unknown>, comment: string): string | undefined {
  const items = cases.items as { range?: [number, number, number] | null }[];
  const first = items[0]?.range;
  const last = items.at(-1)?.range;
  const end = cases.range?.[1];
  if (cases.flow || !first || !last || end === undefined) return undefined;
  const lineStart = text.lastIndexOf("\n", first[0] - 1) + 1;
  const dash = /^( *)- +$/.exec(text.slice(lineStart, first[0]));
  if (!dash) return undefined;
  const indent = dash[1] ?? "";
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const one = new Document([item]);
  const node = (one.contents as YAMLSeq).items[0] as { commentBefore?: string };
  node.commentBefore = comment;
  const lines = one
    .toString({ lineWidth: 0 })
    .replace(/\n+$/, "")
    .split("\n")
    .map((l) => (l ? indent + l : l));
  // Keep the file's rhythm: a blank line between cases if the last two have one.
  const between = items.length > 1 ? text.slice(items.at(-2)?.range?.[1] ?? last[0], last[0]) : "";
  const gap = items.length > 1 && /\n[ \t]*\r?\n/.test(`\n${between}`) ? nl : "";
  const head = text.slice(0, end);
  const lead = head.endsWith("\n") ? "" : nl;
  return `${head}${lead}${gap}${lines.join(nl)}${nl}${text.slice(end)}`;
}

/**
 * Append a case built from a recorded run to `.forge/evals/<suite>.yaml`
 * (created when missing). An existing file only gains the new case's lines —
 * the rest is left byte for byte (re-serialized only if its `cases` list is a
 * flow list); the result must still be a valid suite with every earlier case
 * unchanged, or nothing is written.
 */
export async function addRecordedCase(evalsDir: string, suite: string, run: RecordedRun, opts: { id?: string; file?: string } = {}): Promise<AddedCase> {
  if (!ID_RE.test(suite)) throw new ValidationError(`suite name must match ${ID_RE}`);
  if (opts.id !== undefined && !ID_RE.test(opts.id)) throw new ValidationError(`case id must match ${ID_RE}`);
  const file = opts.file ?? join(evalsDir, `${suite}.yaml`);
  const created = !existsSync(file);
  const original = created ? undefined : await readFile(file, "utf8");
  // A new file is built as data, so names like 2026 or null stay strings.
  const doc =
    original === undefined
      ? new Document({ name: suite, description: "Cases recorded from real runs (forge eval add)", agent: run.agent, cases: [] })
      : parseDocument(original);
  if (doc.errors.length) throw new ValidationError(`${file}: invalid YAML: ${doc.errors[0]?.message}`);
  if (doc.get("name") !== suite) throw new ValidationError(`${file} defines suite "${String(doc.get("name"))}", not "${suite}"`);
  const cases = doc.get("cases", true);
  if (!isSeq(cases)) throw new ValidationError(`${file}: "cases" must be a list`);
  const taken = cases.items.flatMap((c) => (isMap(c) && typeof c.get("id") === "string" ? [c.get("id") as string] : []));
  const conversation = run.messages && run.messages.length > 1 ? run.messages : undefined;
  const id = opts.id ?? caseIdFor(conversation ? (conversation[0] as string) : run.task, taken);
  if (taken.includes(id)) throw new ValidationError(`suite "${suite}" already has a case "${id}" (use --id)`);

  const expect = startingChecks(run);
  const suiteAgent = doc.get("agent");
  const item = {
    id,
    ...(conversation ? { turns: conversation } : { task: run.task }),
    ...(run.agent !== (typeof suiteAgent === "string" ? suiteAgent : "assistant") ? { agent: run.agent } : {}),
    expect,
  };
  const answer = run.output ? oneLine(run.output, 200) : "";
  const comment = [
    ` Recorded from trace ${run.traceId} (${run.agent}, ${run.startedAt.slice(0, 16).replace("T", " ")}, ${run.status}, $${run.costUsd.toFixed(4)}${run.simulatedCostUsd ? " simulated" : ""}, ${run.turns} turn${run.turns === 1 ? "" : "s"}${run.tools.length ? `, tools: ${run.tools.join(", ")}` : ""})`,
    ...(answer ? [` answer: ${answer}`] : []),
    " TODO: add checks for what a correct answer must contain, e.g. - contains: \"…\" or - judge: \"…\"",
  ].join("\n");
  let text = original === undefined ? undefined : appendCaseText(original, cases, item, comment);
  if (text === undefined) {
    // A new file, or a flow `cases: [...]` list: write the document (no line folding; CRLF kept).
    const node = doc.createNode(item) as { commentBefore?: string };
    node.commentBefore = comment;
    cases.items.push(node);
    cases.flow = false;
    text = doc.toString({ lineWidth: 0 });
    if (original?.includes("\r\n")) text = text.replace(/\r?\n/g, "\r\n");
  }
  // Never write a suite that no longer loads, or one whose earlier cases changed.
  const after = parseEvalSuite(text, file);
  if (original !== undefined) {
    const before = parseEvalSuite(original, file);
    const unchanged = JSON.stringify(before) === JSON.stringify({ ...after, cases: after.cases.slice(0, -1) });
    if (!unchanged || after.cases.at(-1)?.id !== id) {
      throw new ValidationError(`${file}: could not add the case without changing the rest of the file; add it by hand:\n${new Document([item]).toString({ lineWidth: 0 })}`);
    }
  }
  await mkdir(evalsDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file);
  return { file, id, created, expect };
}
