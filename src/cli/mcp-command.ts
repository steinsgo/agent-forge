import { Forge } from "../forge.js";
import { isHttpServer } from "../mcp/index.js";
import { ValidationError } from "../core/errors.js";
import { cliMcpTruster, describeMcpServers, LineReader } from "./session.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { style, table, truncate } from "./format.js";
import { MCP_SERVE_HELP, mcpServe } from "./mcp-serve.js";
import { MCP_EDIT_HELP, mcpEdit, mcpSearch } from "./mcp-edit.js";
import { providerOptions } from "./provider-flags.js";

export const mcpCommand: Command = {
  usage: "mcp [list|trust|search|catalog|add|remove|serve] [--connect] [--yes] [add: <id> | <namespace/name> | <name> -- <cmd…> | <name> --url u] [serve: --provider … --agents a,b --tools a,b]",
  summary: "MCP both ways: list/trust the servers in .forge/mcp.json (or .mcp.json); `serve` offers forge itself to any MCP client over stdio",
  help:
    "A project's MCP config runs local commands, so servers start only once the config is trusted: review it, then\n" +
    "`forge mcp trust` (stored outside the repo, per file content; editing the file asks again). run/chat ask interactively.\n\n" +
    MCP_EDIT_HELP +
    "\n\n" +
    MCP_SERVE_HELP,
  options: {
    connect: { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    ...providerOptions,
    model: { type: "string", short: "m" },
    agents: { type: "string" },
    tools: { type: "string" },
    context: { type: "string" },
    timeout: { type: "string" },
    "max-concurrent": { type: "string" },
    "no-prompts": { type: "boolean" },
    env: { type: "string", multiple: true },
    header: { type: "string", multiple: true },
    url: { type: "string" },
    force: { type: "boolean" },
    var: { type: "string", multiple: true },
    version: { type: "string" },
    name: { type: "string" },
    package: { type: "boolean" },
    remote: { type: "boolean" },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const action = args.positionals[0] ?? "list";
    if (action === "serve") return mcpServe(args, io, paths.root);
    if (action === "search") return mcpSearch(args, io);
    if (action === "add" || action === "remove" || action === "catalog") return mcpEdit(action, args, io, paths);
    if (action !== "list" && action !== "trust") throw new ValidationError(`unknown mcp action "${action}" (list, trust, search, catalog, add, remove or serve)`);
    const reader = !args.values["yes"] && process.stdin.isTTY ? new LineReader(process.stdin, process.stderr) : undefined;
    const trustMcp = cliMcpTruster({ yes: Boolean(args.values["yes"]), ...(reader ? { reader } : {}), err: io.err, discardTypeAhead: Boolean(reader) });
    let forge: Forge | undefined;
    try {
      // Inside try: a malformed config must not leave stdin (the prompt reader) holding the process open.
      forge = await Forge.open({ root: paths.root, record: false, budgets: false, provider: "echo", trustMcp });
      for (const w of forge.mcpWarnings) io.err(`warning: ${w}`);
      if (forge.mcpServers.length === 0) {
        io.out("No MCP servers configured. Add one: forge mcp catalog (well-known servers), forge mcp add <id>, forge mcp search <word> (the MCP Registry), or forge mcp add <name> -- <command> [args…]");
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
