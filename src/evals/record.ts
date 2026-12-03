import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMap, isSeq, parseDocument, YAMLMap } from "yaml";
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

/** Limits that hold for the recorded run with some room: 1.5× its cost (2 significant digits, rounded up) and 2 more turns. */
export function startingChecks(run: Pick<RecordedRun, "costUsd" | "turns">): Record<string, unknown>[] {
  const checks: Record<string, unknown>[] = [];
  if (run.costUsd > 0) {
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
 * Append a case built from a recorded run to `.forge/evals/<suite>.yaml`
 * (created when missing). Comments and formatting of an existing file are
 * kept; the result must still be a valid suite or nothing is written.
 */
export async function addRecordedCase(evalsDir: string, suite: string, run: RecordedRun, opts: { id?: string; file?: string } = {}): Promise<AddedCase> {
  if (!ID_RE.test(suite)) throw new ValidationError(`suite name must match ${ID_RE}`);
  if (opts.id !== undefined && !ID_RE.test(opts.id)) throw new ValidationError(`case id must match ${ID_RE}`);
  const file = opts.file ?? join(evalsDir, `${suite}.yaml`);
  const created = !existsSync(file);
  const doc = created ? parseDocument(`name: ${suite}\ndescription: Cases recorded from real runs (forge eval add)\nagent: ${run.agent}\ncases: []\n`) : parseDocument(await readFile(file, "utf8"));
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
  const node = doc.createNode({
    id,
    ...(conversation ? { turns: conversation } : { task: run.task }),
    ...(run.agent !== (typeof suiteAgent === "string" ? suiteAgent : "assistant") ? { agent: run.agent } : {}),
    expect,
  }) as YAMLMap;
  const answer = run.output ? oneLine(run.output, 200) : "";
  node.commentBefore = [
    ` Recorded from trace ${run.traceId} (${run.agent}, ${run.startedAt.slice(0, 16).replace("T", " ")}, ${run.status}, $${run.costUsd.toFixed(4)}, ${run.turns} turn${run.turns === 1 ? "" : "s"}${run.tools.length ? `, tools: ${run.tools.join(", ")}` : ""})`,
    ...(answer ? [` answer: ${answer}`] : []),
    " TODO: add checks for what a correct answer must contain, e.g. - contains: \"…\" or - judge: \"…\"",
  ].join("\n");
  cases.items.push(node);
  cases.flow = false;
  const text = String(doc);
  parseEvalSuite(text, file); // never write a suite that no longer loads
  await mkdir(evalsDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, file);
  return { file, id, created, expect };
}
