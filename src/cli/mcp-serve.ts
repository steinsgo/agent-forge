import { ValidationError } from "../core/errors.js";
import { Forge, type ContextPreset, type ForgeOptions } from "../forge.js";
import { serveMcpStdio } from "../mcp/stdio-server.js";
import { FORGE_MCP_TOOLS, forgeMcpTools } from "../serve/forge-tools.js";
import type { Io } from "./format.js";
import { parseProviderFlags } from "./provider-flags.js";
import { cliApprover, cliMcpTruster, printWarnings, printWorkspaceWarnings } from "./session.js";
import type { CommandArgs } from "./commands.js";
import { VERSION } from "./version.js";

const PRESETS: readonly string[] = ["off", "light", "balanced", "aggressive", "server"];

export const MCP_SERVE_HELP =
  "serve: forge as an MCP server over stdio, for Claude Code, Claude Desktop, Cursor, Codex or any MCP client.\n" +
  `  Tools: ${FORGE_MCP_TOOLS.join(", ")} (--tools a,b to offer fewer; --agents a,b to limit which agents can run).\n` +
  "  Prompts: each skill (slash commands in Claude Code / Claude Desktop); --no-prompts to leave them out.\n" +
  "  Runs use the workspace's budgets, tracing and context policy; write_file/run_command are denied unless --yes.\n" +
  "  stdout carries the protocol; logs go to stderr. Example (Claude Code):\n" +
  "    claude mcp add forge -- forge mcp serve --root /path/to/project";

/** `forge mcp serve`: answer MCP requests on stdin/stdout until the client closes stdin. */
export async function mcpServe(args: CommandArgs, io: Io, root: string, streams: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout }): Promise<number> {
  const list = (key: string): string[] | undefined => {
    const v = args.values[key];
    if (v === undefined) return undefined;
    const items = String(v)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) throw new ValidationError(`--${key} needs at least one name`);
    return items;
  };
  const tools = list("tools");
  const agents = list("agents");
  const context = (args.values["context"] as string | undefined) ?? "balanced";
  if (!PRESETS.includes(context)) throw new ValidationError(`--context must be one of ${PRESETS.join(", ")}`);
  let runTimeoutMs: number | undefined;
  if (args.values["timeout"] !== undefined) {
    const sec = Number(args.values["timeout"]);
    if (!(sec > 0 && sec <= 86_400)) throw new ValidationError("--timeout must be a number of seconds between 1 and 86400");
    runTimeoutMs = sec * 1000;
  }
  let maxConcurrentCalls: number | undefined;
  if (args.values["max-concurrent"] !== undefined) {
    maxConcurrentCalls = Number(args.values["max-concurrent"]);
    if (!Number.isInteger(maxConcurrentCalls) || maxConcurrentCalls < 1) throw new ValidationError("--max-concurrent must be a positive integer");
  }

  const yes = Boolean(args.values["yes"]);
  const opts: ForgeOptions = {
    root,
    context: context as ContextPreset,
    ...parseProviderFlags(args.values, io.env),
    cliEnv: io.env,
    // Nobody can be asked on a terminal: stdin is the protocol. Side-effecting tools need --yes.
    approve: cliApprover({ yes, err: io.err }),
    trustMcp: cliMcpTruster({ yes, err: io.err }),
  };
  if (typeof args.values["model"] === "string") opts.defaultModel = args.values["model"] as string;

  const forge = await Forge.open(opts);
  try {
    printWorkspaceWarnings(forge, io.err);
    printWarnings(forge, io.err);
    const served = await forgeMcpTools(forge, {
      ...(tools ? { tools } : {}),
      ...(agents ? { agents } : {}),
      ...(runTimeoutMs !== undefined ? { runTimeoutMs } : {}),
      prompts: !args.values["no-prompts"],
      onLog: (m) => io.err(`forge mcp: ${m}`),
    });
    const server = serveMcpStdio({
      ...served,
      version: VERSION,
      input: streams.input,
      output: streams.output,
      onLog: (m) => io.err(`forge mcp: ${m}`),
      ...(maxConcurrentCalls !== undefined ? { maxConcurrentCalls } : {}),
    });
    io.err(`forge mcp: serving ${served.tools.length} tools for ${forge.paths.root} on stdio`);
    let stoppedBy: string | undefined;
    const stop = (signal: NodeJS.Signals) => {
      stoppedBy = signal;
      void server.close();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await server.done;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    io.err(`forge mcp: ${stoppedBy ? `stopped by ${stoppedBy}` : "client disconnected"} after ${server.calls} tool call(s)`);
    return 0;
  } finally {
    await forge.close();
  }
}
