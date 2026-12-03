import { join } from "node:path";
import { describeFileError } from "../storage/workspace.js";
import { ValidationError } from "../core/errors.js";
import { Forge, type ForgeOptions } from "../forge.js";
import { checkpointPath, fileCheckpoint } from "../orchestration/checkpoint.js";
import { buildWorkflow, loadWorkflowFiles } from "../orchestration/workflow-file.js";
import { parseProviderFlags, providerOptions } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, printWarnings, printWorkspaceWarnings } from "./session.js";
import { formatUsd } from "../pricing/models.js";
import { initTeamHint, printJson, resolvePaths, type Command } from "./commands.js";
import { formatDuration, simulatedNote, style, table, truncate } from "./format.js";

export const workflowCommand: Command = {
  usage: 'workflow [list|show <name>|run <name> "<task>"] [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode] [--concurrency N] [--resume] [--yes]',
  summary: "Run declarative multi-agent workflows from .forge/workflows/*.yaml",
  help:
    "Nodes reference agents from .forge/agents (or the built-in assistant). Prompts may use {{task}} and {{<node id>}}.\n" +
    "Progress is checkpointed per (workflow, task); --resume re-uses nodes that already succeeded.",
  options: { ...providerOptions, concurrency: { type: "string" }, resume: { type: "boolean" }, yes: { type: "boolean", short: "y" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const [action = "list", name, ...taskParts] = args.positionals;
    const { workflows, errors } = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
    for (const e of errors) {
      const d = describeFileError(paths.root, e.file, e.message);
      io.err(`warning: ${d.file}: ${d.message}`);
    }

    if (action === "list") {
      if (args.values["json"]) printJson(io, workflows);
      else if (workflows.length === 0) io.out(`No workflows yet. ${initTeamHint(paths, io)} adds one to start from (.forge/workflows/report.yaml: research, critique, write).`);
      else io.out(table(["name", "nodes", "description"], workflows.map((w) => [w.name, String(w.nodes.length), truncate(w.description ?? "", 60)])));
      return errors.length ? 1 : 0;
    }

    const def = workflows.find((w) => w.name === name);
    if (!def) throw new ValidationError(`unknown workflow "${name ?? ""}"`);
    const opts: ForgeOptions = { root: paths.root, ...parseProviderFlags(args.values, io.env), cliEnv: io.env };
    // Workflows run unattended: side-effecting tools need --yes, otherwise they are denied.
    if (args.values["yes"]) opts.approve = cliApprover({ yes: true, err: io.err });
    // Untrusted MCP configs start only with --yes (or after `forge mcp trust`).
    opts.trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), err: io.err });
    const forge = await Forge.open(opts);
    printWorkspaceWarnings(forge, io.err);
    printWarnings(forge, io.err);
    try {
      const wf = buildWorkflow(def, (agentName) => forge.agent(agentName));
      if (action === "show") {
        if (args.values["json"]) printJson(io, { ...def, layers: wf.layers });
        else {
          io.out(style(io, "bold", `${def.name}${def.description ? ` — ${def.description}` : ""}`));
          wf.layers.forEach((layer, i) => io.out(`  step ${i + 1}: ${layer.map((id) => `${id} (${def.nodes.find((n) => n.id === id)?.agent})`).join(" ∥ ")}`));
        }
        return 0;
      }
      if (action !== "run") throw new ValidationError(`unknown workflow action "${action}"`);
      const task = taskParts.join(" ").trim();
      if (!task) throw new ValidationError('workflow run needs a task, e.g. forge workflow run report "Q3 churn"');
      const concurrency = Number(args.values["concurrency"] ?? def.concurrency ?? 4);
      if (!Number.isInteger(concurrency) || concurrency < 1) throw new ValidationError("--concurrency must be a positive integer");
      const checkpoint = fileCheckpoint(checkpointPath(paths.forgeDir, def.name, task), { workflow: def.name, task });
      if (!args.values["resume"]) await checkpoint.clear();
      const r = await wf.run(forge.runtime, task, { concurrency, checkpoint });
      if (r.status === "ok") await checkpoint.clear();
      else if (r.checkpointError) io.err(`could not save progress (${r.checkpointError}); --resume will start over`);
      else io.err(`progress saved — rerun with --resume to skip the ${Object.values(r.nodes).filter((n) => n.status === "ok").length} finished node(s)`);
      if (args.values["json"]) {
        printJson(io, { status: r.status, output: r.output, nodes: r.nodes, traceId: r.traceId, costUsd: r.totalCostUsd, modelCalls: r.modelCalls, ...(r.simulatedCalls ? { simulatedCalls: r.simulatedCalls, simulatedCostUsd: r.simulatedCostUsd } : {}) });
      } else {
        io.out(r.output);
        io.err(
          table(
            ["node", "status", "attempts", "time"],
            Object.entries(r.nodes).map(([id, n]) => [id, n.status === "ok" ? style(io, "green", "ok") : n.status === "skipped" ? style(io, "gray", "skipped") : style(io, "red", "error"), String(n.attempts), formatDuration(n.durationMs)]),
          ),
        );
        io.err(`${r.status} · ${r.modelCalls} model calls · ${formatUsd(r.totalCostUsd)}${simulatedNote({ simulatedCostUsd: r.simulatedCostUsd, costUsd: r.totalCostUsd, simulatedCalls: r.simulatedCalls ?? 0, calls: r.modelCalls })} · trace ${r.traceId}`);
      }
      return r.status === "ok" ? 0 : 1;
    } finally {
      await forge.close();
    }
  },
};
