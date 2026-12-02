/**
 * Live smoke test against the real Claude API. Exits 0 with "SKIPPED" when no
 * credentials are configured, so it is safe to run anywhere.
 *
 *   ANTHROPIC_API_KEY=... npx tsx examples/live-smoke.ts [--model claude-opus-5-5]
 *
 * Verifies: request mapping, tool-use loop, usage → cost, prompt-cache fields,
 * and exact token counting via count_tokens.
 */
import {
  AgentRuntime,
  AnthropicProvider,
  AnthropicTokenCounter,
  DEFAULT_MODEL,
  EventBus,
  defineAgent,
  defineTool,
  formatUsd,
  hasAnthropicCredentials,
} from "../src/index.js";

if (!hasAnthropicCredentials()) {
  console.log("SKIPPED: set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) to run the live smoke test.");
  process.exit(0);
}

const modelFlag = process.argv.indexOf("--model");
const model = modelFlag > 0 ? (process.argv[modelFlag + 1] ?? DEFAULT_MODEL) : DEFAULT_MODEL;
const provider = new AnthropicProvider();
const bus = new EventBus();
bus.on("model.response", (e) =>
  console.log(`  model.response ${e.stopReason} in=${e.usage.inputTokens} out=${e.usage.outputTokens} cacheR=${e.usage.cacheReadTokens} cacheW=${e.usage.cacheWriteTokens} ${formatUsd(e.costUsd)}`),
);

const add = defineTool(
  {
    name: "add",
    description: "Add two integers and return the sum.",
    inputSchema: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] },
  },
  (input) => String(Number(input["a"]) + Number(input["b"])),
);
const agent = defineAgent({
  name: "smoke",
  instructions: "You are a test agent. Use the add tool for arithmetic, then reply with just the number.",
  model,
  effort: "low",
  maxTokens: 2048,
  maxTurns: 4,
  tools: [add],
});

const runtime = new AgentRuntime({ provider, bus });
const result = await runtime.run(agent, "What is 1234 + 4321? Use the tool.");
console.log(`status=${result.status} output=${JSON.stringify(result.output)} turns=${result.turns} cost=${formatUsd(result.costUsd)}`);
const exact = await new AnthropicTokenCounter(provider, model).countText("Hello, agent-forge!");
console.log(`count_tokens("Hello, agent-forge!") = ${exact}`);
process.exit(result.status === "ok" && result.output.includes("5555") ? 0 : 1);
