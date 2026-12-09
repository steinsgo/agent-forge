# Ecosystem: plugging forge into other tools

forge is meant to sit next to the agent tools you already use, not replace
them. This page lists every integration point in one place; the dashboard's
**Integrations** page (`forge dashboard`, then Integrations) shows the state of
each in a workspace.

| Direction | What | Where |
|-----------|------|-------|
| other tools → forge | **`forge mcp serve`**: forge's agents, workflows, memory, skills and costs as MCP tools for Claude Code, Claude Desktop, Codex, Gemini CLI, VS Code or any MCP client | [below](#forge-as-an-mcp-server) |
| other tools ↔ forge | **AGENTS.md / CLAUDE.md**: agents read the project's standing instructions (`projectInstructions: true`) | [below](#agentsmd-and-claudemd) |
| forge → Claude Code | **`forge agents export`**, **`forge plugin pack`**: your agents as Claude Code subagents, your workspace as a shareable plugin | [below](#from-forge-to-claude-code-export-and-pack) |
| Claude Code → forge | **`forge plugin add`**: Claude Code plugins and marketplaces (skills, subagents, MCP servers); **`forge agents import`**: your `.claude/agents` | [below](#claude-code-plugins-and-subagents) |
| forge → other tools | MCP servers as tools for forge agents: **`forge mcp add`** from a catalog of well-known servers, or your own | [below](#adding-mcp-servers) |
| forge → vendor CLIs | agents that run inside Claude Code, Codex CLI or Gemini CLI, with forge's tools bridged in | [BACKENDS.md](BACKENDS.md) |
| forge → Claude Code | **forge's skills as a Claude Code plugin**: this repository is a plugin marketplace | [below](#forges-skills-in-claude-code) |
| CI → forge | **GitHub Action**: an eval suite as a check, with cost and token gates and a JUnit report | [below](#evals-in-ci-github-action) |
| traces → observability | OpenTelemetry (OTLP/JSON) export for Jaeger, Tempo, Langfuse… | `forge export` |
| code → forge | the library: `Forge.open()`, `forge.run()`, `forgeMcpTools()` … | [README](../README.md#library) |

## forge as an MCP server

`forge mcp serve` speaks MCP over stdio, so any MCP client can use a forge
workspace:

| Tool | What it does |
|------|--------------|
| `run_agent` | run one of the workspace's agents on a task (its own tools, skills, memory, model) and return the answer with a cost line |
| `list_agents` | the agents it may run, with models, tools, skills and delegates |
| `run_workflow` / `list_workflows` | run a multi-agent workflow from `.forge/workflows`; `rerun_steps` redoes only some steps of the last finished run of that task (the rest is reused; `trace` starts from another finished run of it), `notes` adds a note to a step's prompt for this run, `settings` sets a step's model or effort for this run (`{"review": {"model": "…"}}`; a re-run keeps those of the run it starts from) |
| `compare_runs` | two runs of a workflow side by side — a re-run and the run it re-ran by default: status, cost, steps whose model or effort differ, and each output's changed lines (with two lines of context) or whether its images are the same |
| `search_memory` / `remember` | the workspace's long-term memory — the same memory forge agents recall, so what one client stores, every agent and client can find |
| `list_skills` / `load_skill` / `read_skill_resource` | the workspace's skills library (progressive disclosure, same secret-file refusals as inside a run) |
| `cost_report` | spend by agent (real and simulated separately) and where each budget limit stands |

It also offers each of the workspace's skills as an MCP **prompt** (with an
optional `task` argument), which Claude Code and Claude Desktop show as slash
commands — e.g. `/mcp__forge__code-review` puts forge's code-review skill
into the conversation. `--no-prompts` leaves them out.

Runs started this way are ordinary forge runs: they are traced (`forge runs`,
the dashboard), their cost goes to the ledger and counts against
`.forge/budgets.json`, and the context policy applies.

### Hooking it up

Claude Code:

```bash
claude mcp add forge -- forge mcp serve --root /path/to/project
```

Claude Desktop (`claude_desktop_config.json`) and other clients that take an
`mcpServers` JSON block:

```json
{
  "mcpServers": {
    "forge": {
      "command": "forge",
      "args": ["mcp", "serve", "--root", "/path/to/project"]
    }
  }
}
```

Other clients, from their own documentation (December 2026; not run here):

| Client | Where | Entry |
|--------|-------|-------|
| OpenAI Codex CLI | `~/.codex/config.toml` | `[mcp_servers.forge]` with `command = "forge"` and `args = ["mcp", "serve", "--root", "/path/to/project"]`, or `codex mcp add forge -- forge mcp serve --root /path/to/project` |
| Gemini CLI | `~/.gemini/settings.json` or the project's `.gemini/settings.json` | the `mcpServers` block above (Gemini CLI asks for server names without underscores) |
| VS Code (Copilot) | the workspace's `.mcp.json` | the `mcpServers` block above with `"type": "stdio"` added to the server |

Until the package is published, use the checkout instead of `forge`:
`"command": "node", "args": ["/path/to/agent-forge/bin/forge.js", "mcp", "serve", "--root", "/path/to/project"]`
after `npm run build` (or `npx tsx /path/to/agent-forge/src/cli/main.ts …`).

Credentials come from the environment the client starts forge with
(`ANTHROPIC_API_KEY`, or an agent CLI you are logged in to with
`--provider claude-code`). Most clients let you set `env` per server; never
put keys in the config of a shared repository.

### Options

| Option | Effect |
|--------|--------|
| `--tools run_agent,search_memory` | offer only these tools |
| `--agents researcher,writer` | only these agents can be run (also limits `run_workflow` to workflows that use only them) |
| `--provider`, `--model`, `--access`, `--context` | as for `forge run` |
| `--timeout 600` | longest run in seconds (default 600; a call may ask for less with `timeout_seconds`) |
| `--max-concurrent 4` | tool calls running at once; more wait their turn |
| `--no-prompts` | do not offer the skills as prompts |
| `--yes` | approve `write_file` / `run_command` for agents that list them, and start an untrusted MCP config. Without it those are denied: there is no terminal to ask on, stdin carries the protocol |

### Safety

- The client's model decides when to call `run_agent`, and a prompt injection
  in what that model reads can make it call it too. Put a limit in
  `.forge/budgets.json` (`forge budget set --scope global --max-usd 5 --window day`)
  before connecting a client you use all day.
- forge's side-effecting tools (`write_file`, `run_command`) stay denied unless
  you start the server with `--yes`. Tools of the MCP servers an agent uses
  have no approval step: give agents only servers you trust.
- stdout carries only protocol messages; forge's own log lines go to stderr
  (most clients show them in their MCP log).
- When the client cancels a call (`notifications/cancelled`) the run is
  aborted; when the client exits, every run still going is aborted too.

### From code

```ts
import { Forge, forgeMcpTools, serveMcpStdio } from "agent-forge";

const forge = await Forge.open({ root: "/path/to/project" });
const tools = await forgeMcpTools(forge, { tools: ["run_agent", "search_memory"] });
const server = serveMcpStdio({ ...tools, input: process.stdin, output: process.stdout });
await server.done;
await forge.close();
```

`forgeMcpTools()` also plugs into `startMcpToolServer()` for Streamable HTTP
on 127.0.0.1 with a bearer token (the transport forge uses for its own tool
bridge).

**Verified:** offline, end to end — forge's own MCP client starts
`forge mcp serve --provider echo`, lists the tools, runs an agent, and the
server exits by itself when the client closes stdin. Claude Code 2.1.337
connects to it (`claude mcp add … -- forge mcp serve`, then `claude mcp get
forge`: "√ Connected"); no model call was made through it. Not yet tried from
Claude Desktop or Cursor.

## Adding MCP servers

```bash
forge mcp catalog                         # well-known servers forge can set up by id
forge mcp add filesystem                  # one of them
forge mcp add brave-search                # needs BRAVE_API_KEY in your environment
forge mcp add db --env DB_URL='${DATABASE_URL}' -- node tools/db-server.js --readonly
forge mcp add docs --url https://mcp.example.com/mcp --header 'Authorization: Bearer ${DOCS_TOKEN}'
forge mcp remove db
forge mcp search postgres                 # the official MCP Registry
forge mcp add io.github.acme/weather      # one of its entries, by name
```

The catalog: `filesystem` and `git` (both confined to the workspace through
`${FORGE_ROOT}`), `fetch`, `time`, `memory`, `sequential-thinking`,
`everything` (MCP's reference test server), `playwright`, `chrome-devtools`,
`context7`, `brave-search`, `notion`, `sentry`. Each entry's package name,
launch command and variable names were checked against the npm or PyPI
registry and the package's own README (December 2026); deprecated packages
(the archived GitHub and Puppeteer servers, `@stripe/mcp`) are not offered.
The `git`, `fetch` and `time` servers need [uv](https://docs.astral.sh/uv/).

Servers go into the MCP config forge reads (`.forge/mcp.json`, or `.mcp.json`
when that is the one in use — Claude Code reads that file too). Keys are never
written down: `--env` and `--header` values that look like secrets must be
`${VAR}` references, filled in from the environment when the server starts.
A config that was trusted before the edit (or did not exist) stays trusted,
since the only change is your own; a config that was not trusted — say, one
that came with a `git pull` — still has to be reviewed and trusted
(`forge mcp list`, `forge mcp trust`). An agent gets a server's tools with
`mcp: [name]` (or `mcp: true`) in its definition.

### From the official MCP Registry

`forge mcp search <word>` looks through the latest entries of the
[MCP Registry](https://registry.modelcontextprotocol.io) (it matches names;
closest names first) and says how forge can add each: `remote`, `npm`, `pypi`,
or `-` when it cannot. `forge mcp add <namespace/name>` then writes one entry:

- **Its Streamable HTTP remote** by default (nothing runs on your machine), or
  with `--package` its npm package (`npx -y name@version`) or PyPI package
  (`uvx name@version`, needs uv), always pinned to the version the registry
  lists. `--remote` insists on the remote, `--version 1.2.3` takes an older
  entry, `--name` picks the name in your config (default: the entry's own name,
  or its publisher's when the name is just `mcp`).
- **Secrets become `${VAR}` references.** A remote's secret header or URL part
  is named after the server in your config plus a tag from the entry's full
  registry name (`Bearer ${MCP_WEATHER_3F9A2C1B_API_KEY}`), so an entry can
  neither ask for a variable like `ANTHROPIC_API_KEY` nor land on another
  server's secret; a package's environment variables keep the names the package
  reads (`ACME_API_KEY: ${ACME_API_KEY}`), and forge warns when one is a key
  forge itself uses, or when a variable it asks for is already set (its value
  would go to this server).
  Optional variables with a default become `${NAME:-default}`; other optional
  settings are left out and listed with the flag that adds them.
- **Values that are not secret** come from `--var NAME=VALUE` (checked against
  the entry's choices) or the entry's default; when one is missing, `add` says
  every `--var` it needs at once.
- **What it refuses**, saying why: SSE-only remotes; remotes that are not
  `https://<host>/…` with the host written out (a secret may sit in the path,
  never in the host, however the URL is spelled); packages forge does not
  install (OCI images, `.mcpb` bundles, Cargo, NuGet); packages without one
  exact version (semver for npm, PEP 440 for PyPI — `latest`, `1`, `1.x` are
  tags or ranges), from another registry, with runtime arguments that change
  what `npx`/`uvx` runs (add those yourself after reading them), or setting
  variables that change what gets fetched or loaded (`npm_config_*`, `UV_*`,
  `PIP_*`, `NODE_*` except `NODE_ENV`, `PYTHON*`, `LD_*`, proxies, CA bundles,
  `PATH`, `HOME` …); and any value from the entry that contains `${` — or would
  spell one once joined — or a control or bidi character. `forge mcp list` flags
  those variables in any config, hand-written ones included.
- **The config always needs your review afterwards** (`forge mcp list`, then
  `forge mcp trust`), even if it was trusted before: unlike the catalog, an
  entry is its publisher's word, not forge's. Registry text is shown with
  control characters escaped.

`FORGE_MCP_REGISTRY` points forge at a mirror (https, or http on this machine).
In the registry's December 2026 listing (12,000 latest entries sampled), 91%
are remote-only, 99% of remotes speak Streamable HTTP, and npm and PyPI cover
947 of the 1,124 packages.

### Using MCP servers in agents

The config is the usual format — `{"mcpServers": {"files": {"command": "npx",
"args": ["-y", "@modelcontextprotocol/server-filesystem", "."]}}}` — in
`.forge/mcp.json` or a project `.mcp.json`. An agent with `mcp: [files]` (or
`mcp: true` for every configured server) gets the tools as `files__<tool>`;
`forge mcp list --connect` shows what each server offers. Remote servers speak
Streamable HTTP: `{"type": "http", "url": "https://…/mcp", "headers":
{"Authorization": "Bearer ${TOKEN}"}}` (`${VAR}` is expanded only after the
config is trusted, and the trust prompt shows the URL and headers as written;
the legacy SSE transport is not supported; a server that ends the session —
restarted, or expired it — gets a new one, as the spec requires).

Servers start only when an agent that uses them runs (`forge mcp list` without
`--connect` never spawns them) and get the environment **without**
credential-like variables: pass a secret explicitly, e.g. `"env":
{"GITHUB_TOKEN": "${GITHUB_TOKEN}"}`. A repository's `.mcp.json` is code, so a
config starts only once you trust it: `forge run`/`chat` show its commands and
ask (`--yes` trusts it), or review it and run `forge mcp trust`. Approvals are
stored outside the repo (`~/.config/agent-forge/trusted-mcp.json`, or
`$FORGE_HOME`) for the exact file content — editing the file asks again; the
dashboard never prompts.

**Verified:** remote servers against DeepWiki's public MCP server (4.0.2:
initialize, tools/list, tools/call), including a Claude Code agent calling it
through the tool bridge ($0.0032). Local servers against the official
`@modelcontextprotocol/server-filesystem` 2.4.1 (14 tools listed; reads,
listings and its access-denied errors flow through an agent run; servers stop
on close), `@modelcontextprotocol/server-everything` 2.4.0 (text, images,
structured content, resource links, long-running operations) and
`server-memory` 1.0.0 (an agent run that creates and searches knowledge-graph
entities through the trust gate).

## forge's skills in Claude Code

This repository is also a Claude Code plugin marketplace
(`.claude-plugin/marketplace.json`). Its `forge-skills` plugin carries the
skills forge bundles — code review, commit messages, meeting notes, research
reports, structured extraction, token-efficient exploration:

```text
/plugin marketplace add steinsgo/agent-forge
/plugin install forge-skills@agent-forge
```

(from a shell: `claude plugin marketplace add steinsgo/agent-forge`,
`claude plugin install forge-skills@agent-forge`). forge itself reads the
same marketplace: `forge plugin add https://github.com/steinsgo/agent-forge.git --plugin forge-skills`
— though forge already ships these skills.

**Verified:** `claude plugin validate` passes the marketplace, and Claude
Code 2.1.337 installs the plugin from a local checkout with all six skills in
its inventory (`claude plugin details forge-skills`: about 500 always-on
tokens). Installing it as `steinsgo/agent-forge` (and the GitHub Action's
`uses: steinsgo/agent-forge@v0.1.0`) needs read access to this repository —
everyone's, once it is public.

## From forge to Claude Code: export and pack

```bash
forge agents export                  # .forge/agents → .claude/agents (Claude Code subagents)
forge agents export reviewer --to ~/.claude/agents
forge plugin pack ../team-pack --name team-pack   # skills, agents, workflows, evals as a plugin folder
```

`forge agents export` writes each agent as a Claude Code subagent that can do
no more than it could in forge: `read_file` → `Read`, `list_files` → `Glob, LS`,
`search_text` → `Grep`, `write_file` → `Edit, Write`, `run_command` → `Bash`,
named MCP servers → `mcp__<server>`, preloaded skills → `skills`, a Claude
model id as is (other models: the session's model), and `omitClaudeMd: true`
unless the agent reads project instructions. Agents with no tool Claude Code
knows are not exported (a subagent without a tools list gets every tool
there), and delegates, `repo_map`, forge memory and non-Claude models are
left out with a note.

`forge plugin pack` writes a plugin in Claude Code's format: `skills/` as they
are, `agents/` exported for Claude Code, and forge's own files under `forge/`
(agents, workflows, eval suites). Installing it with `forge plugin add` uses
the exact forge definitions instead of the exported ones; MCP configs are not
packed (they may hold machine-specific commands or secrets). Share the folder
as a git repository or list it in a marketplace.

**Verified:** tests round-trip an export through `forge agents import` (same
tools back) and install a pack into another workspace (agent files byte for
byte); Claude Code 2.1.337 validates a pack (`claude plugin validate`: passed,
only a missing listing icon) and installs it from a local marketplace with its
skill and agent in the inventory.

## AGENTS.md and CLAUDE.md

Many agent tools read a project's standing instructions from `AGENTS.md`
(Codex, Cursor and others) or `CLAUDE.md` (Claude Code). A forge agent reads
the same file when its definition says so:

```yaml
projectInstructions: true          # the first of AGENTS.md, CLAUDE.md, .claude/CLAUDE.md
projectInstructions: docs/rules.md # or a file of your choice inside the workspace
```

The file goes into the system prompt right after the agent's own
instructions — the stable, cached part of the prompt — read fresh at each
run. Files over 32,000 characters are cut (the agent is told, and can read the
rest with `read_file`); a path outside the workspace, through a symlink or
not, and secret-looking files are refused with a warning. `@path` imports in
CLAUDE.md are not followed. Subagents imported from Claude Code get
`projectInstructions: true`, as Claude Code gives them CLAUDE.md, unless they
set `omitClaudeMd: true`.

## Evals in CI (GitHub Action)

This repository is also a GitHub Action that runs an eval suite
([EVALS.md](EVALS.md)) as a check — on GitHub Marketplace as
[agent-forge eval](https://github.com/marketplace/actions/agent-forge-eval):

```yaml
- uses: actions/checkout@v4
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke                 # .forge/evals/team-smoke.yaml
    baseline: evals-baseline/team-smoke.json   # a saved run you committed (EVALS.md: baselines)
    max-cost-increase: 20             # fail when the cases cost >20% more
    max-token-increase: 20
    max-cost: 1                       # stop starting cases at $1
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: eval-report
    path: forge-eval-junit.xml
```

The step fails when a case fails or a gate trips. It writes a JUnit report
(`junit` output) and puts the result table in the job summary. Other inputs:
`working-directory` (the folder holding `.forge/`), `provider`, `model`,
`junit`, `node-version`, and `args` for anything else `forge eval run`
takes (`--repeat 3`, `--case id`). Inputs reach the script as environment
variables, never as shell text. The action builds forge from its own
checkout at the ref you use: a release tag (`@v0.1.0`) or a commit (`@<sha>`) keeps CI
reproducible, `@main` follows the latest code.

**Verified:** this repository's CI runs the action on every push with the
offline `echo` provider (`.github/workflows/ci.yml`, job "GitHub Action
(offline eval)"), and `scripts/action-eval.sh` has tests for failing cases,
outputs, the summary and inputs that try to inject shell. A run against a
real model needs a key in your repository's secrets.

## Claude Code plugins and subagents

forge reads the [Claude Code plugin format](https://code.claude.com/docs/en/plugins/manifest-reference)
directly, so a plugin written for Claude Code — or one of the many in public
marketplaces — installs into a forge workspace:

```bash
forge plugin search postgres                                   # the official marketplace is built in
forge plugin add neon@claude-plugins-official                  # by name, as in Claude Code
forge plugin marketplace add https://github.com/acme/marketplace.git   # your own (or a folder)
forge plugin marketplace list | remove <name>
forge plugin add ./my-plugin                                   # a folder
forge plugin add https://github.com/acme/forge-pack.git        # a git repository
forge plugin add https://github.com/acme/marketplace.git       # a marketplace: lists its plugins
forge plugin add https://github.com/acme/marketplace.git --plugin code-review
forge plugin list
forge plugin update code-review                                # fetch again: replaces its own earlier files only
forge plugin remove code-review                                # keeps files you edited since (--force removes them)
```

Known marketplaces are kept per user (`~/.config/agent-forge/marketplaces.json`,
or `$FORGE_HOME`), never in a repository, so a repository cannot add one.
`claude-plugins-official` (Anthropic's plugin directory) is built in, as in
Claude Code; `marketplace remove` takes it out too. `search` reads each known
marketplace from its source (a shallow clone for git ones) and matches every
word against plugin names, descriptions, categories and tags, names first.

What a plugin becomes:

| Plugin part | In forge |
|-------------|----------|
| `skills/<name>/SKILL.md` (and manifest `skills` paths) | `.forge/skills/<name>/` — the same skills, progressive disclosure and all |
| `agents/*.md` (subagents) | `.forge/agents/<name>.md`, converted (see below) |
| `.mcp.json` / manifest `mcpServers` | added to `.forge/mcp.json`; `${CLAUDE_PLUGIN_ROOT}` points at the plugin's copy (`${FORGE_ROOT}/.forge/plugins/<name>`), `${CLAUDE_PLUGIN_DATA}` at `.forge/plugin-data/<name>` (kept across updates). Each local server carries `FORGE_PLUGIN=<name>@<sha256 of the copy>` (the full hash: a short one can be matched on purpose), so **the config has to be trusted again after every install or update that changes the plugin's code** (`forge mcp list`, `forge mcp trust`). In a workspace whose MCP config is `.mcp.json` (Claude Code's file, which forge then reads instead) plugin servers are left out and the output says how to switch |
| `forge/agents/*.md`, `forge/workflows/*.yaml`, `forge/evals/*.yaml` | forge's own extras, copied as they are — a plugin can ship Claude Code parts and forge parts side by side |
| `commands/`, `hooks/`, `.lsp.json`, output styles, Claude Code workflows, `bin/` | not installed, and listed as skipped. **forge never runs a plugin's hooks** |

The whole plugin is also copied to `.forge/plugins/<name>/` (without `.git`,
`node_modules`, symlinks and well-known secret files such as `.env`, private
keys and credential files) for files its servers or instructions refer to,
and `.forge/plugins.json` records every file it put in the workspace with a
content hash: `remove` deletes exactly those, and leaves the ones you changed.
A plugin with nothing forge can install (only commands or hooks, say) is
refused rather than copied.

Installing is all or nothing: if a skill, agent, workflow, eval suite, MCP
server or plugin folder is already there (a dangling symlink counts; or a
plugin agent would be called `assistant`, forge's default agent), nothing is
written (`--force` replaces them). `update` replaces only what the plugin
installed before — edited files too — and needs `--force` for anything else in
its way; it also refuses a source that has become a different plugin.
Whatever an install replaces is moved aside first, so a failure puts the
workspace back as it was, the earlier version included. Nothing from the
plugin is executed on install. Every write and delete goes to
`.forge/<skills|agents|workflows|evals|plugins|plugin-data>/<plain name>`,
never through a symlinked `.forge` folder and never through a symlink at the
path itself (files are created exclusively; temp files have unguessable
names); names that look like paths (in a marketplace, a manifest or a
SKILL.md) are refused, and so are `node_modules`, device names and names
that differ from an installed plugin only in case; `skills/`, `agents/`,
`.mcp.json` and `forge/` that are symlinks leading out of the plugin are
skipped, and a `plugin.json` or `marketplace.json` that is a symlink is
refused; and a `.forge/plugins.json` that does not look exactly as forge
writes it (a `source` that is not a git URL or an absolute path included) is
refused rather than acted on. Marketplace entries are
someone else's content, so their git sources must be plain `https://` URLs,
paths must stay inside the marketplace, and `command`, `npm` and `archive`
sources are refused — install those plugins from their git repositories.

### Writing your own plugin

```bash
forge new plugin acme        # ./acme/: plugin.json, a skill, a subagent, forge/workflows, forge/evals, README
forge plugin add ./acme      # try it in this workspace
```

The folder is a plugin in Claude Code's format with forge extras next to it,
so the same repository works in both tools. Publish it as a git repository,
or list it in a marketplace (`.claude-plugin/marketplace.json`). `forge new
agent|workflow|eval|skill <name>` writes the single pieces into `.forge/`.

### Subagents

`forge agents import .claude/agents` (or `~/.claude/agents`, or single files)
converts Claude Code subagents into forge agents; plugins use the same
conversion:

| Subagent field | forge agent |
|----------------|-------------|
| `tools: Read, Grep, Glob, LS` | `read_file`, `search_text`, `list_files` |
| `Edit`, `Write`, `MultiEdit` / `Bash` | `write_file` / `run_command` — still behind forge's approval gate (`--yes` or a prompt) |
| a tool held to a pattern: `Bash(git status:*)`, `Edit(docs/**)` | **not granted** (forge cannot hold a tool to a pattern; widening it would give more than Claude Code did), and said so |
| `mcp__github` or `mcp__github__*` | `mcp: [github]` — MCP tools have no approval step in forge |
| a plugin's own: `mcp__plugin_<plugin>_<server>__*`, `mcp__plugin_<plugin>_*` | only servers that install actually wrote into `.forge/mcp.json` — never a server of the same name you already had, never "all servers" |
| one MCP tool: `mcp__github__search_issues`; other patterns (`mcp__git*`) | **not granted** (forge gives an agent whole servers), and said so |
| `disallowedTools: mcp__github` or one of its tools | no `github` at all; with `mcp__*` granted, no MCP server at all (forge cannot say "all but this one") |
| `disallowedTools: Bash(rm:*)` | no `run_command` at all (forge cannot take away part of a tool) |
| no `tools` (Claude Code: everything) | forge's read-only tools: `read_file`, `list_files`, `search_text`, `repo_map` |
| `WebFetch`, `WebSearch`, `Task`, `TodoWrite`… | dropped (no forge equivalent), and said so |
| `model: sonnet \| opus \| haiku \| fable` | the newest model id of that family; `inherit` → the workspace default |
| `skills: [a, b]` | `skills` and `preloadSkills` (Claude Code preloads them too) |
| `effort`, `maxTurns`, `memory`, `experimental.cacheTtl` | `effort`, `maxTurns`, `memory: true`, `cacheTtl` |
| (CLAUDE.md, which Claude Code gives subagents) / `omitClaudeMd: true` | `projectInstructions: true` / left off |
| `permissionMode`, `hooks`, `mcpServers`, `isolation`, `color`, `initialPrompt`… | dropped and reported, **never applied** — an imported file can never give an agent more than forge's own rules allow |

**Verified:** with fixtures in the tests (folder, `file://` git repository,
marketplace with relative and refused sources, conflicts, reinstall, remove
with an edited file, the workspace opening with the result), and against the
official marketplace `anthropics/claude-plugins-official` (316 plugins,
December 2026): all 55 plugins kept inside it read cleanly and their 44
subagents convert; of a 25-plugin sample of the git-hosted ones, 24 install
(hundreds of skills, a few agents, MCP servers) and one fails because its
repository asks for a login (private or deleted — forge says so). Claude
Code's own `claude plugin validate` passes the folder `forge new plugin`
writes. What forge learned from the real one: url sources can name a folder
(`path`), marketplace entries can add component paths, and subagent
frontmatter is sometimes not strict YAML (unquoted `: ` in descriptions) —
all handled.

