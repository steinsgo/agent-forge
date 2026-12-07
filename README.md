# agent-forge

[中文说明](README.zh-CN.md)

**An agent operations platform that takes the best ideas from today's agent
stacks and makes them cheap, observable and composable** — one dependency-light
TypeScript package with a library, a `forge` CLI and a local dashboard.

| Pillar | What you get |
|--------|--------------|
| **Skills, loaded progressively** | Anthropic Agent Skills format (`SKILL.md`). One index line per skill in the prompt; bodies via `load_skill`, files via `read_skill_resource`. Project > user > bundled precedence, validation, per-level token report. |
| **Token-efficient context** | Head/tail truncation of huge tool output, cache-friendly duplicate removal, threshold-triggered clearing of old tool results, LLM/extractive summaries at safe cut points, prompt-cache layout (stable prefix + tail breakpoint). |
| **Multi-agent orchestration** | Supervisor + `delegate` (workers in isolated contexts), handoffs, pipelines, parallel fan-out, evaluator loops, DAG workflows in code or YAML with checkpoints/resume. One trace per job. |
| **Memory** | Scoped persistent memory (global / project / agent), dedupe-merge, BM25 recall with stemming and CJK bigrams, `remember` / `recall` / `forget` tools, budgeted auto-injection, optional automatic extraction after each run (`memory: auto`). |
| **Budgets & cost ledger** | Every model call priced at list price and recorded (Anthropic, OpenAI and Google tables built in; your own models in `.forge/pricing.json`); run / trace / agent / global limits with day/month windows, warnings and hard stops; agent and global limits hold across processes (each check also counts what other `forge` processes appended to the ledger, each call exactly once). Offline runs (`--provider echo`) are marked as simulated, not spent. |
| **Observability** | Typed event stream; traces and run index on disk; `forge trace`; dashboard with cost breakdowns, run waterfalls, context-composition charts and eval results, and the workspace's configuration problems (agents, workflows, eval suites, skills, `pricing.json`, `budgets.json`, MCP config) on its first page. |
| **Cross-vendor dispatch** | Run any agent through Claude Code, Codex CLI or Gemini CLI (`model: codex`, `--provider claude-code`) with their own logins — no API key — or on any OpenAI-compatible API: OpenAI, Ollama, vLLM, LM Studio, OpenRouter (`--provider openai`, `model: openai:<model>`). One workflow can mix vendors; skills, budgets, ledger and traces stay the same. See [docs/BACKENDS.md](docs/BACKENDS.md) and [docs/PROVIDERS.md](docs/PROVIDERS.md). |
| **Evals** | YAML suites of tasks with checks (contains, regex, tools called, cost/token/turn limits, LLM judge); `forge eval run` saves pass rate, cost and tokens per case, `forge eval compare` shows what a model, skill or context change did. See [docs/EVALS.md](docs/EVALS.md). |
| **Ecosystem** | Works with the tools you already use: `forge mcp serve` puts forge's agents, workflows, memory and skills inside Claude Code, Claude Desktop or Cursor; this repository is a Claude Code plugin marketplace (`/plugin install forge-skills@agent-forge`); `forge plugin add` installs Claude Code plugins and marketplaces, `forge agents import` your `.claude/agents`; `forge mcp add` sets up well-known MCP servers; a GitHub Action runs eval suites as CI checks. See [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md). |
| **Offline-first** | `ScriptedProvider` + prompt-cache simulator: tests, demos and benchmarks need no API key. |

## Measured token savings

From `docs/BENCHMARKS.md` (offline, deterministic, estimated tokens, simulated
caching, priced as Claude Opus 5.5 — reproduce with `forge bench`; the
real-catalog row was measured once with `forge skills add
https://github.com/anthropics/skills` + `forge skills list`):

| Technique | Scenario | Tokens | Cost |
|-----------|----------|--------|------|
| Progressive skills | 100-skill catalog, task needs 1 skill | −90% | −91% |
| Progressive skills (real catalog) | the 20 public anthropics/skills skills: index 2.5k vs 75k tokens inlined, per call | −97% | — |
| Context policy `aggressive` | 49-call file-reading session | −72% | −54% |
| Context policy `balanced` | same session | −29% | −30% |
| Sub-agent delegation | 20 documents read, then 5 writing steps | −31% | −9% |
| Memory recall vs history replay | 14 questions about 40 earlier facts (answer reached the model in 14/14) | −99% | −99% |
| Prompt-cache layout | same 49-call session | ±0% | −90% |

Code navigation on this repository (measured tool outputs, not modeled agent
behaviour; `npx tsx scripts/navigation-sizes.mts`): `list_files` hits its
200-entry cap at ~1.3k tokens without covering the tree, while `repo_map` maps
all 216 files with their symbols in ~4.4k tokens, and `repo_map` with
`query: "budget enforcement"` returns the budget modules first in ~570 tokens
(reading one of them costs ~1.9k).

Measured live (real CLI and model, small samples; details in
[docs/BACKENDS.md](docs/BACKENDS.md#measured-claude-codes-own-tools-vs-forges)
and [docs/EVALS.md](docs/EVALS.md)), Claude Code 2.1.335 with haiku, no API key:

| Setting | Scenario | Tokens | Cost |
|---------|----------|--------|------|
| `nativeTools: false` (forge's tools instead of Claude Code's) | 3 questions about this repo's source, 2 rounds, all answers right | −74% | −49% |
| same, team template | `report` workflow (research → critique → write) | — | −56% |
| Eval judge without Claude Code's tools | one judged case | 38k → 4k | −73% |

## Quick start

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build
npm link                                # optional: puts `forge` on your PATH

cd /path/to/your/project
forge init --template team              # .forge/ with agents, a workflow and budgets
forge doctor                            # checks Node, credentials, config
export ANTHROPIC_API_KEY=...            # without a key: add --provider echo (offline; its costs are simulated and marked so)
forge run "Summarize the architecture of this repository"
forge run "…" --provider claude-code    # or codex / gemini: use an installed agent CLI, no API key
export FORGE_PROVIDER=claude-code       # …or make it the default for every command (--provider still wins)
forge run "…" --provider openai --model qwen3:8b   # any OpenAI-compatible API (FORGE_OPENAI_BASE_URL, e.g. Ollama)
                                        # (verified: the whole team workflow runs this way)
forge chat                              # multi-turn session
forge workflow run report "How is authentication implemented?"
forge eval run team-smoke               # the template's eval suite: pass rate, cost, tokens
forge runs && forge trace latest        # what happened, what it cost
forge dashboard                         # http://127.0.0.1:4317
```

## CLI

| Command | What it does |
|---------|--------------|
| `forge init [--template team\|cross-vendor]` | create `.forge/` (agents, budgets, gitignore for runtime data) |
| `forge run "<task>"` | run an agent (`--agent`, `--model`, `--context off\|light\|balanced\|aggressive\|server`, `--budget-usd`, `--timeout`, `--cache-ttl 1h`, `--allow-write`, `--allow-exec`, `--yes`, `--json`; `--provider anthropic\|openai\|echo\|claude-code\|codex\|gemini`, `--access read-only\|workspace-write\|full` for agent CLIs) |
| `forge chat` | interactive session in one trace (`/new`, `/cost`, `/exit`) |
| `forge workflow list\|show\|run` | declarative YAML workflows (`--resume` after a failure) |
| `forge eval list\|run\|history\|show\|compare\|add` | eval suites in `.forge/evals/*.yaml`: pass rate, cost and tokens per case, run-to-run comparison; `--model a,b --context x,y --skills on,off` compares models/presets/skills side by side (`--repeat`, `--max-cost`, `--label`; for CI `--junit`, `--baseline` with `--max-cost-increase` / `--max-token-increase` gates); `add --from-trace latest` turns a real run into a case |
| `forge new agent\|workflow\|eval\|skill\|plugin <name>` | a commented starting point that loads as written; `plugin` makes a shareable Claude Code-format plugin folder |
| `forge agents [import <dir>\|export]` | agent definitions in `.forge/agents/*.md`; `import .claude/agents` converts Claude Code subagents, `export` writes them back as subagents |
| `forge plugin pack <dir> --name n` | the workspace's skills, agents, workflows and evals as a plugin folder in Claude Code's format, to share |
| `forge plugin search\|add\|list\|update\|remove\|marketplace` | Claude Code plugins and marketplaces as forge skills, agents, workflows and MCP servers: `forge plugin search postgres`, `forge plugin add neon@claude-plugins-official` ([docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)) |
| `forge runs` / `forge trace <id\|latest>` | runs and their event timelines |
| `forge skills list\|usage\|show\|validate\|new\|enable\|disable` | manage skills, see their token cost and which ones agents actually load |
| `forge memory list\|search\|add\|forget\|compact` | inspect and edit agent memory |
| `forge ledger [--by agent\|model\|day\|trace\|run\|hour] [--since 7d]` | cost, tokens, cache hit rate and cache savings (`--since`/`--until` take a date or a time ago: `30m`, `24h`, `7d`, `2w`) |
| `forge budget [show\|set\|rm]` | budget policy and current usage |
| `forge dashboard` | local web dashboard (binds 127.0.0.1) |
| `forge bench [--quick]` | offline token-savings benchmark |
| `forge context [trace]` | where the prompt tokens went, with savings suggestions |
| `forge export <trace> [--endpoint url]` | OpenTelemetry (OTLP/JSON) spans for Jaeger, Tempo, Langfuse… |
| `forge mcp [list\|trust] [--connect]` | MCP servers from `.forge/mcp.json` / `.mcp.json`, trust a config, list tools |
| `forge mcp catalog` / `add` / `remove` | add a well-known server by id (`forge mcp add filesystem`) or your own (`-- <command>` or `--url`); keys only as `${VAR}` references |
| `forge mcp serve` | forge as an MCP server (stdio) for Claude Code, Claude Desktop, Cursor…: run agents and workflows, shared memory, skills, cost report ([docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)) |
| `forge prune --older-than 30d` | delete old traces (the cost ledger is kept) |
| `forge doctor` / `forge models` | health check / model price table (plus `.forge/pricing.json`) |
| `forge completion bash\|zsh\|fish` | shell completion, including agent, workflow, eval suite, skill and model names from the workspace you are in (`eval "$(forge completion bash)"`) |

## Agents as files

```markdown
---
name: researcher
description: Finds facts in the codebase
model: claude-sonnet-5-5
tools: [read_file, list_files, search_text]
skills: [token-efficient-exploration]
preloadSkills: auto        # the skill that clearly matches the task goes in the prompt up front
memory: true
projectInstructions: true  # the project's AGENTS.md (or CLAUDE.md) in the prompt, as other agent tools read it
delegates: [summarizer]
maxTurns: 15
---
You are a meticulous researcher. Cite file paths for every claim.
```

Built-in tools are confined to the workspace (no `..` or symlink escapes) and
size-capped: `read_file`, `list_files`, `search_text`, and `repo_map` — each source
file with its top-level functions/classes/types within a token budget, optionally
ranked by a query (this repository maps in ~4.4k tokens; `query: "budget
enforcement"` puts `src/budget/*` first). Side-effecting tools — `write_file` and `run_command` (no shell,
timeout, output cap, credentials removed from the child environment) — are added
with `--allow-write` / `--allow-exec` and every call needs approval (interactive
prompt, or `--yes`); without an approver they are denied, even when an agent
definition lists them.

**MCP servers.** Put servers in `.forge/mcp.json` (or a project `.mcp.json`) in the
usual format — `{"mcpServers": {"files": {"command": "npx", "args": ["-y",
"@modelcontextprotocol/server-filesystem", "."]}}}` — and give an agent
`mcp: [files]` (or `mcp: true`). Tools appear as `files__<tool>`; `forge mcp list
--connect` shows what each server offers. Remote servers speak Streamable HTTP:
`{"type": "http", "url": "https://…/mcp", "headers": {"Authorization": "Bearer ${TOKEN}"}}`
(`${VAR}` is expanded only after the config is trusted; the trust prompt shows the URL
and headers as written; the legacy SSE transport is not supported; a server that ends the
session — restarted, or expired it — gets a new one, as the spec requires). Remote servers were
verified live against DeepWiki's public MCP server (4.0.2: initialize, tools/list,
tools/call), including a Claude Code agent calling it through the tool bridge
($0.0032). Local servers were verified against the official
`@modelcontextprotocol/server-filesystem` 2.4.1 (14 tools listed; reads, listings and
its access-denied errors flow through an agent run; servers stop on close) and
`@modelcontextprotocol/server-everything` 2.4.0 (text, images, structured content,
resource links, long-running operations) and `server-memory` 1.0.0 (an agent run that
creates and searches knowledge-graph entities through the trust gate). Servers start only when an agent that
uses them runs (`forge mcp list` without `--connect` never spawns them) and get the
environment **without** credential-like variables: pass a secret explicitly, e.g.
`"env": {"GITHUB_TOKEN": "${GITHUB_TOKEN}"}`. A repository's `.mcp.json` is code, so
a config starts only once you trust it: `forge run`/`chat` show its commands and ask
(`--yes` trusts it), or review it and run `forge mcp trust`. Approvals are stored
outside the repo (`~/.config/agent-forge/trusted-mcp.json`, or `$FORGE_HOME`) for the
exact file content — editing the file asks again; the dashboard never prompts.

## Cross-vendor agents (Claude Code, Codex CLI, Gemini CLI)

An agent can run inside a vendor's own agent CLI instead of calling a model API.
Name the backend in the agent's `model` — or make a CLI the default with
`--provider`:

```markdown
---
name: implementer
model: codex                  # or codex:<model>, claude-code[:model], gemini[:model]
access: workspace-write       # can only lower what the user granted with --access
---
You implement exactly the change you are asked for…
```

```bash
forge init --template cross-vendor      # implementer (Codex) + reviewer (Gemini) + verifier (Claude Code)
forge doctor                            # which agent CLIs are installed
forge workflow run second-opinion "Rename --quiet to --silent" --access workspace-write
```

Each CLI run counts as one model call, so pipelines, parallel fan-out,
`delegate` and YAML workflows work unchanged, and tokens (plus cost, where the
CLI reports it) go to the ledger. CLI agents are **read-only by default**;
`--access workspace-write` lets them edit files, `--access full` removes the
vendor's safeguards entirely. Each CLI receives only its own vendor's
credentials from your environment. Claude Code and Codex agents also get the
agent's forge tools — skills, `remember`/`recall`, `delegate`, workspace MCP
tools — through a per-run local MCP server (the **tool bridge**; verified live
with Claude Code), with each call traced like any other tool call. Limits:
Gemini CLI agents do not get the bridge yet, and Codex/Gemini do not report cost
(forge prices their tokens from OpenAI's/Google's list prices when the model is
known — `forge models`). Verified live with Claude Code; **Codex and Gemini are untested
against a logged-in CLI** — details and the access-mode mapping in
[docs/BACKENDS.md](docs/BACKENDS.md).

## Safety defaults

- File tools stay inside the workspace (symlinks cannot lead out); they, `repo_map` and
  skill resources refuse a deny list of well-known secrets files (`.env`, private keys,
  credential files, `.git/`, `.ssh/`, …) — common names, not a guarantee. `write_file` and
  `run_command` are denied unless approved — an interactive prompt (parallel calls
  ask one at a time) or `--yes`; workflows and the dashboard never approve them.
- `run_command` runs one program without a shell, with a timeout (on timeout or abort
  everything it started is stopped), an output cap and no credential-like environment
  variables.
- MCP servers from a repository's config start only after you trust that exact config
  (`forge mcp trust` or the prompt, which shows every command, argument, cwd and env
  entry) and get an allowlisted environment: keys only if the config passes them.
- Agents run through a vendor CLI (Claude Code, Codex, Gemini) are read-only unless
  you pass `--access`; an agent definition can lower that, never raise it. Inside
  such a CLI the vendor's permission system applies, not forge's tool guards.
- None of this is a sandbox: child processes run as you, and on Linux can read the
  forge process's initial environment via `/proc`. Use a container for untrusted code.
- The dashboard listens on 127.0.0.1; starting runs from it needs `--allow-runs` and a
  per-start token. `forge doctor` reports credentials, budgets and MCP trust.
- Keys are read from the environment only; they are not written to traces, the ledger
  or logs. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model).

## Library

```ts
import { Forge, defineTool } from "agent-forge";

const forge = await Forge.open();                    // workspace, skills, memory, budgets, ledger, traces
const result = await forge.run("assistant", "List the TODOs in src/ and group them by module");
console.log(result.output, result.totalCostUsd);
await forge.close();
```

Serve the same workspace to any MCP client from code (what `forge mcp serve` does):

```ts
import { Forge, forgeMcpTools, serveMcpStdio } from "agent-forge";

const forge = await Forge.open();
const server = serveMcpStdio({ ...(await forgeMcpTools(forge)), input: process.stdin, output: process.stdout });
await server.done;
await forge.close();
```

Plugins from code: `installPlugin(source, workspacePaths(root))`, `importSubagents(files, paths)`,
`convertSubagent(text)` (see [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)).

Lower-level building blocks (`AgentRuntime`, `skillsPlugin`, `memoryPlugin`,
`ContextManager`, `BudgetGuard`, `delegateTool`, `Workflow`, …) are documented in
`docs/ARCHITECTURE.md`, `docs/SKILLS.md`, `docs/WORKFLOWS.md`, `docs/EVALS.md` and `docs/PROVIDERS.md`.
When something does not work: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) (what each message means and what to do).

## Status and honesty notes

v0.1, built over two nights. Everything listed is implemented and covered by
offline tests (≈700 tests), and checked against real
things where possible: the 20 public anthropics/skills skills, the official MCP
`server-filesystem` and `server-everything` servers and a public remote MCP
server (DeepWiki), every dashboard page in Chromium, an `npm pack` → global
install of the CLI, and live runs through Claude Code (evals, workflows, the
tool bridge, the measurements above — about $0.58 in all).

**Not verified against the live Claude API** — the build environment had no API
key. That covers request mapping, streaming, tool use, cache fields,
`count_tokens`, the server-side refusal fallback (on by default; disable with
`refusalFallback: false`), server-side context editing (`--context server`) and
the 1h cache TTL. Run `npx tsx examples/live-smoke.ts` with a key to check them.
**Cross-vendor dispatch** was added afterwards: Claude Code is verified live;
the Codex CLI and Gemini CLI adapters are checked against `--help`, real
not-logged-in failures and the published event schemas, but no successful run
has been exercised yet (no OpenAI/Google login in the build environment).
The **OpenAI-compatible provider** (`--provider openai`) is tested against local
stand-in servers only: no OpenAI key, and no local model server could be run in
the build environment.
Token numbers computed locally are heuristic estimates. See `docs/ROADMAP.md`
for what is next and `docs/NIGHTLY_REPORT.md` for the build log.

## Development

```bash
npm run check      # typecheck + all tests (offline)
npm run coverage   # coverage summary
npm run build      # emit dist/ (and copy dashboard assets)
npm run bench      # regenerate docs/BENCHMARKS.md
```

License: not chosen yet (private repository; `package.json` is marked `private` and `UNLICENSED`).
