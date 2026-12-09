# CLAUDE.md — agent-forge

Agent operations platform that combines the strongest ideas from today's agent
stacks (Claude Code skills & subagents, OpenAI Agents SDK handoffs, LangGraph
graphs, Letta/MemGPT + Mem0 memory, OpenHands/SWE-agent condensers, LiteLLM-style
budgets, Langfuse-style traces, MCP tools, cross-vendor dispatch to Claude Code /
Codex CLI / Gemini CLI) in one small, dependency-light
TypeScript library, CLI (`forge`) and local dashboard.

## Commands

```bash
npm install                 # install deps (Node >= 22.6)
npm run typecheck           # tsc --noEmit over src/, bench/, examples/
npm test                    # vitest run (all *.test.ts, offline, ~1,050 tests)
npm run check               # typecheck + tests — must be green before every commit
npm run coverage            # coverage summary (v8)
npm run build               # dist/ via tsconfig.build.json + copy dashboard assets
npm run bench               # regenerate docs/BENCHMARKS.md + bench/results.json
npx tsx src/cli/main.ts …   # run the CLI from source (same as `npm run forge -- …`)
npx vitest run src/skills   # run one module's tests
npx tsx scripts/demo-workspace.mts <dir>            # realistic workspace from offline runs
npx tsx scripts/e2e-dashboard.mts <dir> <shots-dir> # Chromium check of every dashboard page
npx tsx scripts/navigation-sizes.mts [repo] [query]  # measured repo_map/list_files/search_text sizes
npx tsx scripts/readme-images.mts <ws> <out-dir>    # README screenshots (light/dark) from the demo workspace
npx tsx scripts/readme-terminal.mts <ws> <out.svg>  # README animated terminal (real CLI output, demo workspace)
npx tsx examples/live-smoke.ts                      # live API smoke test (needs a key)
```

## Layout

```
src/
  core/          types (Message, ContentBlock incl. opaque blocks, Usage), ids,
                 errors, EventBus, Tool helpers, plugin interfaces, BM25,
                 validateConversation, child-process env filters (env.ts),
                 process trees for stopping commands (process-tree.ts)
  providers/     ModelProvider; AnthropicProvider (SDK; streaming, refusal
                 fallback beta, server-side context editing beta, 1h cache TTL);
                 OpenAICompatibleProvider (Chat Completions over fetch: OpenAI,
                 Ollama, vLLM…; `openai:<model>` ids, FORGE_OPENAI_* / OPENAI_* env);
                 ScriptedProvider/EchoProvider + PromptCacheSimulator (offline)
  tokens/        CJK-aware estimator with per-segment breakdown; TokenCounter
  pricing/       per-model USD/MTok table (input/output/cache read/5m+1h writes);
                 workspace extras from .forge/pricing.json (file.ts)
  storage/       .forge/ workspace layout, JSONL helpers
  tracing/       TraceRecorder (traces/<id>.jsonl, runs.jsonl), OTLP export
  skills/        SKILL.md parse/validate (agentskills.io rules), registry,
                 progressive disclosure tools, plugin (autoPreload), install
  context/       compaction strategies, ContextManager + presets (off/light/
                 balanced/aggressive/server), cache planner, builder, analyzer,
                 trace context report
  memory/        scoped JSONL store, BM25 recall, tools, plugin, auto-extraction
  budget/        CostLedger (ledger.jsonl), BudgetGuard, policies
  agents/        AgentSpec, AgentRuntime (tool loop), definitions (.md), approval
  orchestration/ pipeline, parallel, supervisor/delegate, handoffs, evaluator,
                 Workflow (DAG) + YAML workflows + checkpoints; declared final
                 outputs (resolveOutputs), render steps (cover.ts: SVG cover
                 template, brand accent; cards.ts: text → numbered SVG cards;
                 logo.ts: a workspace logo, never from a model; png.ts: SVG → PNG with a
                 local headless Chrome/Chromium/Edge for --png, FORGE_CHROME_BIN/ARGS), preflight checks
                 before a run starts, artifacts.ts (images per trace in .forge/artifacts,
                 readWorkspaceImage), rerun.ts (re-run steps of a finished run), compare.ts (two runs side by side: line diff, outputs),
                 node-settings.ts (model/effort per node for one run, kept in
                 checkpoints; providers' describeModel says what each effort is sent as)
  mcp/           MCP clients: stdio (client.ts) and Streamable HTTP (http-client.ts),
                 config (.forge/mcp.json / .mcp.json), plugin, official MCP Registry
                 client (registry.ts: search, entry → config entry; never trusted on its word),
                 HTTP tool server (server.ts: the tool bridge for CLI agents),
                 trust store (configs start only once trusted; keyed by path + sha256)
  backends/      vendor agent CLIs as providers: claude-code, codex, gemini adapters
                 (invocation + stream parser), CliAgentProvider (one headless run =
                 one model call), RouterProvider (route by `codex:model` ids),
                 access modes (user-granted ceiling), detectBackends
  serve/         forge as MCP tools (forgeMcpTools: run_agent, run_workflow, memory,
                 skills, cost_report, compare_runs) for `forge mcp serve` (src/mcp/stdio-server.ts)
  plugins/       Claude Code plugins/marketplaces → forge files (read, subagent conversion,
                 install/remove with .forge/plugins.json lock); nothing from a plugin runs
  evals/         eval suites (.forge/evals/*.yaml): checks incl. LLM judge, runner
                 (memory snapshot, cost cap, repeat), saved runs + comparison
  tools/         workspace-confined file tools (symlink-safe)
  dashboard/     server (JSON API, SSE, control plane with CSRF token + Host
                 allowlist), render-preview.ts (POST /api/render for the Covers &
                 cards page: draws, writes nothing) and zero-build UI in static/ (vanilla JS)
  bench/         offline token-savings scenarios + markdown report
  cli/           `forge` commands (node:util parseArgs, no framework); render-command.ts
                 (`forge render cover|cards`), trace-outputs.ts (`forge trace --outputs/--save`)
  forge.ts       Forge facade: wires a workspace (bus, recorder, ledger, budgets,
                 skills, memory, MCP, context policy, runtime, agent definitions)
bench/run.ts     writes docs/BENCHMARKS.md
examples/        research-team (offline multi-agent), live-smoke
templates/team/  `forge init --template team` (agents + report workflow + eval suite)
templates/cross-vendor/  `forge init --template cross-vendor` (second-opinion workflow)
templates/promo/ `forge init --template promo` (post + rendered cover as final outputs, promote-check eval suite)
skills/          bundled example skills
scripts/         demo workspace + dashboard e2e, README images, asset copy for build
docs/            ROADMAP, ARCHITECTURE, ECOSYSTEM, SKILLS, WORKFLOWS, EVALS, PROVIDERS, BACKENDS, BENCHMARKS, RESEARCH,
                 NIGHTLY_REPORT
```

## Conventions

- TypeScript strict, ESM, `module: NodeNext`: relative imports use the `.js`
  suffix. No default exports in src/. Prefer `unknown` over `any`.
- Each module has an `index.ts` barrel; `src/index.ts` re-exports the public API.
- Validate untrusted input (tool inputs, files, HTTP bodies, model-supplied paths).
- Tests are colocated `*.test.ts` (vitest), never touch the network or real keys;
  use `ScriptedProvider` and temp dirs. Fixtures live in `__fixtures__/`
  (excluded from the build).
- Runtime state lives in `.forge/` (agents/, skills/, workflows/, evals/, budgets.json,
  mcp.json, pricing.json are config; ledger/runs/traces/memory/checkpoints/eval-runs/artifacts/saves are runtime data).
- Token numbers are estimates unless they come from the provider's usage or
  `AnthropicTokenCounter`; label estimates. Never use tiktoken for Claude counts.
- Default model id `claude-opus-5-5`; model ids/prices live only in
  `src/pricing/models.ts`.
- History edits must keep the conversation valid for the Claude API: every
  tool_use gets a tool_result, no empty text blocks, and thinking blocks are
  stripped after any edited message (history-editing check) and from history
  carried into a new run.
- Secrets come from the environment (`ANTHROPIC_API_KEY`); never write them to
  disk, logs, traces or commits.
- Vendor CLI backends: access is a ceiling the user grants (`--access`,
  `cliAccess`); repository content (agent definitions) may only lower it. Command
  paths/args come from `FORGE_*_BIN` / `FORGE_*_ARGS` env only, never from repo
  files. Backend tests use `src/backends/__fixtures__/fake-cli.mjs`, never a real CLI.
- Runtime deps: `@anthropic-ai/sdk`, `yaml` only.

## Workflow

- Work queue: `docs/ROADMAP.md`. Take the first unchecked item, implement with
  tests, `npm run check`, commit (explicit paths — never `git add -A`, the
  `.claude/worktrees/` dir must stay untracked), `git push origin main`, tick it.
- Small commits; main must always be green (CI runs typecheck/test/build on
  Node 22 and 24).
- Blockers go to the ROADMAP "Blocked" section. Be honest in docs: features not
  verified end-to-end (notably everything that needs a live API key) say so.
