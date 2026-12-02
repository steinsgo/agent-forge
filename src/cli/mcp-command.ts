import { Forge } from "../forge.js";
import { ValidationError } from "../core/errors.js";
import { loadMcpConfig } from "../mcp/index.js";
import { cliMcpTruster, LineReader } from "./session.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { style, table, truncate } from "./format.js";

export const mcpCommand: Command = {
  usage: "mcp [list|trust] [--connect] [--yes]",
  summary: "Show MCP servers from .forge/mcp.json (or .mcp.json) without starting them; --connect starts them and lists their tools",
  help:
    "A project's MCP config runs local commands, so servers start only once the config is trusted: review it, then\n" +
    "`forge mcp trust` (stored outside the repo, per file content; editing the file asks again). run/chat ask interactively.",
  options: { connect: { type: "boolean" }, yes: { type: "boolean", short: "y" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const action = args.positionals[0] ?? "list";
    if (action !== "list" && action !== "trust") throw new ValidationError(`unknown mcp action "${action}" (list or trust)`);
    const reader = !args.values["yes"] && process.stdin.isTTY ? new LineReader(process.stdin, process.stderr) : undefined;
    const trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), ...(reader ? { reader } : {}), err: io.err });
    const forge = await Forge.open({ root: paths.root, record: false, budgets: false, provider: "echo", trustMcp });
    try {
      for (const w of forge.mcpWarnings) io.err(`warning: ${w}`);
      if (forge.mcpServers.length === 0) {
        io.out('No MCP servers configured. Add .forge/mcp.json, e.g. {"mcpServers": {"files": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]}}}');
        return 0;
      }
      if (action === "trust") {
        await forge.trustMcpConfig();
        io.out(`trusted ${forge.mcpConfigFile} (${forge.mcpServers.map((s) => s.name).join(", ")}); editing the file will ask again`);
        return 0;
      }
      const trusted = await forge.mcpTrusted();
      if (!trusted) io.err(`${forge.mcpConfigFile} is not trusted yet: review the commands below, then run \`forge mcp trust\``);
      if (!args.values["connect"]) {
        // Show the config as written (`${VAR}` unexpanded) and env names only: expanded values are secrets.
        const shown = forge.mcpConfigFile ? (await loadMcpConfig(forge.mcpConfigFile, { expand: false })).servers : [];
        const servers = shown.map((s) => ({ name: s.name, command: s.command, args: s.args ?? [], env: Object.keys(s.env ?? {}), ...(s.cwd ? { cwd: s.cwd } : {}) }));
        if (args.values["json"]) printJson(io, servers);
        else io.out(table(["server", "command"], servers.map((s) => [s.name, truncate([s.command, ...s.args].join(" "), 70)])));
        return 0;
      }
      const manager = await forge.startMcp();
      const tools = manager?.tools() ?? [];
      if (args.values["json"]) {
        printJson(io, { connected: manager?.connectedServers ?? [], failures: manager?.failures ?? [], tools: tools.map((t) => t.spec) });
      } else {
        io.out(table(["tool", "description"], tools.map((t) => [t.spec.name, truncate(t.spec.description, 80)])));
        for (const f of manager?.failures ?? []) io.err(style(io, "red", `✗ ${f.server}: ${f.error}`));
      }
      return (manager?.failures.length ?? 0) > 0 ? 1 : 0;
    } finally {
      await forge.close();
      if (reader) process.stdin.pause();
    }
  },
};
