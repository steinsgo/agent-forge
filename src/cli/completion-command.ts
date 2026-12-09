import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadAgentDefinitions } from "../agents/definitions.js";
import { ACCESS_MODES } from "../backends/types.js";
import { ValidationError } from "../core/errors.js";
import { MCP_CATALOG } from "../mcp/catalog.js";
import { activeMcpConfig } from "../mcp/edit.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { loadWorkflowFiles } from "../orchestration/workflow-file.js";
import { readPluginLock } from "../plugins/install.js";
import { listPricing } from "../pricing/models.js";
import { COMMANDS, resolvePaths, type Command } from "./commands.js";

/** Sub-actions of commands that have them (checked against each command's usage in the tests). */
export const COMMAND_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  agents: ["list", "import", "export"],
  plugin: ["list", "add", "search", "update", "remove", "pack", "marketplace"],
  skills: ["list", "usage", "show", "validate", "new", "add", "remove", "enable", "disable"],
  memory: ["list", "search", "add", "forget", "compact"],
  budget: ["show", "set", "rm"],
  workflow: ["list", "show", "run"],
  eval: ["list", "run", "history", "show", "compare", "add"],
  mcp: ["list", "trust", "search", "catalog", "add", "remove", "serve"],
  completion: ["bash", "zsh", "fish"],
  new: ["agent", "workflow", "eval", "skill", "plugin"],
};

/** What the argument after `<command> <action>` names, for completing it from the workspace. */
const ACTION_TARGETS: Readonly<Record<string, string>> = {
  "workflow:show": "workflows",
  "workflow:run": "workflows",
  "eval:run": "suites",
  "eval:history": "suites",
  "eval:show": "suites",
  "eval:compare": "suites",
  "eval:add": "suites",
  "skills:show": "skills",
  "skills:enable": "skills",
  "skills:disable": "skills",
  "skills:remove": "skills",
  "plugin:update": "plugins",
  "plugin:remove": "plugins",
  "mcp:remove": "mcp-servers",
  "mcp:add": "catalog",
};

const PROVIDERS = ["anthropic", "openai", "echo", "claude-code", "codex", "gemini"];
const PRESETS = ["off", "light", "balanced", "aggressive", "server"];
const LIST_KINDS = ["agents", "workflows", "suites", "skills", "plugins", "mcp-servers", "catalog", "models"] as const;
const GLOBAL_FLAGS = ["--root", "--json", "--help"];

/** Fixed values of options, and options whose values come from the workspace. */
const OPTION_VALUES: Readonly<Record<string, string[] | { list: (typeof LIST_KINDS)[number] }>> = {
  provider: PROVIDERS,
  access: [...ACCESS_MODES],
  context: PRESETS,
  agent: { list: "agents" },
  model: { list: "models" },
};

function flagsOf(cmd: Command): string[] {
  const out: string[] = [];
  for (const [name, def] of Object.entries(cmd.options ?? {})) {
    out.push(`--${name}`);
    const short = (def as { short?: string }).short;
    if (short) out.push(`-${short}`);
  }
  return out;
}

/** Long and short spellings of value-taking options with completions. */
function valueOptions(): { flags: string[]; values: string[] | { list: string } }[] {
  const out: { flags: string[]; values: string[] | { list: string } }[] = [];
  const shorts = new Map<string, string>();
  for (const cmd of Object.values(COMMANDS)) {
    for (const [name, def] of Object.entries(cmd.options ?? {})) {
      const short = (def as { short?: string }).short;
      if (short && OPTION_VALUES[name]) shorts.set(name, short);
    }
  }
  for (const [name, values] of Object.entries(OPTION_VALUES)) {
    const flags = [`--${name}`, ...(shorts.has(name) ? [`-${shorts.get(name)}`] : [])];
    out.push({ flags, values });
  }
  return out;
}

const q = (words: readonly string[]) => words.join(" ");

export function bashCompletion(): string {
  const names = Object.keys(COMMANDS).sort();
  const optionCases = valueOptions()
    .map(({ flags, values }) => {
      const words = Array.isArray(values) ? `"${q(values)}"` : `"$(forge completion --list ${values.list} 2>/dev/null)"`;
      return `    ${flags.join("|")}) COMPREPLY=( $(compgen -W ${words} -- "$cur") ); return ;;`;
    })
    .join("\n");
  const flagCases = names.map((n) => `      ${n}) opts="${q(flagsOf(COMMANDS[n] as Command))}" ;;`).join("\n");
  const actionCases = Object.entries(COMMAND_ACTIONS)
    .map(([n, acts]) => `      ${n}) words="${q(acts)}" ;;`)
    .join("\n");
  const targetCases = Object.entries(ACTION_TARGETS)
    .map(([k, kind]) => `    ${k}) kind=${kind} ;;`)
    .join("\n");
  return `# forge shell completion for bash. Load it with:  eval "$(forge completion bash)"
_forge_complete() {
  local cur prev cmd opts words kind
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"
  COMPREPLY=()
  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${q(names)}" -- "$cur") )
    return
  fi
  case "$prev" in
${optionCases}
    --root) COMPREPLY=( $(compgen -d -- "$cur") ); return ;;
  esac
  if [[ "$cur" == -* ]]; then
    case "$cmd" in
${flagCases}
      *) opts="" ;;
    esac
    COMPREPLY=( $(compgen -W "$opts ${q(GLOBAL_FLAGS)}" -- "$cur") )
    return
  fi
  if [[ $COMP_CWORD -eq 2 ]]; then
    case "$cmd" in
${actionCases}
      *) words="" ;;
    esac
    if [[ -n "$words" ]]; then
      COMPREPLY=( $(compgen -W "$words" -- "$cur") )
      return
    fi
  fi
  kind=""
  case "$cmd:\${COMP_WORDS[2]}" in
${targetCases}
  esac
  if [[ -n "$kind" && $COMP_CWORD -eq 3 ]]; then
    COMPREPLY=( $(compgen -W "$(forge completion --list $kind 2>/dev/null)" -- "$cur") )
    return
  fi
  COMPREPLY=( $(compgen -f -- "$cur") )
}
complete -o filenames -F _forge_complete forge
`;
}

export function zshCompletion(): string {
  return `# forge shell completion for zsh. Load it (after compinit) with:  eval "$(forge completion zsh)"
autoload -U +X bashcompinit && bashcompinit
${bashCompletion().split("\n").slice(1).join("\n")}`;
}

export function fishCompletion(): string {
  const names = Object.keys(COMMANDS).sort();
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const lines = ["# forge shell completion for fish. Load it with:  forge completion fish | source", "complete -c forge -f"];
  for (const n of names) lines.push(`complete -c forge -n __fish_use_subcommand -a ${n} -d '${esc((COMMANDS[n] as Command).summary.slice(0, 80))}'`);
  for (const [n, acts] of Object.entries(COMMAND_ACTIONS)) {
    lines.push(`complete -c forge -n '__fish_seen_subcommand_from ${n}; and not __fish_seen_subcommand_from ${q(acts)}' -a '${q(acts)}'`);
  }
  for (const [key, kind] of Object.entries(ACTION_TARGETS)) {
    const [cmd, action] = key.split(":") as [string, string];
    lines.push(`complete -c forge -n '__fish_seen_subcommand_from ${cmd}; and __fish_seen_subcommand_from ${action}' -a '(forge completion --list ${kind} 2>/dev/null)'`);
  }
  for (const n of names) {
    const cmd = COMMANDS[n] as Command;
    for (const [name, def] of Object.entries(cmd.options ?? {})) {
      const d = def as { type: string; short?: string };
      const values = OPTION_VALUES[name];
      const arg = d.type === "string" ? (values ? (Array.isArray(values) ? ` -xa '${q(values)}'` : ` -xa '(forge completion --list ${values.list} 2>/dev/null)'`) : " -r") : "";
      lines.push(`complete -c forge -n '__fish_seen_subcommand_from ${n}' -l ${name}${d.short ? ` -s ${d.short}` : ""}${arg}`);
    }
  }
  lines.push("complete -c forge -l root -r -a '(__fish_complete_directories)'", "complete -c forge -l json", "complete -c forge -l help -s h");
  return `${lines.join("\n")}\n`;
}

/** Names for `--list <kind>`, read straight from the workspace (no servers, no model calls). */
async function listNames(kind: string, root: ReturnType<typeof resolvePaths>): Promise<string[]> {
  switch (kind) {
    case "agents":
      return [...new Set(["assistant", ...(await loadAgentDefinitions(join(root.forgeDir, "agents"))).agents.map((a) => a.name)])].sort();
    case "workflows":
      return (await loadWorkflowFiles(join(root.forgeDir, "workflows"))).workflows.map((w) => w.name).sort();
    case "suites":
      return existsSync(join(root.forgeDir, "evals"))
        ? (await readdir(join(root.forgeDir, "evals"))).filter((f) => /\.ya?ml$/.test(f)).map((f) => f.replace(/\.ya?ml$/, "")).sort()
        : [];
    case "skills":
      return existsSync(root.skillsDir) ? (await readdir(root.skillsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort() : [];
    case "plugins":
      return Object.keys((await readPluginLock(root)).plugins).sort();
    case "mcp-servers": {
      const file = activeMcpConfig(root);
      if (!existsSync(file)) return [];
      const raw: unknown = JSON.parse(await readFile(file, "utf8"));
      const servers = isRecord(raw) ? (isRecord(raw["mcpServers"]) ? raw["mcpServers"] : isRecord(raw["servers"]) ? raw["servers"] : {}) : {};
      return Object.keys(servers).sort();
    }
    case "catalog":
      return MCP_CATALOG.map((e) => e.id);
    case "models":
      return listPricing().map((p) => p.id);
    default:
      throw new ValidationError(`--list takes one of ${LIST_KINDS.join(", ")}`);
  }
}

export const completionCommand: Command = {
  usage: "completion [bash|zsh|fish]",
  summary: "Print a shell completion script (commands, options, agents, workflows, suites, skills, models…)",
  help:
    'bash: eval "$(forge completion bash)" in ~/.bashrc · zsh: eval "$(forge completion zsh)" after compinit in ~/.zshrc ·\n' +
    "fish: forge completion fish > ~/.config/fish/completions/forge.fish. Names (agents, workflows, eval suites, skills, plugins,\n" +
    "MCP servers, models) are read from the workspace you are in each time you press tab.",
  options: { list: { type: "string" } },
  async run(args, io) {
    const list = args.values["list"] as string | undefined;
    if (list !== undefined) {
      try {
        for (const name of await listNames(list, resolvePaths(args, io))) io.out(name);
      } catch (err) {
        if (err instanceof ValidationError && /--list takes/.test(err.message)) throw err;
        // Completion stays quiet: a broken workspace file just means no suggestions.
      }
      return 0;
    }
    const shell = args.positionals[0] ?? "bash";
    if (shell === "bash") io.out(bashCompletion());
    else if (shell === "zsh") io.out(zshCompletion());
    else if (shell === "fish") io.out(fishCompletion());
    else throw new ValidationError(`no completion for "${shell}" (bash, zsh or fish)`);
    return 0;
  },
};
