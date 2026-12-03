import { Forge } from "../forge.js";
import { isHttpServer } from "../mcp/index.js";
import { ValidationError } from "../core/errors.js";
import { cliMcpTruster, describeMcpServers, LineReader } from "./session.js";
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
    const trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), ...(reader ? { reader } : {}), err: io.err, discardTypeAhead: Boolean(reader) });
    let forge: Forge | undefined;
    try {
      // Inside try: a malformed config must not leave stdin (the prompt reader) holding the process open.
      forge = await Forge.open({ root: paths.root, record: false, budgets: false, provider: "echo", trustMcp });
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
      if (!trusted) io.err(`${forge.mcpConfigFile} is not trusted yet: review everything below, then run \`forge mcp trust\``);
      if (!args.values["connect"]) {
        // The config as parsed, with `${VAR}` unexpanded (expanded values are secrets), nothing truncated.
        const servers = forge.mcpServerTemplates.map((s) =>
          isHttpServer(s) ? { name: s.name, transport: "http", url: s.url, headers: s.headers ?? {} } : { name: s.name, command: s.command, args: s.args ?? [], env: s.env ?? {}, ...(s.cwd ? { cwd: s.cwd } : {}) },
        );
        if (args.values["json"]) printJson(io, { file: forge.mcpConfigFile, trusted, servers });
        else io.out(describeMcpServers(forge.mcpServerTemplates));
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
      await forge?.close();
      if (reader) process.stdin.pause();
    }
  },
};
