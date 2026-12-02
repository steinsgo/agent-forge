/**
 * End-to-end example: a lead agent delegates codebase exploration to two
 * worker agents that use real (read-only) file tools on this repository, then
 * writes a short report. Runs fully offline with a scripted "brain"; pass
 * `--live` with ANTHROPIC_API_KEY set to use Claude instead.
 *
 *   npx tsx examples/research-team.ts            # offline, deterministic
 *   npx tsx examples/research-team.ts --live     # real model (costs money)
 *
 * Traces, run index and cost ledger are written to .forge/ in the repo root,
 * so `forge runs`, `forge trace latest` and `forge dashboard` show the result.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentRuntime,
  AnthropicProvider,
  CostLedger,
  EventBus,
  ScriptedProvider,
  TraceRecorder,
  defineAgent,
  ensureWorkspace,
  formatUsd,
  fsTools,
  hasAnthropicCredentials,
  runSupervisor,
  workspacePaths,
  type ModelProvider,
  type ModelRequest,
  type ScriptedReply,
} from "../src/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Scripted policy standing in for the model: decides by agent + turn, reads real tool output. */
export function scriptedBrain(): ScriptedProvider {
  return new ScriptedProvider((req: ModelRequest): string | ScriptedReply => {
    const agent = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "";
    const toolResults = req.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    const turn = toolResults.length;
    const lastResult = toolResults.at(-1)?.type === "tool_result" ? (toolResults.at(-1) as { content: string }).content : "";
    const use = (name: string, input: Record<string, unknown>): ScriptedReply => ({
      content: [{ type: "tool_use", id: `${agent}_${turn}`, name, input }],
    });

    if (agent === "lead") {
      if (turn === 0) return use("delegate", { agent: "cartographer", task: "Map the top-level modules under src/ and say what each is for." });
      if (turn === 1) return use("delegate", { agent: "auditor", task: "Find TODO/FIXME markers and summarize the test coverage layout." });
      const [map, audit] = toolResults.map((r) => (r.type === "tool_result" ? r.content : ""));
      return `# Repository report\n\n## Module map\n${map}\n\n## Audit\n${audit}\n\nRecommendation: start with docs/ARCHITECTURE.md, then src/agents/runtime.ts.`;
    }
    if (agent === "cartographer") {
      if (turn === 0) return use("list_files", { path: "src", depth: 1 });
      if (turn === 1) return use("read_file", { path: "src/index.ts" });
      const listing = (toolResults[0]?.type === "tool_result" ? toolResults[0].content : "").split("\n");
      const modules = listing.filter((l) => l.endsWith("/")).map((l) => l.replace(/^src\//, "").replace(/\/$/, ""));
      return `Found ${modules.length} modules: ${modules.join(", ")}. The public API is re-exported from src/index.ts (${lastResult.split("\n").length} lines).`;
    }
    if (agent === "auditor") {
      if (turn === 0) return use("search_text", { pattern: "TODO|FIXME", path: "src", glob: ".ts" });
      if (turn === 1) return use("search_text", { pattern: "^describe\\(", path: "src", glob: ".test.ts" });
      const todos = toolResults[0]?.type === "tool_result" ? toolResults[0].content : "";
      const suites = (toolResults[1]?.type === "tool_result" ? toolResults[1].content : "").split("\n").filter(Boolean);
      const todoCount = todos === "No matches." ? 0 : todos.split("\n").length;
      const files = new Set(suites.map((s) => s.split(":")[0]));
      return `${todoCount} TODO/FIXME markers in src/. ${suites.length} test suites across ${files.size} colocated *.test.ts files.`;
    }
    return "(no script for this agent)";
  });
}

export async function runResearchTeam(provider: ModelProvider, root = ROOT) {
  const paths = await ensureWorkspace(workspacePaths(root));
  const bus = new EventBus();
  const recorder = new TraceRecorder(paths).attach(bus);
  const ledger = new CostLedger(paths.ledgerFile).attach(bus);
  const runtime = new AgentRuntime({ provider, bus });
  const readOnly = fsTools({ root });

  const lead = defineAgent({
    name: "lead",
    instructions: "[lead] You coordinate a small research team. Delegate exploration; never read files yourself. Write a concise report.",
  });
  const cartographer = defineAgent({
    name: "cartographer",
    description: "maps the module structure of a codebase",
    instructions: "[cartographer] Map the codebase structure with list_files/read_file. Answer in 2-4 sentences.",
    tools: readOnly,
    maxTurns: 8,
  });
  const auditor = defineAgent({
    name: "auditor",
    description: "finds TODOs and summarizes tests",
    instructions: "[auditor] Use search_text to audit the codebase. Answer in 2-4 sentences.",
    tools: readOnly,
    maxTurns: 8,
  });

  const result = await runSupervisor(runtime, lead, [cartographer, auditor], "Give me a quick orientation report on this repository.");
  recorder.detach();
  ledger.detach();
  return result;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const live = process.argv.includes("--live");
  if (live && !hasAnthropicCredentials()) {
    console.error("--live needs ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN).");
    process.exit(1);
  }
  const provider = live ? new AnthropicProvider() : scriptedBrain();
  const r = await runResearchTeam(provider);
  console.log(r.result.output);
  console.log(
    `\n— trace ${r.traceId}: ${r.modelCalls} model calls, ${formatUsd(r.totalCostUsd)}${live ? "" : " (simulated at list price)"}; lead used ${r.result.turns} turns`,
  );
  console.log("Inspect with: npx tsx src/cli/main.ts trace latest");
}
