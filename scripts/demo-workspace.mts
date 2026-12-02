// Builds a realistic agent-forge workspace from real (offline, scripted) runs: delegation,
// a compacted long session, a workflow, memory and budgets. Usage: npx tsx scripts/demo-workspace.mts <dir>
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli/main.ts";
import {
  Forge,
  ScriptedProvider,
  defineTool,
  requireString,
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
console.log("workspace ready:", dir);
