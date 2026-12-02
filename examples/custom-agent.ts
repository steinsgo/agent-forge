/**
 * Library example: build an agent in code with a custom tool, progressive
 * skills, memory, a context policy, a budget and full tracing — without the
 * CLI. Offline by default (scripted model); `--live` uses Claude.
 *
 *   npx tsx examples/custom-agent.ts           # offline
 *   npx tsx examples/custom-agent.ts --live    # needs ANTHROPIC_API_KEY
 */
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  AgentRuntime,
  AnthropicProvider,
  BudgetGuard,
  EventBus,
  InMemoryStore,
  ScriptedProvider,
  SkillRegistry,
  bundledSkillsDir,
  defineAgent,
  defineTool,
  formatUsd,
  hasAnthropicCredentials,
  memoryPlugin,
  presetContextPolicy,
  requireString,
  skillsPlugin,
  type ModelProvider,
} from "../src/index.js";

/** A custom tool: validate the model's input, return a string (errors become is_error results). */
export const exchangeRate = defineTool(
  {
    name: "exchange_rate",
    description: "Return the exchange rate between two ISO currency codes (demo data).",
    inputSchema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
    },
  },
  (input) => {
    const rates: Record<string, number> = { "USD:JPY": 151.2, "JPY:USD": 1 / 151.2, "USD:EUR": 0.92, "EUR:USD": 1 / 0.92 };
    const key = `${requireString(input, "from").toUpperCase()}:${requireString(input, "to").toUpperCase()}`;
    const rate = rates[key];
    if (rate === undefined) return { content: `No demo rate for ${key}`, isError: true };
    return `1 ${key.split(":")[0]} = ${rate.toFixed(4)} ${key.split(":")[1]}`;
  },
);

export async function buildAndRun(provider: ModelProvider, task = "How many yen is 250 US dollars? Remember that I usually think in yen.") {
  const bus = new EventBus();
  bus.on("tool.call", (e) => console.error(`  ⚙ ${e.tool}(${JSON.stringify(e.input)})`));
  bus.on("skill.load", (e) => console.error(`  ★ loaded skill ${e.skill}`));

  // Progressive skills from the bundled catalog; memory kept in-process for the demo.
  const skills = new SkillRegistry().addRoot(bundledSkillsDir(), { label: "bundled", precedence: 10 });
  await skills.discover();
  const memory = new InMemoryStore();
  await memory.add({ text: "Prices should be rounded to whole yen", scope: "global", kind: "preference" });

  // Budget: at most $0.25 for this run, warn at 80%.
  const budget = new BudgetGuard({ limits: [{ id: "demo", scope: "run", maxUsd: 0.25, warnAt: 0.8 }] }, { bus });

  const runtime = new AgentRuntime({ provider, bus, budget, context: presetContextPolicy("balanced") });
  const agent = defineAgent({
    name: "treasurer",
    description: "Answers money questions with live rates",
    instructions: "You answer currency questions. Use exchange_rate for every conversion and show the arithmetic.",
    effort: "low",
    maxTurns: 6,
    tools: [exchangeRate],
    plugins: [skillsPlugin(skills, { maxIndexTokens: 400 }), memoryPlugin(memory, { readScopes: ["global"], writeScope: "global" })],
  });
  const result = await runtime.run(agent, task);
  return { result, memory };
}

/** Scripted stand-in for the model so the example runs offline. */
export function scriptedTreasurer(): ScriptedProvider {
  return new ScriptedProvider([
    { content: [{ type: "tool_use", id: "fx", name: "exchange_rate", input: { from: "USD", to: "JPY" } }] },
    { content: [{ type: "tool_use", id: "mem", name: "remember", input: { text: "User thinks in yen", kind: "preference" } }] },
    "250 USD × 151.2 = 37,800 JPY (rounded to whole yen).",
  ]);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const live = process.argv.includes("--live");
  if (live && !hasAnthropicCredentials()) {
    console.error("--live needs ANTHROPIC_API_KEY");
    process.exit(1);
  }
  const { result, memory } = await buildAndRun(live ? new AnthropicProvider() : scriptedTreasurer());
  console.log(result.output);
  console.log(`\n${result.status} · ${result.turns} turns · ${formatUsd(result.costUsd)}${live ? "" : " (simulated)"}`);
  console.log("memories:", (await memory.list()).map((m) => m.text));
}
