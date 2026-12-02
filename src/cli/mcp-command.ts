import { Forge } from "../forge.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { style, table, truncate } from "./format.js";

export const mcpCommand: Command = {
  usage: "mcp [list] [--connect]",
  summary: "Show MCP servers from .forge/mcp.json (or .mcp.json); --connect lists their tools",
  options: { connect: { type: "boolean" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const forge = await Forge.open({ root: paths.root, record: false, budgets: false, provider: "echo" });
    try {
      for (const w of forge.mcpWarnings) io.err(`warning: ${w}`);
      if (forge.mcpServers.length === 0) {
        io.out('No MCP servers configured. Add .forge/mcp.json, e.g. {"mcpServers": {"files": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]}}}');
        return 0;
      }
      if (!args.values["connect"]) {
        const rows = forge.mcpServers.map((s) => [s.name, truncate([s.command, ...(s.args ?? [])].join(" "), 70)]);
        if (args.values["json"]) printJson(io, forge.mcpServers);
        else io.out(table(["server", "command"], rows));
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
    }
  },
};
