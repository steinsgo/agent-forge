<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" width="116" alt="agent-forge logo: an anvil whose sparks are joined like a small graph">
</picture>

# agent-forge

**Run AI agents for less — and see where every token and dollar went.**

Skills, memory, multi-agent workflows, budgets, traces and evals in one small TypeScript package:<br>
a library, the `forge` CLI and a local dashboard. Two runtime dependencies.

[![CI](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml)
[![GitHub Marketplace: agent-forge eval](https://img.shields.io/badge/Marketplace-agent--forge%20eval-2088FF?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/agent-forge-eval)
![Node 22.6+](https://img.shields.io/badge/node-22.6%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Runtime deps: 2](https://img.shields.io/badge/runtime%20deps-2-0a7ea4)
![MCP server and client](https://img.shields.io/badge/MCP-server%20%2B%20client-6a4ce2)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

[Quick start](#quick-start) · [Highlights](#highlights) · [Works with](#works-with-your-tools) · [Docs](#documentation) · [Benchmarks](docs/BENCHMARKS.md) · [Roadmap](docs/ROADMAP.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-trace-dark.webp">
  <img src="docs/assets/dashboard-trace-light.webp" alt="forge dashboard: one multi-agent run with its cost, tokens, cache hit rate and a timeline of a lead agent delegating to two workers">
</picture>

<p align="center"><sub>One run in <code>forge dashboard</code>: a lead agent hands work to two others, every model and tool call on one timeline.<br>Demo data from the offline provider, so the cost is simulated and marked “sim”.</sub></p>

## Highlights

- 🪶 **Pay for less context.** Skills load on demand (one index line each), bulky tool output is trimmed or summarized at safe points, and prompts are laid out for caching. Offline benchmark: **−90%** tokens with a 100-skill catalog, **−72%** on a long file-reading session.
- 🔭 **See every call.** Each model and tool call lands in a trace and a cost ledger. `forge trace`, `forge ledger` and the dashboard show where the tokens and dollars went; `forge export` sends OpenTelemetry spans to Jaeger, Tempo or Langfuse.
- 💸 **Budgets that stop runs.** Limits per run, trace, agent or workspace, per day or month: a warning first, then a hard stop. Agent and workspace limits hold across several `forge` processes.
- 🤝 **Many agents, one trace.** Supervisor and `delegate`, handoffs, pipelines, parallel fan-out, evaluator loops, and YAML workflows (DAGs) that resume after a failure and put their final outputs first: the text to copy, and a cover and numbered text cards rendered without a model call (in your brand colour, if you like). Re-run one step with a note or another model, then compare the two runs side by side; run a file of tasks in one command and save each run's post and images, PNGs included (`--tasks week.txt --save posts --png`).
- 🔀 **Any model, or any agent CLI.** Claude with an API key; any OpenAI-compatible API (OpenAI, Ollama, vLLM, LM Studio, OpenRouter); or Claude Code, Codex CLI and Gemini CLI with their own logins. One workflow can mix them.
- 🧠 **Memory that recalls instead of replaying.** Scoped memories with BM25 recall (CJK-aware): **−99%** tokens against replaying the history in the benchmark.
- ✅ **Evals you can gate on.** YAML suites with checks and an LLM judge; compare models, skills or context settings case by case; a GitHub Action fails a pull request when a case fails or the cost grows past a limit.
- 🔌 **Plays well with others.** MCP both ways, Claude Code plugins and marketplaces, `.claude/agents` in and out, `AGENTS.md`.

## Quick start

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build && npm link     # puts `forge` on your PATH

cd path/to/your/project
forge init --template team                   # agents, a workflow, an eval suite, budgets
forge run "Summarize this repo" --provider echo   # offline dry run: no key needed
forge dashboard                              # http://127.0.0.1:4317
```

> [!TIP]
> For real answers, choose a model: set `ANTHROPIC_API_KEY` (the default provider); or add `--provider claude-code`, `codex` or `gemini` to use an agent CLI you have installed, with its own login; or `--provider openai --model qwen3:8b` for any OpenAI-compatible API such as a local Ollama. `forge doctor` checks what is set up.

```bash
forge chat                                    # a multi-turn session
forge workflow run report "How is auth done?" # research → critique → write
forge eval run team-smoke                     # pass rate, cost and tokens per case
forge runs && forge trace latest              # what happened, and what it cost
```

<details>
<summary><b>Every command</b></summary>

| Command | What it does |
|---------|--------------|
| `forge init [--template team\|cross-vendor]` | create `.forge/` (agents, budgets, gitignore for runtime data) |
| `forge run "<task>"` | run an agent (`--agent`, `--model`, `--context off\|light\|balanced\|aggressive\|server`, `--budget-usd`, `--timeout`, `--cache-ttl 1h`, `--allow-write`, `--allow-exec`, `--yes`, `--json`; `--provider anthropic\|openai\|echo\|claude-code\|codex\|gemini`, `--access read-only\|workspace-write\|full` for agent CLIs) |
| `forge chat` | interactive session in one trace (`/new`, `/cost`, `/exit`) |
| `forge workflow list\|show\|run` | declarative YAML workflows (`--resume` after a failure, `--rerun <step>` to redo one step of a finished run and reuse the rest, `--edit review=@post.md` to fix its text by hand and redo only what follows, `--given draft=@mine.md` to start from your own text, `--tasks week.txt` for one run per line; declared final outputs printed, images saved with the trace) |
| `forge eval list\|run\|history\|show\|compare\|add` | eval suites in `.forge/evals/*.yaml`: pass rate, cost and tokens per case, run-to-run comparison; `--model a,b --context x,y --skills on,off` compares side by side (`--repeat`, `--max-cost`, `--label`; for CI `--junit`, `--baseline` with `--max-cost-increase` / `--max-token-increase` gates); `add --from-trace latest` turns a real run into a case |
| `forge new agent\|workflow\|eval\|skill\|plugin <name>` | a commented starting point that loads as written; `plugin` makes a shareable Claude Code-format plugin folder |
| `forge agents [import <dir>\|export]` | agent definitions in `.forge/agents/*.md`; `import .claude/agents` converts Claude Code subagents, `export` writes them back as subagents |
| `forge plugin search\|add\|list\|update\|remove\|marketplace` | Claude Code plugins and marketplaces as forge skills, agents, workflows and MCP servers: `forge plugin search postgres`, `forge plugin add neon@claude-plugins-official` |
| `forge plugin pack <dir> --name n` | the workspace's skills, agents, workflows and evals as a plugin folder in Claude Code's format |
| `forge runs` / `forge trace <id\|latest>` | runs and their event timelines; `--outputs` prints a workflow run's final outputs, `--save <dir>` writes them to a folder (`--png`: a PNG of each SVG, drawn by your Chrome), `--compare <id\|rerun>` sets two runs side by side |
| `forge render cover\|cards` | a cover or numbered text cards as SVG (`--png`: and PNG) from flags, a text file or a step's JSON, without a run: try a look before spending anything |
| `forge skills list\|usage\|show\|validate\|new\|enable\|disable` | manage skills, see their token cost and which ones agents actually load |
| `forge memory list\|search\|add\|forget\|compact` | inspect and edit agent memory |
| `forge ledger [--by agent\|model\|day\|trace\|run\|hour] [--since 7d]` | cost, tokens, cache hit rate and cache savings (`--since`/`--until` take a date or a time ago: `30m`, `24h`, `7d`, `2w`) |
| `forge budget [show\|set\|rm]` | budget policy and current usage |
| `forge dashboard` | local web dashboard (binds 127.0.0.1) |
| `forge context [trace]` | where the prompt tokens went, with savings suggestions |
| `forge bench [--quick]` | offline token-savings benchmark |
| `forge export <trace> [--endpoint url]` | OpenTelemetry (OTLP/JSON) spans for Jaeger, Tempo, Langfuse… |
| `forge mcp [list\|trust] [--connect]` | MCP servers from `.forge/mcp.json` / `.mcp.json`: trust a config, list tools |
| `forge mcp catalog` / `search` / `add` / `remove` | add a well-known server by id (`forge mcp add filesystem`), one from the official MCP Registry (`forge mcp search postgres`, `forge mcp add <namespace/name>`), or your own (`-- <command>` or `--url`); keys only as `${VAR}` references |
| `forge mcp serve` | forge as an MCP server (stdio): run agents and workflows, shared memory, skills, cost report |
| `forge prune --older-than 30d` | delete old traces (the cost ledger is kept) |
| `forge doctor` / `forge models` | health check / model price table (plus `.forge/pricing.json`) |
| `forge completion bash\|zsh\|fish` | shell completion, including the agent, workflow, eval suite, skill and model names of the workspace you are in |

</details>

## A look inside

<img src="docs/assets/terminal.svg" width="100%" alt="A terminal running forge skills list, forge eval history faq and forge ledger --by agent: token cost per skill, an eval suite going from 2/4 to 4/4 with a skill, and cost and cache hits per agent">

<p align="center"><sub>The CLI over the same demo workspace: what each skill costs in every prompt, an eval suite before and after adding a skill, and cost and cache hits per agent. Real output; the costs are simulated.</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-context-dark.webp">
  <img src="docs/assets/dashboard-context-light.webp" alt="Context composition chart: estimated prompt tokens per model request for three agents, stacked by system prompt, tools and history">
</picture>

<p align="center"><sub>What filled each prompt, per agent and turn — the numbers behind <code>forge context</code>, which also suggests what to trim.</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-eval-dark.webp">
  <img src="docs/assets/dashboard-eval-light.webp" alt="An eval run compared with the previous one: pass rate 50% to 100%, cost +2.6%, two cases improved and none regressed">
</picture>

<p align="center"><sub>An eval suite before and after adding a skill: pass rate 50% → 100% for 2.6% more cost, case by case.</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-compare-dark.webp">
  <img src="docs/assets/dashboard-compare-light.webp" alt="Two runs of a promote workflow side by side: the review step moved from claude-opus-5-5 to claude-sonnet-5-5, the post's removed characters struck through and the added ones highlighted, and the same cover reused">
</picture>

<p align="center"><sub>A post's review step run again on another model with a note, next to the run before: what changed, character by character, and the cover reused rather than drawn again. Demo data; the costs are simulated.</sub></p>

## Agents are files

```markdown
---
name: researcher
description: Finds facts in the codebase
model: claude-sonnet-5-5           # or codex, gemini, claude-code, openai:<model>
tools: [read_file, list_files, search_text, repo_map]
skills: [token-efficient-exploration]
memory: true
projectInstructions: true          # the project's AGENTS.md or CLAUDE.md
delegates: [summarizer]
maxTurns: 15
---
You are a meticulous researcher. Cite file paths for every claim.
```

Put it in `.forge/agents/researcher.md`, or start from `forge new agent researcher`.
Workflows are YAML in `.forge/workflows/` ([docs/WORKFLOWS.md](docs/WORKFLOWS.md)),
eval suites YAML in `.forge/evals/` ([docs/EVALS.md](docs/EVALS.md)), and skills
are Agent Skills folders with a `SKILL.md` ([docs/SKILLS.md](docs/SKILLS.md)).

## Measured, not promised

| Technique | Scenario | Tokens | Cost |
|-----------|----------|-------:|-----:|
| Progressive skills | 100-skill catalog, the task needs one | −90% | −91% |
| Progressive skills, real catalog | the 20 public anthropics/skills: 2.5k-token index vs 75k inlined, per call | −97% | — |
| Context policy `aggressive` | a 49-call file-reading session | −72% | −54% |
| Memory recall vs replaying history | 14 questions about 40 earlier facts (the answer reached the model 14/14) | −99% | −99% |
| Prompt-cache layout | the same 49-call session | ±0% | −90% |
| Sub-agent delegation | 20 documents read, then 5 writing steps | −31% | −9% |

Offline and deterministic: estimated tokens, simulated caching, priced as Claude
Opus 5.5. Reproduce with `forge bench`; every scenario is in
[docs/BENCHMARKS.md](docs/BENCHMARKS.md).

<details>
<summary><b>Measured live through Claude Code</b> (real CLI and model, small samples)</summary>

Claude Code 2.1.335 with haiku, no API key; details in
[docs/BACKENDS.md](docs/BACKENDS.md#measured-claude-codes-own-tools-vs-forges)
and [docs/EVALS.md](docs/EVALS.md).

| Setting | Scenario | Tokens | Cost |
|---------|----------|-------:|-----:|
| `nativeTools: false` (forge's tools instead of Claude Code's) | 3 questions about this repo's source, 2 rounds, all answers right | −74% | −49% |
| the same, team template | `report` workflow (research → critique → write) | — | −56% |
| eval judge without Claude Code's tools | one judged case | 38k → 4k | −73% |

Code navigation on this repository (measured tool outputs, `npx tsx scripts/navigation-sizes.mts`):
`list_files` hits its 200-entry cap at ~1.3k tokens without covering the tree, while
`repo_map` maps all 216 files with their symbols in ~4.4k tokens, and `repo_map` with
`query: "budget enforcement"` returns the budget modules first in ~570 tokens.

</details>

## Works with your tools

| With | What you get |
|------|--------------|
| **Claude Code** | `claude mcp add forge -- forge mcp serve` gives it forge's agents, workflows, memory and skills (connection verified). `/plugin install forge-skills@agent-forge` adds forge's skills. `forge agents import .claude/agents` and `forge agents export` move subagents both ways. `--provider claude-code` runs forge agents inside it (verified live). |
| **Codex CLI**, **Gemini CLI** | `--provider codex` / `gemini` run forge agents inside them with their own logins; both can also connect to `forge mcp serve`. |
| **MCP servers** | `forge mcp add filesystem` (13 well-known servers in `forge mcp catalog`), any entry of the official MCP Registry (`forge mcp search`), or any stdio or Streamable HTTP server. A config starts only once you trust it. |
| **Claude Code plugins** | `forge plugin add neon@claude-plugins-official` turns a plugin's skills, agents and MCP servers into forge files; nothing from a plugin runs on install. |
| **OpenAI-compatible** | `--provider openai`: OpenAI, Ollama, vLLM, LM Studio, OpenRouter. |
| **GitHub Actions** | an eval suite as a check, with cost and token gates and a JUnit report. |

<details>
<summary><b>The commands in one place</b></summary>

```bash
# Use this workspace's agents, workflows, memory and skills from Claude Code
claude mcp add forge -- forge mcp serve --root /path/to/project

# Claude Code plugins: the official marketplace is built in
forge plugin search postgres
forge plugin add neon@claude-plugins-official
forge plugin add https://github.com/acme/plugin.git    # or a folder, or any git repository

# Claude Code subagents, both ways
forge agents import .claude/agents                     # Claude Code → forge
forge agents export                                    # forge → .claude/agents
forge plugin pack ../team-pack --name team-pack        # the workspace as a plugin to share

# MCP servers (keys only as ${VAR} references)
forge mcp catalog
forge mcp add filesystem

# Commented starting points that load as written
forge new agent reviewer
forge new plugin my-pack
```

```yaml
# An eval suite as a GitHub Actions check (JUnit report, cost and token gates)
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke
```

</details>

Setup for each, and what was verified how: [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md),
[docs/BACKENDS.md](docs/BACKENDS.md), [docs/PROVIDERS.md](docs/PROVIDERS.md).

## GitHub Action

Run an eval suite as a check on every pull request: the step fails when a case fails or the cost
grows past a limit, and it writes a JUnit report and a summary table.

```yaml
- uses: actions/checkout@v4
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke                          # .forge/evals/team-smoke.yaml
    baseline: evals-baseline/team-smoke.json   # a saved run you committed
    max-cost-increase: 20                      # fail when the cases cost >20% more than the baseline
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

On GitHub Marketplace: [agent-forge eval](https://github.com/marketplace/actions/agent-forge-eval). Every input (`provider`, `model`, `max-cost`,
`junit`, `args`…) and how to save a baseline:
[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#evals-in-ci-github-action).

## Library

```ts
import { Forge } from "agent-forge";

const forge = await Forge.open();   // agents, skills, memory, budgets, traces
const result = await forge.run("assistant", "List the TODOs in src/ and group them by module");
console.log(result.output, result.totalCostUsd);
await forge.close();
```

Serving a workspace over MCP from code, plugins from code, and the lower-level
pieces (`AgentRuntime`, `ContextManager`, `BudgetGuard`, `Workflow`, …):
[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#from-code) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Safe by default

- File tools stay inside the workspace and refuse well-known secret files; `write_file` and `run_command` run only after you approve them (a prompt, or `--yes`).
- A repository's MCP config starts only once you trust that exact file, and servers get no credential-like variables unless the config passes them.
- Agents run through a vendor CLI are read-only unless you pass `--access`; an agent definition can lower that, never raise it.
- Keys come from the environment only and never reach traces, the ledger or logs. None of this is a sandbox: run untrusted code in a container.

The full model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model).

## Documentation

| Doc | What is in it |
|-----|---------------|
| [Architecture](docs/ARCHITECTURE.md) | modules, data flow, the safety model |
| [Skills](docs/SKILLS.md) | progressive loading, writing and installing skills |
| [Workflows](docs/WORKFLOWS.md) | YAML workflows, checkpoints, resume, re-runs, hand edits and your own text, final outputs, cover and card images |
| [Evals](docs/EVALS.md) | suites, checks, the LLM judge, comparisons, CI |
| [Providers](docs/PROVIDERS.md) | Anthropic, OpenAI-compatible and offline providers, prices |
| [Backends](docs/BACKENDS.md) | Claude Code, Codex CLI and Gemini CLI as backends, access modes |
| [Ecosystem](docs/ECOSYSTEM.md) | MCP both ways, Claude Code plugins, the GitHub Action |
| [Benchmarks](docs/BENCHMARKS.md) | the offline token-savings scenarios |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | what each message means and what to do |
| [Roadmap](docs/ROADMAP.md) | what comes next |

## Status

> [!NOTE]
> **v0.1, a preview.** Everything above is implemented, covered by offline tests, and checked against real things where possible: the 20 public anthropics/skills skills, official MCP servers and a public remote one, every dashboard page in Chromium, an `npm pack` install, and live runs through Claude Code (about $0.58 in all).
>
> **Not yet verified against the live Claude API** — the build environment had no key; `npx tsx examples/live-smoke.ts` checks it with one. Codex CLI and Gemini CLI have not been run logged in, and the OpenAI-compatible provider is tested against local stand-ins only. Token numbers computed locally are estimates. The build log: [docs/NIGHTLY_REPORT.md](docs/NIGHTLY_REPORT.md).

## Development

```bash
npm run check      # typecheck + every test, offline
npm run build      # dist/ and the dashboard assets
npm run bench      # regenerate docs/BENCHMARKS.md
```

The README images come from `scripts/readme-images.mts` and `scripts/readme-terminal.mts` (the real dashboard and CLI over the offline demo workspace).
License: [MIT](LICENSE).
