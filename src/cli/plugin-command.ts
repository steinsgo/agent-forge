import { resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import { importSubagents, installPlugin, isGitSource, readPluginLock, removePlugin, updatePlugin, type PluginInstallReport } from "../plugins/install.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileMcpTrustStore, mcpConfigDigest } from "../mcp/trust.js";
import { style, table, truncate, type Io } from "./format.js";
import { terminalSafe as t } from "./session.js";

async function printInstall(io: Io, root: string, r: PluginInstallReport, verb: string): Promise<void> {
  // Everything below may come from the plugin or its marketplace: escaped before it reaches the terminal.
  const p = r.plugin;
  io.out(
    `${verb} ${style(io, "bold", t(p.name))}${p.version ? ` ${t(p.version)}` : ""}${p.description ? ` — ${t(p.description)}` : ""}\n` +
      `  from ${p.marketplace ? `marketplace ${t(p.marketplace)} at ` : ""}${t(p.source)}${p.commit ? ` @ ${t(p.commit.slice(0, 12))}` : ""}`,
  );
  const row = (label: string, text: string) => io.out(`  ${label.padEnd(10)} ${t(text)}`);
  if (r.skills.length) row("skills", r.skills.join(", "));
  for (const a of r.agents) {
    row("agent", `${a.name} (${a.tools.join(", ") || "no tools"}${a.model ? ` · ${a.model}` : ""})`);
    for (const n of a.notes) io.out(style(io, "gray", `             ${t(n)}`));
  }
  if (r.workflows.length) row("workflows", r.workflows.join(", "));
  if (r.evals.length) row("evals", r.evals.join(", "));
  if (r.mcpServers.length && r.mcpConfig) {
    row("MCP", `${r.mcpServers.join(", ")} → ${r.mcpConfig}`);
    const file = join(root, r.mcpConfig);
    const trusted = existsSync(file) && (await fileMcpTrustStore().isTrusted(file, mcpConfigDigest(await readFile(file, "utf8"))));
    if (trusted) io.out(style(io, "gray", "             the config is trusted as it is now (nothing in it changed)"));
    else io.out(style(io, "yellow", "             not started until you review the config (forge mcp list) and trust it (forge mcp trust)"));
  }
  for (const s of r.skipped) row("skipped", s);
  for (const w of r.warnings) io.err(`warning: ${t(w)}`);
}

export const pluginCommand: Command = {
  usage: "plugin [list | add <dir|git-url> [--plugin name] | update <name> | remove <name>] [--force]",
  summary: "Install Claude Code plugins (from a folder, a git repository or a marketplace) as forge skills, agents, workflows and MCP servers",
  help:
    "A plugin's skills go to .forge/skills, its subagents are converted to .forge/agents/*.md (Read → read_file, Grep → search_text,\n" +
    "Bash → run_command …; model aliases → model ids), forge extras under forge/{agents,workflows,evals} are copied, and its MCP servers\n" +
    "are added to the MCP config forge reads — which then has to be trusted again (forge mcp trust) before anything starts.\n" +
    "Nothing from the plugin runs on install: hooks, slash commands and Claude Code-only parts are listed as skipped.\n" +
    "Marketplaces (.claude-plugin/marketplace.json): `forge plugin add <marketplace> --plugin <name>`; without --plugin, the list.\n" +
    "remove deletes what the plugin installed but keeps files you edited since (--force deletes them too).\n" +
    "Claude Code subagents on their own: forge agents import .claude/agents",
  options: { plugin: { type: "string" }, force: { type: "boolean" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const [action = "list", target] = args.positionals;
    const json = Boolean(args.values["json"]);
    const force = Boolean(args.values["force"]);
    switch (action) {
      case "list": {
        const lock = await readPluginLock(paths);
        const plugins = Object.values(lock.plugins);
        if (json) printJson(io, plugins);
        else if (plugins.length === 0) io.out("No plugins installed. Add one: forge plugin add <folder | git URL | marketplace> [--plugin name]");
        else
          io.out(
            table(
              ["name", "version", "skills", "agents", "MCP", "source", "description"],
              plugins.map((p) => [
                t(p.name),
                t(p.version ?? "-"),
                String(p.files.filter((f) => f.path.startsWith(".forge/skills/")).length),
                String(p.files.filter((f) => f.path.startsWith(".forge/agents/")).length),
                p.mcpServers.join(",") || "-",
                truncate(t(`${p.marketplace ? `${p.marketplace}: ` : ""}${p.source}`), 40),
                truncate(t(p.description ?? ""), 40),
              ]),
            ),
          );
        return 0;
      }
      case "add": {
        if (!target) throw new ValidationError("plugin add needs a folder, a git URL or a marketplace");
        const plugin = args.values["plugin"] as string | undefined;
        // A folder is relative to where forge was run, like any path argument.
        const r = await installPlugin(isGitSource(target) ? target : resolve(io.cwd, target), paths, { force, ...(plugin ? { plugin } : {}) });
        if (json) printJson(io, r);
        else await printInstall(io, paths.root, r, "Installed");
        return 0;
      }
      case "update": {
        if (!target) throw new ValidationError("plugin update needs the name of an installed plugin");
        const r = await updatePlugin(target, paths);
        if (json) printJson(io, r);
        else await printInstall(io, paths.root, r, "Updated");
        return 0;
      }
      case "remove": {
        if (!target) throw new ValidationError("plugin remove needs the name of an installed plugin");
        const r = await removePlugin(target, paths, { force });
        if (json) printJson(io, r);
        else {
          io.out(`Removed ${target}: ${r.removed.length} item(s)${r.mcpServers.length ? `, MCP server(s) ${r.mcpServers.join(", ")}` : ""}`);
          for (const k of r.kept) io.err(`kept ${k}: changed since it was installed (--force removes it)`);
        }
        return 0;
      }
      default:
        throw new ValidationError(`unknown plugin action "${action}" (list, add, update or remove)`);
    }
  },
};

/** `forge agents import <file|dir>…`: Claude Code subagents as forge agents. */
export async function importAgentsAction(sources: string[], args: { values: Record<string, unknown> }, io: Io, paths: ReturnType<typeof resolvePaths>): Promise<number> {
  if (sources.length === 0) throw new ValidationError("agents import needs subagent files or folders, e.g. forge agents import .claude/agents");
  const r = await importSubagents(sources.map((s) => resolve(io.cwd, s)), paths, { force: Boolean(args.values["force"]) });
  if (args.values["json"]) {
    printJson(io, r);
    return r.imported.length ? 0 : 1;
  }
  for (const a of r.imported) {
    io.out(`imported ${style(io, "bold", a.name)} → .forge/agents/${a.name}.md (${a.tools.join(", ") || "no tools"}${a.model ? ` · ${t(a.model)}` : ""})`);
    for (const n of a.notes) io.out(style(io, "gray", `  ${t(n)}`));
  }
  for (const s of r.skipped) io.err(`skipped ${t(s.file)}: ${t(s.reason)}`);
  return r.imported.length ? 0 : 1;
}

/** `forge agents` with `import`: listing stays where it was (commands.ts). */
export function agentsCommandWithImport(list: Command): Command {
  return {
    ...list,
    usage: "agents [list | import <file|dir>… [--force]]",
    summary: "List agent definitions in .forge/agents, or import Claude Code subagents (.claude/agents) as forge agents",
    help:
      "import converts each subagent: tools to forge's (Read → read_file, Grep → search_text, Glob → list_files, Edit/Write → write_file,\n" +
      "Bash → run_command; write and command tools still need approval at run time), mcp__server__* tools to the agent's MCP servers,\n" +
      "model aliases (sonnet, opus, haiku, fable) to model ids, and listed skills are preloaded. permissionMode, hooks and other\n" +
      "Claude Code-only fields are dropped and reported, never applied. A subagent with no tools gets forge's read-only tools.",
    options: { ...(list.options ?? {}), force: { type: "boolean" } },
    async run(args, io) {
      if (args.positionals[0] === "import") return importAgentsAction(args.positionals.slice(1), args, io, resolvePaths(args, io));
      if (args.positionals[0] !== undefined && args.positionals[0] !== "list") throw new ValidationError(`unknown agents action "${args.positionals[0]}" (list or import)`);
      return list.run(args, io);
    },
  };
}
