/**
 * Measured output sizes of the code-navigation tools on a real repository:
 * what each call would put into the model's context. Facts about tool
 * outputs, not a model of agent behaviour. Token counts are agent-forge's
 * heuristic estimates.
 *
 *   npx tsx scripts/navigation-sizes.mts [repo-root] [query] [symbol]
 */
import { EventBus, estimateTokens, fsTools, repoMapTool, type Tool } from "../src/index.js";

const root = process.argv[2] ?? process.cwd();
const query = process.argv[3] ?? "budget enforcement";
const symbol = process.argv[4] ?? "BudgetGuard";
const events = new EventBus().withContext({ traceId: "t", runId: "r", agent: "a" });
const ctx = { traceId: "t", runId: "r", agent: "a", events };

const tools = new Map<string, Tool>([...fsTools({ root }), repoMapTool({ root })].map((t) => [t.spec.name, t]));
async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const out = await tools.get(name)!.run(input, ctx);
  return typeof out === "string" ? out : out.content;
}

const rows: [string, string][] = [];
const measure = async (label: string, name: string, input: Record<string, unknown>) => {
  const text = await call(name, input);
  const capped = /more entries omitted/.test(text) ? " (hit the 200-entry cap)" : /… \d+ more files/.test(text) ? " (rest omitted at max_tokens)" : "";
  rows.push([label, `${estimateTokens(text).toLocaleString("en-US")} tokens, ${text.split("\n").length} lines${capped}`]);
  return text;
};

await measure("list_files depth 3", "list_files", { depth: 3 });
await measure("list_files depth 6", "list_files", { depth: 6 });
await measure("repo_map (whole repo, max_tokens 8000)", "repo_map", { max_tokens: 8000 });
const ranked = await measure(`repo_map query "${query}" (max_tokens 600)`, "repo_map", { query, max_tokens: 600 });
await measure(`search_text "${symbol}"`, "search_text", { pattern: symbol });
const top = ranked.split("\n")[0]?.split(":")[0];
if (top) await measure(`read_file ${top} (top repo_map hit)`, "read_file", { path: top });

console.log(`| Call on ${root.split("/").pop()} | Output |\n| --- | --- |`);
for (const [label, size] of rows) console.log(`| ${label} | ${size} |`);
console.log(`\nTop repo_map hits for "${query}":\n${ranked.split("\n").slice(0, 3).map((l) => `  ${l.slice(0, 110)}`).join("\n")}`);
