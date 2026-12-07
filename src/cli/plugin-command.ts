import { resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import { importSubagents, installPlugin, isGitSource, readPluginLock, removePlugin, updatePlugin, type PluginInstallReport } from "../plugins/install.js";
import { addMarketplace, listMarketplaces, marketplaceSource, parsePluginRef, removeMarketplace, searchMarketplaces } from "../plugins/marketplaces.js";
import { exportAgents, packPlugin } from "../plugins/export.js";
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
  usage: "plugin [list | add <dir|git-url|name@marketplace> [--plugin name] | search <words> | update <name> | remove <name> | pack <dir> --name n | marketplace list|add|remove] [--force]",
  summary: "Install Claude Code plugins (from a folder, a git repository or a marketplace) as forge skills, agents, workflows and MCP servers",
  help:
    "A plugin's skills go to .forge/skills, its subagents are converted to .forge/agents/*.md (Read → read_file, Grep → search_text,\n" +
    "Bash → run_command …; model aliases → model ids), forge extras under forge/{agents,workflows,evals} are copied, and its MCP servers\n" +
    "are added to the MCP config forge reads — which then has to be trusted again (forge mcp trust) before anything starts.\n" +
    "Nothing from the plugin runs on install: hooks, slash commands and Claude Code-only parts are listed as skipped.\n" +
    "Marketplaces (.claude-plugin/marketplace.json): `forge plugin add <marketplace> --plugin <name>`; without --plugin, the list.\n" +
    "Known marketplaces (per user, never from a repository; claude-plugins-official is built in): `forge plugin add <plugin>@<marketplace>`,\n" +
    "`forge plugin search <words> [--marketplace name]`, `forge plugin marketplace list | add <git URL or folder> [--as name] | remove <name>`.\n" +
    "update replaces what the plugin installed before (edited files too) and nothing else: anything new in its way needs --force.\n" +
    "remove deletes what the plugin installed but keeps files you edited since (--force deletes them too).\n" +
    "pack <dir> --name <n>: the workspace's own skills, agents, workflows and eval suites as a plugin folder in Claude Code's format\n" +
    "  (agents exported for Claude Code, forge's exact files under forge/), to share as a git repository; --agents/--skills/--workflows/--evals a,b pick.\n" +
    "Claude Code subagents on their own: forge agents import .claude/agents (and forge agents export for the other way).",
  options: {
    plugin: { type: "string" },
    force: { type: "boolean" },
    marketplace: { type: "string" },
    as: { type: "string" },
    name: { type: "string" },
    version: { type: "string" },
    description: { type: "string" },
    agents: { type: "string" },
    skills: { type: "string" },
    workflows: { type: "string" },
    evals: { type: "string" },
  },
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
        if (!target) throw new ValidationError("plugin add needs a folder, a git URL, a marketplace or <plugin>@<marketplace>");
        let plugin = args.values["plugin"] as string | undefined;
        // A folder is relative to where forge was run, like any path argument; <plugin>@<marketplace> names a known marketplace.
        let source = isGitSource(target) ? target : resolve(io.cwd, target);
        const ref = !isGitSource(target) && !existsSync(source) ? parsePluginRef(target) : undefined;
        if (ref) {
          if (plugin) throw new ValidationError("give the plugin either as <plugin>@<marketplace> or with --plugin, not both");
          source = await marketplaceSource(ref.marketplace);
          plugin = ref.plugin;
        }
        const r = await installPlugin(source, paths, { force, ...(plugin ? { plugin } : {}) });
        if (json) printJson(io, r);
        else await printInstall(io, paths.root, r, "Installed");
        return 0;
      }
      case "update": {
        if (!target) throw new ValidationError("plugin update needs the name of an installed plugin");
        const r = await updatePlugin(target, paths, { force });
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
      case "pack": {
        if (!target) throw new ValidationError("plugin pack needs a folder to write, e.g. forge plugin pack ../my-pack --name my-pack");
        const name = args.values["name"] as string | undefined;
        if (!name) throw new ValidationError("plugin pack needs --name (the plugin's name)");
        const pick = (key: string) => (typeof args.values[key] === "string" ? String(args.values[key]).split(",").map((x) => x.trim()).filter(Boolean) : undefined);
        const agents = pick("agents");
        const skills = pick("skills");
        const workflows = pick("workflows");
        const evals = pick("evals");
        const r = await packPlugin(paths, resolve(io.cwd, target), {
          name,
          force,
          ...(args.values["version"] ? { version: String(args.values["version"]) } : {}),
          ...(args.values["description"] ? { description: String(args.values["description"]) } : {}),
          ...(agents ? { agents } : {}),
          ...(skills ? { skills } : {}),
          ...(workflows ? { workflows } : {}),
          ...(evals ? { evals } : {}),
        });
        if (json) printJson(io, r);
        else {
          io.out(`Packed ${name} into ${r.dir}: ${r.skills.length} skill(s), ${r.agents.length} agent(s), ${r.workflows.length} workflow(s), ${r.evals.length} eval suite(s)`);
          for (const n of r.notes) io.out(style(io, "gray", `  ${t(n)}`));
          io.out("Share it as a git repository (or list it in a marketplace); forge plugin add <folder or URL> installs it.");
        }
        return 0;
      }
      case "search": {
        const query = args.positionals.slice(1).join(" ").trim();
        if (!query) throw new ValidationError("plugin search needs words to look for, e.g. forge plugin search postgres");
        const only = args.values["marketplace"] as string | undefined;
        const { hits, failed } = await searchMarketplaces(query, only ? { marketplace: only } : {});
        if (json) printJson(io, { hits, failed });
        else {
          if (hits.length === 0) io.out(`No plugins match "${t(query)}".`);
          else
            io.out(
              table(
                ["plugin", "category", "description"],
                hits.slice(0, 50).map((h) => [t(`${h.plugin}@${h.marketplace}`), t(h.category ?? "-"), truncate(t(h.description ?? ""), 70)]),
              ),
            );
          if (hits.length > 50) io.out(`… ${hits.length - 50} more (narrow the search)`);
          if (hits.length) io.out(`\nInstall one: forge plugin add <plugin>@<marketplace>`);
          for (const f of failed) io.err(`warning: marketplace ${t(f.marketplace)} could not be read: ${t(f.error)}`);
        }
        return hits.length ? 0 : 1;
      }
      case "marketplace": {
        const [, sub = "list", arg] = args.positionals;
        if (sub === "list") {
          const known = await listMarketplaces();
          if (json) printJson(io, known);
          else if (known.length === 0) io.out("No marketplaces known. Add one: forge plugin marketplace add <git URL or folder>");
          else io.out(table(["name", "source"], known.map((m) => [`${t(m.name)}${m.builtIn ? " (built in)" : ""}`, t(m.source)])));
          return 0;
        }
        if (sub === "add") {
          if (!arg) throw new ValidationError("plugin marketplace add needs a git URL or a folder");
          const as = args.values["as"] as string | undefined;
          const m = await addMarketplace(isGitSource(arg) ? arg : resolve(io.cwd, arg), as ? { as } : {});
          if (json) printJson(io, m);
          else io.out(`Added marketplace ${t(m.name)} (${m.plugins} plugins). Find plugins: forge plugin search <words> --marketplace ${t(m.name)}`);
          return 0;
        }
        if (sub === "remove") {
          if (!arg) throw new ValidationError("plugin marketplace remove needs a marketplace name");
          await removeMarketplace(arg);
          io.out(`Removed marketplace ${t(arg)} (installed plugins stay installed)`);
          return 0;
        }
        throw new ValidationError(`unknown marketplace action "${sub}" (list, add or remove)`);
      }
      default:
        throw new ValidationError(`unknown plugin action "${action}" (list, add, search, update, remove or marketplace)`);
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
    usage: "agents [list | import <file|dir>… | export [names…] [--to dir]] [--force]",
    summary: "List agent definitions in .forge/agents, or import Claude Code subagents (.claude/agents) as forge agents",
    help:
      "import converts each subagent: tools to forge's (Read → read_file, Grep → search_text, Glob → list_files, Edit/Write → write_file,\n" +
      "Bash → run_command; write and command tools still need approval at run time), mcp__server__* tools to the agent's MCP servers,\n" +
      "model aliases (sonnet, opus, haiku, fable) to model ids, and listed skills are preloaded. permissionMode, hooks and other\n" +
      "Claude Code-only fields are dropped and reported, never applied. A subagent with no tools gets forge's read-only tools.",
    options: { ...(list.options ?? {}), force: { type: "boolean" }, to: { type: "string" } },
    async run(args, io) {
      if (args.positionals[0] === "import") return importAgentsAction(args.positionals.slice(1), args, io, resolvePaths(args, io));
      if (args.positionals[0] === "export") {
        const paths = resolvePaths(args, io);
        const dir = resolve(io.cwd, (args.values["to"] as string | undefined) ?? join(paths.root, ".claude", "agents"));
        const r = await exportAgents(paths, dir, { names: args.positionals.slice(1), force: Boolean(args.values["force"]) });
        if (args.values["json"]) printJson(io, r);
        else {
          for (const w of r.written) {
            io.out(`exported ${style(io, "bold", w.name)} → ${w.file}`);
            for (const n of w.notes) io.out(style(io, "gray", `  ${t(n)}`));
          }
          for (const sk of r.skipped) io.err(`skipped ${t(sk.name)}: ${t(sk.reason)}`);
        }
        return r.written.length ? 0 : 1;
      }
      if (args.positionals[0] !== undefined && args.positionals[0] !== "list") throw new ValidationError(`unknown agents action "${args.positionals[0]}" (list, import or export)`);
      return list.run(args, io);
    },
  };
}
