import type { AgentSpec } from "../agents/agent.js";
import { ValidationError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import type { Message } from "../core/types.js";
import { Forge, type ContextPreset, type ForgeOptions } from "../forge.js";
import { formatUsd } from "../pricing/models.js";
import { resolvePaths, type Command } from "./commands.js";
import { simulatedNote, style, type Io } from "./format.js";
import { parseProviderFlags, providerOptions } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, LineReader, printWarnings, printWorkspaceWarnings } from "./session.js";

const PRESETS: readonly string[] = ["off", "light", "balanced", "aggressive", "server"];

export interface ChatIo extends Io {
  input?: NodeJS.ReadableStream;
  write?: (s: string) => void;
}

/** Interactive loop: every line is a run that continues the same history and trace. */
export async function chatLoop(
  forge: Forge,
  spec: AgentSpec,
  reader: LineReader,
  io: ChatIo,
): Promise<{ turns: number; costUsd: number; traceId: string; simulatedCostUsd?: number; simulatedCalls?: number; calls?: number }> {
  const traceId = newId("trace");
  let history: Message[] = [];
  let costUsd = 0;
  let simulatedCostUsd = 0;
  let simulatedCalls = 0;
  let calls = 0;
  let turns = 0;
  const write = io.write ?? ((s: string) => process.stdout.write(s));
  io.out(style(io, "gray", `chatting with ${spec.name} · /exit to quit · /new to reset · /cost for spend · trace ${traceId}`));
  for (;;) {
    const line = await reader.next(style(io, "cyan", "› "));
    if (line === null) break;
    const text = line.trim();
    if (!text) continue;
    if (text === "/exit" || text === "/quit") break;
    if (text === "/new") {
      history = [];
      io.out(style(io, "gray", "(new conversation)"));
      continue;
    }
    if (text === "/cost") {
      io.out(style(io, "gray", `${turns} turns · ${formatUsd(costUsd)}${simulatedNote({ simulatedCostUsd, costUsd, simulatedCalls, calls })} so far`));
      continue;
    }
    let streamed = false;
    // A price added to .forge/pricing.json while chatting applies from this turn.
    await forge.reloadPricing();
    const r = await forge.run(spec, text, {
      traceId,
      history,
      onText: (d) => {
        streamed = true;
        write(d);
      },
    });
    if (streamed) write("\n");
    else if (r.output) io.out(r.output);
    if (r.status !== "ok") io.err(style(io, "red", `[${r.status}] ${r.error ?? ""}`));
    history = r.messages;
    costUsd += r.totalCostUsd;
    simulatedCostUsd += r.simulatedCostUsd ?? 0;
    simulatedCalls += r.simulatedCalls ?? 0;
    calls += r.modelCalls;
    turns++;
  }
  return { turns, costUsd, traceId, ...(simulatedCalls ? { simulatedCostUsd, simulatedCalls, calls } : {}) };
}

export const chatCommand: Command = {
  usage: "chat [--agent name] [--model id] [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode] [--context preset] [--allow-write] [--allow-exec] [--yes] [--replay]",
  summary: "Interactive multi-turn session (one trace; history is compacted by the context policy)",
  options: {
    agent: { type: "string", short: "a" },
    model: { type: "string", short: "m" },
    ...providerOptions,
    context: { type: "string" },
    "allow-write": { type: "boolean" },
    "allow-exec": { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    "cache-ttl": { type: "string" },
    replay: { type: "boolean" },
  },
  async run(args, io) {
    const chatIo = io as ChatIo;
    const paths = resolvePaths(args, io);
    const flags = parseProviderFlags(args.values, io.env);
    const context = (args.values["context"] as string | undefined) ?? "balanced";
    if (!PRESETS.includes(context)) throw new ValidationError(`--context must be one of ${PRESETS.join(", ")}`);
    const ttl = args.values["cache-ttl"];
    if (ttl !== undefined && ttl !== "5m" && ttl !== "1h") throw new ValidationError("--cache-ttl must be 5m or 1h");
    const input = chatIo.input ?? process.stdin;
    const reader = new LineReader(input, chatIo.input ? undefined : process.stderr);
    const allowWrite = Boolean(args.values["allow-write"]);
    const allowExec = Boolean(args.values["allow-exec"]);
    const approve = cliApprover({ yes: Boolean(args.values["yes"]), reader, err: io.err, discardTypeAhead: !chatIo.input && Boolean(process.stdin.isTTY) });
    const opts: ForgeOptions = { root: paths.root, context: context as ContextPreset, ...flags, cliEnv: io.env };
    if (typeof args.values["model"] === "string") opts.defaultModel = args.values["model"] as string;
    opts.approve = approve;
    // A CLI agent continues its own session between turns (keeps its tool
    // context); --replay sends the transcript to a fresh session instead.
    opts.cliResumeSessions = !args.values["replay"];
    opts.trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), reader, err: io.err, discardTypeAhead: !chatIo.input && Boolean(process.stdin.isTTY) });
    let forge: Forge | undefined;
    let summary: Awaited<ReturnType<typeof chatLoop>>;
    try {
      forge = await Forge.open(opts);
      printWorkspaceWarnings(forge, io.err);
      printWarnings(forge, io.err);
      const spec = forge.agent((args.values["agent"] as string | undefined) ?? "assistant");
      if (ttl !== undefined) spec.cacheTtl = ttl as "5m" | "1h";
      for (const [flag, name] of [[allowWrite, "write_file"], [allowExec, "run_command"]] as const) {
        if (!flag || (spec.tools ?? []).some((t) => t.spec.name === name)) continue;
        const tool = forge.builtinTools().get(name);
        if (tool) spec.tools = [...(spec.tools ?? []), tool];
      }
      summary = await chatLoop(forge, spec, reader, chatIo);
    } finally {
      // Always release MCP servers and stdin, or a failed command would hang the process.
      await forge?.close();
      if (!chatIo.input) process.stdin.pause();
    }
    io.err(style(io, "gray", `\n${summary.turns} turns · ${formatUsd(summary.costUsd)}${simulatedNote(summary)} · trace ${summary.traceId}`));
    return 0;
  },
};
