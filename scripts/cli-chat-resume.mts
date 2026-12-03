/**
 * Live measurement (needs the `claude` CLI, logged in): the same three-turn
 * chat with a Claude Code agent, once resuming the CLI's session each turn
 * (what `forge chat` does) and once replaying the transcript into a fresh
 * session. Turn 1 makes the agent read a file; turn 3 asks for an exact
 * sentence from it, which only the resumed session still has in context.
 * Tokens and cost are what Claude Code reports per call.
 *
 *   npx tsx scripts/cli-chat-resume.mts [model]     # default claude-code:haiku
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forge, newId, type Message } from "../src/index.js";

const model = process.argv[2] ?? "claude-code:haiku";
const RETRY_SENTENCE = "The dispatcher retries a failed delivery at most 7 times, doubling the wait each time.";
const turns = [
  "Read notes/architecture.md and summarize it in one sentence.",
  "According to that file, which component handles retries? Answer in one line.",
  "Quote, word for word, the sentence of that file that states the retry limit.",
];

function architectureDoc(): string {
  const parts = ["# Courier service architecture", ""];
  const components = ["ingest gateway", "schema validator", "router", "dispatcher", "ledger writer", "audit trail", "metrics exporter", "admin console"];
  for (const c of components) {
    parts.push(`## ${c}`, "");
    for (let i = 0; i < 6; i++) parts.push(`The ${c} handles concern ${i + 1} of the delivery pipeline and reports its state to the metrics exporter every ${5 + i} seconds.`);
    if (c === "dispatcher") parts.push(RETRY_SENTENCE);
    parts.push("");
  }
  return parts.join("\n");
}

interface Row {
  turn: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  answer: string;
}

async function session(resume: boolean): Promise<Row[]> {
  const root = await mkdtemp(join(tmpdir(), "forge-resume-"));
  try {
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(join(root, ".forge", "agents"), { recursive: true });
    await writeFile(join(root, "notes", "architecture.md"), architectureDoc());
    await writeFile(join(root, ".forge", "agents", "pal.md"), `---\nname: pal\nmodel: ${model}\n---\nYou are a terse assistant. Answer briefly.\n`);
    const forge = await Forge.open({ root, provider: "echo", userSkills: false, bundledSkills: false, cliResumeSessions: resume });
    const rows: Row[] = [];
    try {
      const traceId = newId("trace");
      let history: Message[] = [];
      for (const [i, task] of turns.entries()) {
        const r = await forge.run("pal", task, { traceId, history });
        if (r.status !== "ok") throw new Error(`turn ${i + 1} failed: ${r.error}`);
        history = r.messages;
        const entry = (await forge.ledger?.read())?.at(-1);
        const u = entry?.usage;
        rows.push({ turn: i + 1, input: u?.inputTokens ?? 0, cacheRead: u?.cacheReadTokens ?? 0, cacheWrite: u?.cacheWriteTokens ?? 0, output: u?.outputTokens ?? 0, costUsd: entry?.costUsd ?? 0, answer: r.output.replace(/\s+/g, " ").slice(0, 90) });
      }
    } finally {
      await forge.close();
    }
    return rows;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fmt = (n: number) => n.toLocaleString("en-US");
for (const resume of [true, false]) {
  const rows = await session(resume);
  console.log(`\n### ${resume ? "Resume the CLI session (forge chat)" : "Replay the transcript into a fresh session"} — ${model}\n`);
  console.log("| Turn | Input | Cache read | Cache write | Output | Cost | Answer |\n| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) console.log(`| ${r.turn} | ${fmt(r.input)} | ${fmt(r.cacheRead)} | ${fmt(r.cacheWrite)} | ${fmt(r.output)} | $${r.costUsd.toFixed(4)} | ${r.answer} |`);
  const total = rows.reduce((a, r) => a + r.costUsd, 0);
  const exact = rows.at(-1)?.answer.includes("at most 7 times") ?? false;
  console.log(`\nTotal $${total.toFixed(4)} · turn 3 quoted the sentence exactly: ${exact ? "yes" : "no"}`);
}
