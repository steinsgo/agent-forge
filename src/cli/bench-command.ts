import { benchmarkMarkdown, runBenchmarks, scenarioTable } from "../bench/index.js";
import { printJson, type Command } from "./commands.js";

export const benchCommand: Command = {
  usage: "bench [--quick] [--markdown]",
  summary: "Run the offline token-savings benchmark (skills, compaction, delegation, memory, caching)",
  help: "Deterministic: uses the real modules with a scripted offline model. Token counts are estimates; caching is simulated.",
  options: { quick: { type: "boolean" }, markdown: { type: "boolean" }, model: { type: "string" } },
  async run(args, io) {
    const result = await runBenchmarks({
      scale: args.values["quick"] ? "quick" : "full",
      ...(typeof args.values["model"] === "string" ? { model: args.values["model"] as string } : {}),
    });
    if (args.values["json"]) printJson(io, result);
    else if (args.values["markdown"]) io.out(benchmarkMarkdown(result));
    else for (const s of result.scenarios) io.out(`\n${s.title}\n${scenarioTable(s)}`);
    return 0;
  },
};
