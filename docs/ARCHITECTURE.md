# agent-forge architecture

agent-forge is a library + CLI + local dashboard for running LLM agents cheaply,
observably and in teams. It is deliberately small: plain TypeScript on Node 22,
two runtime dependencies (`@anthropic-ai/sdk`, `yaml`), JSONL files for state.

## Design principles

1. **Everything is an event.** The runtime emits typed events (`run.start`,
   `model.request`, `model.response`, `tool.call`, `context.compact`,
   `skill.load`, `agent.delegate`, …) on an `EventBus`. Tracing, the cost ledger,
   budget enforcement and the dashboard's live view are just subscribers. Features
   compose without knowing about each other.
2. **Small extension interfaces, not inheritance.** The runner only knows four
   interfaces from `src/core/plugin.ts`:
   - `AgentPlugin` — contributes system-prompt blocks (computed once per run, so
     the prompt prefix stays cache-stable) and tools; reacts to run end.
     Skills and memory are plugins.
   - `ContextPolicy` — rewrites the working history before each model call
     (compaction). Implemented by `ContextManager`.
   - `BudgetGate` — `check()` before every model call, including the helper
     calls made for a run (memory extraction is then skipped, compaction falls
     back to its extractive summary); throws `BudgetExceededError`.
     Implemented by `BudgetGuard`, which counts its own
     calls from events and follows `.forge/ledger.jsonl` for everyone else's:
     every model call gets an id on its `model.response` event, which the
     ledger writes on its line, and a check first reads the bytes appended
     since the last one, skipping exactly the lines of calls the guard counted
     live (a bounded set of recent ids) — so what another Forge on the same
     bus wrote before the guard watched it, or after, still counts, whatever
     happened to the file meanwhile. The ledger stays open between
     checks, so a rotated ledger (renamed or deleted and recreated) is read to
     its end before the new file is followed from its start, a rewrite in place
     is noticed by the file's first bytes, and reads are chunked (a huge ledger
     never loads whole). One guard can serve several Forges (`budgetGuard`):
     each holds it through `watch()`, and the last one to close releases the
     file. Agent and global windows thus hold across processes (a dashboard, a
     chat and a cron job on one workspace); run and trace limits are per
     process. Calls already in flight elsewhere are not visible until they are
     written, so parallel processes can overshoot by up to one call each, and
     a ledger edited in place is counted again (move it away instead).
   - `RunnerHooks` — before/after model and tool calls (approval gates, logging).
3. **Provider-neutral core.** `Message`/`ContentBlock` mirror the Anthropic
   Messages API block model (text, tool_use, tool_result, thinking) but belong to
   agent-forge. `AnthropicProvider` maps them to the official SDK;
   `ScriptedProvider` replays scripted replies offline (tests, demos, benchmarks)
   and simulates prompt caching so cost numbers stay meaningful without a key.
4. **Measure, don't guess.** Every model call is priced at list price
   (`src/pricing/models.ts`) and recorded. Token figures computed locally are
   labelled *estimates*; exact counts come from the provider's `usage` or the
   `count_tokens` endpoint (`AnthropicTokenCounter`).

## Module map

```
            ┌──────────────┐   events    ┌─────────────────────────────────────┐
  CLI ────▶ │ AgentRuntime │ ──────────▶ │ EventBus                            │
 (forge)    │  tool loop   │             │  ├─ TraceRecorder → traces/*.jsonl  │
            │  hooks       │             │  ├─ CostLedger    → ledger.jsonl    │
            └──┬───┬───┬───┘             │  ├─ BudgetGuard   (spend per scope) │
   plugins ────┘   │   └──── policies    │  └─ Dashboard SSE (live view)       │
 skills, memory    │   context, budget   └─────────────────────────────────────┘
                   ▼
            ModelProvider (Anthropic | OpenAI-compatible | Scripted | Echo | agent CLIs
                           via RouterProvider: claude-code, codex, gemini — one
                           headless run per call; `openai:<model>` → Chat Completions)

 orchestration/ builds on AgentRuntime: pipeline, parallel, supervisor+delegate,
 handoffs, evaluator loop, DAG Workflow — all share one traceId per job.
 evals/ drives Forge.run over YAML suites: one trace per case (evaltrace_…),
 checks on the answer, the trace's tools and spend, an LLM judge in its own trace.
```

| Directory | Responsibility |
|-----------|----------------|
| `core/` | types, ids, errors, EventBus, Tool, plugin interfaces, BM25, conversation validator, child-process env filters |
| `providers/` | `ModelProvider`; Anthropic adapter; OpenAI-compatible adapter (Chat Completions over fetch, see [PROVIDERS.md](PROVIDERS.md)); scripted/echo + cache simulator |
| `tokens/`, `pricing/` | estimates with per-segment breakdown; price table, `costOf`, `.forge/pricing.json` for other models |
| `storage/`, `tracing/` | `.forge/` layout, JSONL helpers, trace + run index, OTLP export, skill usage from traces |
| `skills/` | SKILL.md parsing/validation, registry, progressive disclosure tools |
| `context/` | compaction strategies, `ContextManager`, cache planner, builder |
| `memory/` | scoped persistent memory, BM25 recall, memory tools/plugin |
| `budget/` | cost ledger, budget policies, `BudgetGuard` |
| `agents/` | `AgentSpec`, `AgentRuntime`, Markdown agent definitions |
| `orchestration/` | multi-agent patterns and the DAG workflow engine; declared final outputs, render steps (covers, cards), re-runs from a recorded run (`rerun.ts`), two runs side by side (`compare.ts`), SVG → PNG with a local browser (`png.ts`) — see [WORKFLOWS.md](WORKFLOWS.md) |
| `evals/` | eval suites (YAML), checks incl. LLM judge, runner (repeat, concurrency, cost cap, memory snapshot), saved runs, comparison and cost gates, JUnit, recording runs as cases — see [EVALS.md](EVALS.md) |
| `backends/` | vendor agent CLIs (Claude Code, Codex CLI, Gemini CLI) as providers: per-CLI invocation + stream parser, `CliAgentProvider`, `RouterProvider`, access modes — see [BACKENDS.md](BACKENDS.md) |
| `tools/` | workspace-confined file tools (symlink-safe), `repo_map` (files + top-level symbols within a token budget) and `run_command` |
| `mcp/` | MCP clients (stdio, Streamable HTTP), `.forge/mcp.json` / `.mcp.json` config, MCP tools as an agent plugin, trust store for configs, small MCP servers: Streamable HTTP (the CLI tool bridge) and stdio (`forge mcp serve`) sharing one JSON-RPC handler |
| `plugins/` | Claude Code plugins and marketplaces installed as forge skills, agents (converted subagents), workflows, evals and MCP servers; lock file with content hashes for exact removal — see [ECOSYSTEM.md](ECOSYSTEM.md) |
| `serve/` | the workspace as MCP tools (`forgeMcpTools`: run agents and workflows, memory, skills, cost report) — see [ECOSYSTEM.md](ECOSYSTEM.md) |
| `dashboard/` | local HTTP server (JSON API + SSE + opt-in control plane) and zero-build UI |
| `bench/` | offline token-savings scenarios and the markdown report |
| `cli/` | the `forge` command |
| `forge.ts` | `Forge` facade wiring a workspace end to end |

## The run loop (`AgentRuntime.run`)

1. Emit `run.start`; collect system blocks (`instructions` + plugin blocks) and
   tools (agent tools + plugin tools, deterministic order for cache stability).
2. For each turn (≤ `maxTurns`):
   1. `ContextPolicy.prepare(history)` — compaction when thresholds are crossed.
   2. Build the request. With prompt caching on (default), stable system blocks go
      first with one cache breakpoint on the last stable block; volatile blocks
      (label `memory`) follow; `cacheTail` asks the provider to cache the growing
      conversation (Anthropic top-level `cache_control`).
   3. Estimate prompt tokens per segment → `model.request` event.
   4. `BudgetGate.check(scope, estTokens, model)` — may stop the run.
   5. Call the provider; price the usage; emit `model.response`.
   6. Run tool calls (parallel by default), convert errors to `is_error`
      results, emit `tool.call` / `tool.result`, append one user message with
      all results in order. A tool may return a `control` (handoff/stop).
3. Plugins' `onRunEnd`; emit `run.end` with usage, cost, status.

Statuses: `ok`, `error`, `budget_exceeded`, `max_turns`, `aborted`.

## Where the token savings come from

| Mechanism | Module | Idea borrowed from |
|-----------|--------|--------------------|
| Progressive skill disclosure: only `name: description` lines up front; bodies via `load_skill`, files via `read_skill_resource`; repeat loads answered with a short reminder | `skills/` | Anthropic Agent Skills / Claude Code |
| Tool-result clearing in batches when the context crosses a threshold (keeps the last N results; placeholder tells the model how to recover) | `context/` | Anthropic context editing |
| Head/tail truncation of oversized tool outputs; duplicate-result dedupe | `context/` | SWE-agent / OpenHands condensers |
| LLM summary of old turns at a safe cut point (never splits tool_use/tool_result) | `context/` | Claude Code compaction |
| Prompt caching: stable-prefix ordering, one system breakpoint + tail caching | `agents/`, `context/` | Anthropic prompt caching |
| Sub-agent isolation: workers explore in their own context; only the clipped answer returns | `orchestration/` | Claude Code subagents, Anthropic multi-agent research |
| Relevant-memory injection under a token budget instead of replaying history | `memory/` | Letta/MemGPT, Mem0 |
| Read-range file tools with size caps | `tools/` | Claude Code / SWE-agent ACI |

`bench/` measures these offline and deterministically; results are in
`docs/BENCHMARKS.md`.

## Safety model

- **Writes into `.forge/`** never follow a link: config and state files are
  replaced through a temp file with an unguessable name created exclusively
  (`writeFileAtomic` in `storage/safe-write.ts`) and renamed over the target;
  plugin installs, `forge agents import` and `forge skills add/remove` refuse a
  symlinked `.forge` or `.forge/<kind>` folder (`assertRealDirs`), treat any
  entry at the target path — a dangling symlink included — as taken, and
  create files exclusively after removing what they replace.
- **File tools** resolve every model-supplied path inside the workspace: the
  nearest existing ancestor is canonicalized (symlinks cannot lead outside),
  dangling symlinks are refused, directory walks never follow symlinks, and
  outputs are size-capped. Every reader that hands file contents to a model —
  these tools, `repo_map` and skill resources — refuses a deny list of
  well-known secrets files (`.env` but not `.env.example`, private keys,
  credential files, Terraform state, anything under `.git/`, `.ssh/`, `.aws/`
  …), by name and through symlinks (`isSecretPath` in `core/secrets.ts`); a
  skill folder that links to the folder it was found in or above it is not
  loaded. It is a list of common names, not a guarantee. Bridged to a CLI
  agent (`nativeTools: false`) these tools run in forge: the CLI's own
  permission rules do not apply to them.
- **Side-effecting tools** (`write_file`, `run_command`) go through an approval
  gate installed by `Forge` for every agent. Default: deny. The CLI approves
  interactively or with `--yes`; the dashboard control plane never approves.
- **`run_command`** runs one program without a shell, in the workspace, with a
  timeout and output cap, and with credential-like environment variables
  (`*KEY*`, `*TOKEN*`, `*SECRET*`, …) removed from the child environment.
  On timeout or abort the program and everything it started get SIGTERM, then
  SIGKILL a second later — also if forge exits first. The tree is found through
  `/proc` on Linux (each process checked by its start time, so a reused pid is
  left alone) and `ps` elsewhere; on Windows only the program itself is stopped,
  and double-forked or `setsid` daemons escape the tree. Clipped output keeps its
  first 60% and its real end (trailing blank lines do not count), never splitting
  a character.
- **MCP servers** are spawned only when an agent that uses them runs (opening a
  workspace, `forge mcp list`, `forge workflow show` never execute configured
  commands) and get an allowlisted environment (PATH, HOME, locale, temp dirs,
  proxy/CA and npm settings, minus anything credential-like); secrets reach a
  server only through the config's explicit `env` entries.
  `forge mcp list` prints `${VAR}` templates, not expanded values. A config file
  starts only once trusted: `McpManager({ authorize })` runs before any spawn and
  `Forge` checks a trust store outside the workspace (path + sha256 of content;
  `forge mcp trust`, or the CLI prompt / `--yes`). Edited configs ask again;
  untrusted ones leave the run going without MCP tools and log a warning.
- **Vendor CLI agents** (`backends/`) are started without a shell, in the
  workspace, with the base allowlist plus their own vendor's variables only.
  What they may do is an access mode mapped onto the vendor's permission flags;
  the mode the user grants (`--access`, default `read-only`) is a ceiling and an
  agent definition can only lower it. Executable paths and extra arguments come
  from the forge process's environment (`FORGE_*_BIN`, `FORGE_*_ARGS`), never
  from workspace files. forge's tool guards do not reach inside the CLI: there
  the vendor's sandbox and the user's own CLI settings decide.
- **Tool bridge** (`mcp/server.ts`, used by `backends/`): forge's tools reach a
  CLI agent through a per-run MCP server on 127.0.0.1 with a random bearer token,
  a Host check (no DNS rebinding) and no browser origins. The token is handed
  over in a 0600 file (Claude Code) or an environment variable (Codex), never on
  the command line, and the server stops when the run ends. Calls go through
  the runtime's normal tool path (hooks, approval gate, trace events); the
  side-effecting `write_file`/`run_command` are never bridged.
- **Not a sandbox.** Environment scrubbing keeps keys out of child processes'
  environment variables, nothing more: a child runs as your user, can read
  what you can read and, on Linux, the forge process's initial environment via
  `/proc`. Run untrusted agents, commands or MCP servers in a container, and
  keep long-lived secrets out of the environment you start them from.
- **Dashboard** binds 127.0.0.1, only answers requests whose Host header names
  the server (DNS-rebinding guard), and its control plane (`--allow-runs`)
  requires a per-start token header plus a same-origin check.
- **Skills from the internet** are copied, never executed; `forge skills add`
  validates them first.
- **`--png`** starts a Chrome, Chromium or Edge already on the computer
  (`FORGE_CHROME_BIN` / `FORGE_CHROME_ARGS` from the environment, else PATH and
  the usual install places — never a path from workspace files), headless, one
  run per image with a throwaway profile, with the environment minus anything
  credential-like. The SVG is shown through an `<img>`, so a script in it does
  not run and nothing outside it loads. Chrome's own sandbox stays on except
  when forge runs as root (Chrome does not start as root with it), and the
  browser and its helpers are stopped after 60 s.

## Observability exports

Traces are JSONL event streams under `.forge/traces/`. `forge export` converts a
trace to OpenTelemetry (OTLP/JSON): one span per run (nested by parent run),
child spans per model call (`chat <model>`) and tool call (`execute_tool
<name>`) with gen_ai semantic-convention attributes, other events as span events.
Each model span names its provider (`gen_ai.provider.name`, and `gen_ai.system`
for older tools) from the model id — the agent CLI's vendor for `codex:…` /
`gemini:…` / `claude-code:…`, else the priced model's vendor — and leaves it
out when forge cannot tell (a local model behind an OpenAI-style server).

## Persistence (`.forge/`)

```
.forge/
  agents/*.md        agent definitions (commit these)
  skills/<name>/     project skills (commit these; highest precedence)
  workflows/*.yaml   declarative workflows (commit these)
  mcp.json           MCP servers (commit if it contains no secrets)
  budgets.json       budget policy (commit this)
  evals/*.yaml       eval suites (commit these)
  pricing.json       prices for models forge's table does not know (commit this)
  checkpoints/       workflow resume state
  ledger.jsonl       one line per model call (runtime data)
  runs.jsonl         one summary per finished run
  traces/<id>.jsonl  every event of a trace
  artifacts/<id>/    images a workflow's steps made (rendered covers and cards, collected files), per trace
  saves/             the files each `--save` folder got (name, inode, size, mtime), so `--force` removes exactly those
  memory/            memory operation log
  eval-runs/<suite>/ one JSON file per eval run (runtime data)
```

All files are append-only JSONL where possible; readers skip a torn last line.

## Known limitations

- Token estimates are heuristic (±15–20%); use the Anthropic counter for exact
  numbers. Prompt-cache behaviour in offline mode is simulated.
- Server-side tool blocks (web search etc.) are not modelled in history yet.
- Client-side compaction edits history. Claude Opus 5.5 (and newer) bind each
  thinking block to the exact conversation prefix ("history-editing check",
  enforced for accounts created on/after 2026-08-31): after an earlier message
  changes, later thinking blocks are rejected with a 400. `ContextManager` therefore
  strips thinking from every message after the first edited one (a trailing run,
  which the API accepts); edits confined to the newest unsent tool result strip
  nothing. The model loses its earlier reasoning after a compaction pass — the
  price of client-side compaction. The `server` context preset avoids it: the
  Anthropic provider asks the API to clear old tool results itself
  (`context_management` / `clear_tool_uses_20250919`, beta), which does not count
  as a history edit. Not verified against the live API.
- Live Anthropic calls were not exercised in CI (no credentials); the adapter is
  covered by mapping tests against a fake client.
