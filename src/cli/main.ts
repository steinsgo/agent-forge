import { parseArgs, type ParseArgsConfig } from "node:util";
import { errorMessage } from "../core/errors.js";
import { processIo, type Io } from "./format.js";
import { terminalSafeLines } from "./session.js";
import { agentsCommand, COMMANDS, registerCommands, type Command } from "./commands.js";
import { budgetCommand, ledgerCommand } from "./cost-commands.js";
import { benchCommand } from "./bench-command.js";
import { chatCommand } from "./chat-command.js";
import { contextCommand } from "./context-command.js";
import { dashboardCommand } from "./dashboard-command.js";
import { doctorCommand } from "./doctor-command.js";
import { evalCommand } from "./eval-command.js";
import { exportCommand } from "./export-command.js";
import { mcpCommand } from "./mcp-command.js";
import { memoryCommand } from "./memory-commands.js";
import { pruneCommand } from "./prune-command.js";
import { renderCommand } from "./render-command.js";
import { runCommand } from "./run-command.js";
import { workflowCommand } from "./workflow-command.js";
import { skillsCommand } from "./skill-commands.js";
import { agentsCommandWithImport, pluginCommand } from "./plugin-command.js";
import { completionCommand } from "./completion-command.js";
import { newCommand } from "./new-command.js";

registerCommands({ agents: agentsCommandWithImport(agentsCommand), new: newCommand, plugin: pluginCommand, run: runCommand, chat: chatCommand, skills: skillsCommand, memory: memoryCommand, ledger: ledgerCommand, budget: budgetCommand, dashboard: dashboardCommand, bench: benchCommand, doctor: doctorCommand, workflow: workflowCommand, render: renderCommand, eval: evalCommand, context: contextCommand, mcp: mcpCommand, export: exportCommand, prune: pruneCommand, completion: completionCommand });

export { VERSION } from "./version.js";
import { VERSION } from "./version.js";

function usage(): string {
  const lines = [
    `forge ${VERSION} — agent operations platform`,
    "",
    "Usage: forge <command> [options]",
    "",
    "Commands:",
    ...Object.values(COMMANDS).map((c) => `  ${c.usage.padEnd(38)} ${c.summary}`),
    "",
    "Global options: --root <dir> (workspace, default: nearest dir with .forge/), --json, --help",
    "Run `forge <command> --help` for details.",
  ];
  return lines.join("\n");
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv: string[], io: Io = processIo()): Promise<number> {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") {
    io.out(usage());
    return 0;
  }
  if (name === "--version" || name === "-v" || name === "version") {
    io.out(VERSION);
    return 0;
  }
  const cmd: Command | undefined = COMMANDS[name];
  if (!cmd) {
    io.err(`Unknown command "${name}".\n`);
    io.err(usage());
    return 2;
  }
  let parsed: { values: Record<string, unknown>; positionals: string[] };
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      strict: true,
      options: {
        root: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        ...cmd.options,
      } as ParseArgsConfig["options"],
    });
  } catch (err) {
    // Messages can quote plugin, marketplace or file text: escape what a terminal would act on.
    io.err(`forge ${name}: ${terminalSafeLines(errorMessage(err))}`);
    io.err(`usage: forge ${cmd.usage}`);
    return 2;
  }
  if (parsed.values["help"]) {
    io.out(`usage: forge ${cmd.usage}\n\n${cmd.summary}${cmd.help ? `\n\n${cmd.help}` : ""}`);
    return 0;
  }
  try {
    return await cmd.run({ values: parsed.values, positionals: parsed.positionals }, io);
  } catch (err) {
    // Messages can quote plugin, marketplace or file text: escape what a terminal would act on.
    io.err(`forge ${name}: ${terminalSafeLines(errorMessage(err))}`);
    return 1;
  }
}

// Run when executed directly (tsx src/cli/main.ts …).
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
