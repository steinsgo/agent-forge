# CLAUDE.md — agent-forge

Agent operations platform that combines the strongest ideas from today's agent
stacks (Claude Code skills & subagents, OpenAI Agents SDK handoffs, LangGraph
graphs, Letta/MemGPT memory, OpenHands/SWE-agent context condensers, LiteLLM-style
budgets, Langfuse-style traces) into one small, dependency-light TypeScript library,
CLI (`forge`) and local dashboard.

## Commands

```bash
npm install                 # install deps (Node >= 22.6)
npm run typecheck           # tsc --noEmit over src/, bench/, examples/
npm test                    # vitest run (all *.test.ts, no network)
npm run check               # typecheck + tests — must be green before every commit
npm run build               # emit dist/ (tsconfig.build.json, excludes tests)
npx tsx src/cli/main.ts …   # run the CLI from source (same as `npm run forge -- …`)
npx vitest run src/skills   # run one module's tests
```

## Layout

```
src/
  core/          provider-neutral types (Message, ContentBlock, ToolSpec, Usage),
                 ids, errors, EventBus (all tracing flows through events)
  providers/     ModelProvider interface; AnthropicProvider (@anthropic-ai/sdk);
                 ScriptedProvider / EchoProvider for tests and offline demos
  tokens/        heuristic token estimator (CJK-aware) + exact counter via
                 Anthropic count_tokens when credentials exist
  pricing/       per-model USD/MTok table (input, output, cache read/write) + cost()
  storage/       .forge/ workspace layout, append-only JSONL helpers
  tracing/       TraceRecorder: persists events to .forge/traces/<traceId>.jsonl
  skills/        SKILL.md parsing, registry, progressive disclosure (L1 index →
                 L2 body → L3 resources) exposed as agent tools
  context/       ContextBuilder (token-budgeted assembly), compaction strategies,
                 prompt-cache breakpoint planning
  memory/        persistent scoped memory (JSONL) + BM25 recall + memory tools
  budget/        cost ledger (every model call) + budget policies/enforcement
  agents/        Agent spec, Tool helper, AgentRunner (tool loop w/ hooks)
  orchestration/ multi-agent patterns (pipeline, parallel, supervisor/delegate,
                 handoff, evaluator loop) + DAG workflow engine
  dashboard/     zero-build local web UI (node:http + SSE + static HTML/JS)
  cli/           `forge` CLI (node:util parseArgs, no framework)
bench/           token-savings benchmarks (deterministic, offline)
examples/        runnable end-to-end examples (mock provider by default)
skills/          bundled example skills (SKILL.md format)
docs/            ROADMAP.md (work queue), ARCHITECTURE.md, BENCHMARKS.md, …
```

## Conventions

- TypeScript strict, ESM, `module: NodeNext`: relative imports use the `.js`
  suffix (`import { x } from "./foo.js"`). No default exports in src/.
- Each module has an `index.ts` barrel; `src/index.ts` re-exports the public API.
- Prefer `unknown` over `any`; validate untrusted input (tool inputs, files, HTTP).
- Tests are colocated as `*.test.ts`, use vitest, and never touch the network or
  real API keys. Use `ScriptedProvider` (deterministic responses) and temp dirs
  (`fs.mkdtemp(os.tmpdir())`) for anything that writes to disk.
- Runtime state lives in `.forge/` under the workspace root (gitignored).
- Token numbers are estimates unless produced by `AnthropicTokenCounter`
  (count_tokens API). Label estimates as such in UI/docs. Do not use tiktoken for
  Claude token counts.
- Default model id: `claude-opus-5-5`. Model ids/prices live only in
  `src/pricing/models.ts`.
- Secrets come from the environment (`ANTHROPIC_API_KEY`); never write them to
  disk, logs, traces or commits.
- Keep runtime dependencies minimal (currently `@anthropic-ai/sdk`, `yaml`).

## Workflow

- Work queue is `docs/ROADMAP.md`: take the first unchecked item, implement with
  tests, run `npm run check`, commit, `git push origin main`, then tick the box.
- Small commits; main must always be green and runnable.
- Blockers (missing credentials, network) go to the ROADMAP "Blocked" section.
- Be honest in docs: features that were not verified end-to-end are marked so.
