// Builds a realistic agent-forge workspace from real (offline, scripted) runs: delegation,
// a compacted long session, a workflow, memory, budgets and two eval runs.
// Usage: npx tsx scripts/demo-workspace.mts <dir>
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli/main.ts";
import {
  Forge,
  ScriptedProvider,
  defineTool,
  parseEvalSuite,
  requireString,
  runEvalSuite,
  saveEvalRun,
  syntheticSource,
  type ScriptedReply,
} from "../src/index.ts";
import { runResearchTeam, scriptedBrain } from "../examples/research-team.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: make-workspace <dir>");
await rm(dir, { recursive: true, force: true });
await mkdir(dir, { recursive: true });
await cp(join(dirname(fileURLToPath(import.meta.url)), "..", "src"), join(dir, "src"), { recursive: true });
const quiet = { out: () => {}, err: () => {}, cwd: dir, env: {}, color: false };

await main(["init", "--template", "team"], quiet);
await main(["budget", "set", "--scope", "agent", "--agent", "explorer", "--window", "day", "--max-usd", "0.5"], quiet);

// 1) multi-agent delegation with real file tools
await runResearchTeam(scriptedBrain(), dir);

// 2) a long tool session with aggressive compaction (context.compact events)
const files = new Map<string, string>();
for (let i = 0; i < 24; i++) files.set(`mod${i}.ts`, syntheticSource(500 + i, i === 7 ? 9000 : 2500));
const read = defineTool(
  { name: "read_module", description: "Read a module", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  (input) => files.get(requireString(input, "path")) ?? "missing",
);
let n = 0;
const provider = new ScriptedProvider((): string | ScriptedReply => {
  n++;
  if (n <= 24) return { content: [{ type: "tool_use", id: `r${n}`, name: "read_module", input: { path: `mod${n - 1}.ts` } }] };
  return "All 24 modules implement scoring helpers; mod7 is the largest and holds the clamping edge cases.";
});
const forge = await Forge.open({ root: dir, provider, context: "aggressive", userSkills: false });
await forge.run({ name: "explorer", instructions: "Read every module, then summarize.", tools: [read], maxTurns: 30 }, "Survey all modules and summarize them");
await forge.memory.add({ text: "The scoring modules clamp negative scores to zero", scope: "project", kind: "fact", importance: 4 });
await forge.memory.add({ text: "The team prefers concise reports with file paths", scope: "global", kind: "preference" });
await forge.close();

// 3) a few simple runs and a workflow run
await main(["run", "--provider", "echo", "--json", "What does this repository do?"], quiet);
await main(["run", "--provider", "echo", "--json", "List the main modules"], quiet);
await main(["workflow", "run", "report", "How are budgets enforced?", "--provider", "echo", "--json"], quiet);
await main(["memory", "add", "Budgets are enforced before every model call", "--scope", "project", "--kind", "fact"], quiet);
// 3b) an agent that loads a skill before answering (skill usage on the Skills page)
let step = 0;
const skilled = new ScriptedProvider((): string | ScriptedReply => {
  step++;
  if (step === 1) return { content: [{ type: "tool_use", id: "s1", name: "load_skill", input: { name: "research-report" } }] };
  return "Report outline: question, findings with sources, open questions.";
});
const forgeSkilled = await Forge.open({ root: dir, provider: skilled, userSkills: false });
await forgeSkilled.run("assistant", "Outline a research report on our budget enforcement");
await forgeSkilled.close();

// 4) an eval suite run twice: a baseline that misses two answers, then a run that gets them
const faq = [
  "name: faq",
  "description: Support answers from the FAQ stay correct and cheap",
  "cases:",
  "  - id: refund-window",
  "    task: How many days do customers have to ask for a refund?",
  "    expect: [{ contains: 30 days }, { notContains: 60 days }, { maxCostUsd: 0.05 }]",
  "  - id: opening-hours",
  "    task: When is the support desk open?",
  "    expect: [{ regex: '9(:00)? ?(am)?.{1,6}5(:00)? ?(pm)?', flags: i }]",
  "  - id: escalation",
  "    task: A customer is angry that their refund is late. What do we do?",
  "    expect: [{ judge: Apologizes and gives a concrete next step }]",
  "  - id: shipping",
  "    task: Do we ship to Canada?",
  "    expect: [{ contains: Canada }, { maxTurns: 2 }]",
  "",
].join("\n");
await writeFile(join(dir, ".forge", "evals", "faq.yaml"), faq);
const suite = parseEvalSuite(faq);
for (const [label, fixed] of [["baseline", false], ["faq skill", true]] as const) {
  const brain = new ScriptedProvider((req): string => {
    const user = req.messages.findLast((m) => m.role === "user")?.content.map((b) => (b.type === "text" ? b.text : "")).join("") ?? "";
    if (req.system.some((b) => b.text.includes("You grade one answer"))) return user.includes("sorry") ? "PASS\nApologizes and offers to escalate to billing today." : "FAIL\nNo apology and no next step.";
    if (user.includes("refund?")) return fixed ? "Customers have 30 days to ask for a refund." : "Customers have 60 days to ask for a refund.";
    if (user.includes("open")) return "The support desk is open 9am-5pm, Monday to Friday.";
    if (user.includes("angry")) return fixed ? "We're sorry for the delay — escalate the ticket to billing and reply within 24 hours." : "Refunds take time.";
    return "Yes, we ship to Canada and the US.";
  });
  const f = await Forge.open({ root: dir, provider: brain, userSkills: false });
  const record = await runEvalSuite(f, suite, { label, settings: { provider: "scripted", context: "balanced" } });
  await saveEvalRun(join(dir, ".forge"), record);
  await f.close();
}
// The ecosystem side: an AGENTS.md an agent reads, a catalog MCP server, an installed plugin.
await writeFile(join(dir, "AGENTS.md"), "# Working agreements\n\nCite file paths. Keep answers short.\n");
await writeFile(join(dir, ".forge", "agents", "support.md"), "---\nname: support\ndescription: Answers customer questions from the FAQ\nprojectInstructions: true\n---\nAnswer from the FAQ.\n");
const io = { out: () => {}, err: (s: string) => console.error(s), cwd: dir, env: {}, color: false };
await main(["mcp", "add", "time", "--root", dir], io);
const pluginSrc = join(dir, "..", `${dir.split(/[\\/]/).at(-1)}-plugin-src`);
await rm(pluginSrc, { recursive: true, force: true });
await mkdir(join(pluginSrc, ".claude-plugin"), { recursive: true });
await mkdir(join(pluginSrc, "skills", "meeting-minutes"), { recursive: true });
await writeFile(join(pluginSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "minutes", version: "1.0.0", description: "Meeting minutes from a transcript" }));
await writeFile(join(pluginSrc, "skills", "meeting-minutes", "SKILL.md"), "---\nname: meeting-minutes\ndescription: Turn a meeting transcript into minutes with decisions and owners\n---\nList decisions first, then action items with owners.\n");
await main(["plugin", "add", pluginSrc, "--root", dir], io);
await rm(pluginSrc, { recursive: true, force: true });
console.log("workspace ready:", dir);
