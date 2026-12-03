import { ValidationError } from "../core/errors.js";
import { totalInputTokens } from "../core/types.js";
import { loadBudgetPolicy } from "../budget/index.js";
import { Forge, type ContextPreset, type ForgeOptions } from "../forge.js";
import { formatUsd } from "../pricing/models.js";
import { describeEvent, printJson, resolvePaths, type Command } from "./commands.js";
import { formatDuration, formatTokens, simulatedNote, style } from "./format.js";
import { parseProviderFlags, PROVIDER_HELP, providerOptions } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, LineReader, printWarnings, printWorkspaceWarnings } from "./session.js";

const PRESETS: readonly string[] = ["off", "light", "balanced", "aggressive", "server"];
/** setTimeout's limit (2^31-1 ms) in whole seconds. */
const MAX_TIMEOUT_SEC = 2_147_483;

export const runCommand: Command = {
  usage: 'run "<task>" [--agent name] [--model id] [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode] [--context preset] [--budget-usd n] [--max-turns n] [--allow-write] [--allow-exec] [--yes] [--timeout sec] [--quiet]',
  summary: "Run an agent on a task with skills, memory, budgets and tracing",
  help:
    "Agents come from .forge/agents/*.md (default: a built-in 'assistant' with read-only file tools, skills and memory).\n" +
    "Context presets: off, light, balanced (default), aggressive, server (Anthropic server-side clearing). --budget-usd caps the whole job (sub-agents included).\n" +
    "--allow-write gives the agent write_file; each write needs approval (interactive prompt, or --yes to pre-approve).\n" +
    PROVIDER_HELP,
  options: {
    agent: { type: "string", short: "a" },
    model: { type: "string", short: "m" },
    ...providerOptions,
    context: { type: "string" },
    "budget-usd": { type: "string" },
    "max-turns": { type: "string" },
    quiet: { type: "boolean", short: "q" },
    "allow-write": { type: "boolean" },
    "allow-exec": { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    "cache-ttl": { type: "string" },
    timeout: { type: "string" },
  },
  async run(args, io) {
    const task = args.positionals.join(" ").trim();
    if (!task) throw new ValidationError('run needs a task, e.g. forge run "summarize README.md"');
    const paths = resolvePaths(args, io);
    const flags = parseProviderFlags(args.values, io.env);
    const context = (args.values["context"] as string | undefined) ?? "balanced";
    if (!PRESETS.includes(context)) throw new ValidationError(`--context must be one of ${PRESETS.join(", ")}`);
    const json = Boolean(args.values["json"]);
    const quiet = Boolean(args.values["quiet"]) || json;

    const opts: ForgeOptions = { root: paths.root, context: context as ContextPreset, ...flags, cliEnv: io.env };
    if (typeof args.values["model"] === "string") opts.defaultModel = args.values["model"] as string;
    if (args.values["budget-usd"] !== undefined) {
      const maxUsd = Number(args.values["budget-usd"]);
      if (!(maxUsd > 0)) throw new ValidationError("--budget-usd must be a positive number");
      const policy = await loadBudgetPolicy(paths.budgetsFile);
      // Trace scope: the cap covers the whole job, including delegated sub-agents.
      opts.budgets = { limits: [...policy.limits.filter((l) => l.id !== "cli-run"), { id: "cli-run", scope: "trace", maxUsd }] };
    }

    // Validate every flag before opening the workspace (which may start servers).
    const ttl = args.values["cache-ttl"];
    if (ttl !== undefined && ttl !== "5m" && ttl !== "1h") throw new ValidationError("--cache-ttl must be 5m or 1h");
    let maxTurns: number | undefined;
    if (args.values["max-turns"] !== undefined) {
      maxTurns = Number(args.values["max-turns"]);
      if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new ValidationError("--max-turns must be a positive integer");
    }
    const timeoutSec = args.values["timeout"] !== undefined ? Number(args.values["timeout"]) : undefined;
    if (timeoutSec !== undefined && !(timeoutSec > 0 && timeoutSec <= MAX_TIMEOUT_SEC)) {
      throw new ValidationError(`--timeout must be a positive number of seconds (at most ${MAX_TIMEOUT_SEC})`);
    }

    const allowWrite = Boolean(args.values["allow-write"]);
    const allowExec = Boolean(args.values["allow-exec"]);
    const tty = Boolean(process.stdin.isTTY);
    const reader = !args.values["yes"] && tty ? new LineReader(process.stdin, process.stderr) : undefined;
    opts.approve = cliApprover({ yes: Boolean(args.values["yes"]), ...(reader ? { reader } : {}), err: io.err, discardTypeAhead: tty });
    opts.trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), ...(reader ? { reader } : {}), err: io.err, discardTypeAhead: tty });
    let forge: Forge | undefined;
    let streamed = false;
    let result: Awaited<ReturnType<Forge["run"]>>;
    try {
      forge = await Forge.open(opts);
      printWorkspaceWarnings(forge, io.err);
      const spec = forge.agent((args.values["agent"] as string | undefined) ?? "assistant");
      if (ttl !== undefined) spec.cacheTtl = ttl as "5m" | "1h";
      for (const [flag, name] of [[allowWrite, "write_file"], [allowExec, "run_command"]] as const) {
        if (!flag || (spec.tools ?? []).some((t) => t.spec.name === name)) continue;
        const tool = forge.builtinTools().get(name);
        if (tool) spec.tools = [...(spec.tools ?? []), tool];
      }
      if (typeof args.values["model"] === "string") spec.model = args.values["model"] as string;
      if (maxTurns !== undefined) spec.maxTurns = maxTurns;

      if (quiet) printWarnings(forge, io.err);
      else {
        forge.bus.on("*", (e) => {
          if (e.type === "log" || e.type === "tool.call" || e.type === "agent.delegate" || e.type === "context.compact" || e.type === "skill.load" || e.type === "budget.warn" || e.type === "budget.exceeded" || e.type === "memory.write") {
            io.err(style(io, "gray", describeEvent(e).trim()));
          }
        });
      }
      result = await forge.run(spec, task, {
        ...(timeoutSec !== undefined ? { timeoutMs: timeoutSec * 1000 } : {}),
        ...(json
          ? {}
          : {
              onText: (d: string) => {
                streamed = true;
                process.stdout.write(d);
              },
            }),
      });
    } finally {
      // Always release MCP servers and stdin, or a failed command would hang the process.
      await forge?.close();
      if (reader) process.stdin.pause();
    }

    if (json) {
      printJson(io, {
        status: result.status,
        output: result.output,
        error: result.error,
        traceId: result.traceId,
        runId: result.runId,
        turns: result.turns,
        costUsd: result.totalCostUsd,
        usage: result.totalUsage,
        modelCalls: result.modelCalls,
        ...(result.simulatedCalls ? { simulatedCalls: result.simulatedCalls, simulatedCostUsd: result.simulatedCostUsd } : {}),
      });
    } else {
      if (!streamed && result.output) io.out(result.output);
      else if (streamed) io.out("");
      const tokens = totalInputTokens(result.totalUsage) + result.totalUsage.outputTokens;
      const status = result.status === "ok" ? style(io, "green", "ok") : style(io, "red", result.status);
      io.err(
        `\n${status} · ${result.turns} turns · ${result.modelCalls} model calls · ${formatTokens(tokens)} tokens · ${formatUsd(result.totalCostUsd)}${simulatedNote({ simulatedCostUsd: result.simulatedCostUsd, costUsd: result.totalCostUsd, simulatedCalls: result.simulatedCalls ?? 0, calls: result.modelCalls })} · ${formatDuration(result.durationMs)} · trace ${result.traceId}`,
      );
      if (result.error) io.err(style(io, "red", result.error));
    }
    return result.status === "ok" ? 0 : 1;
  },
};
