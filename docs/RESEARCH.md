# Landscape notes: what agent-forge borrows from whom

agent-forge's goal is to combine the strongest ideas of current agent stacks
in one small toolkit. This page maps each idea to its origin and to the module
that implements it. Descriptions of other products are from their public
documentation as understood when this was written (late 2026); they were not
re-verified during the nightly build, and agent-forge is an independent
implementation, not a port.

| Idea | Seen in | agent-forge implementation | Status |
|------|---------|----------------------------|--------|
| Skills as folders with `SKILL.md`, loaded progressively (index → body → files) | Anthropic Agent Skills, Claude Code | `skills/` registry, `load_skill` / `read_skill_resource` / `search_skills`, multi-root precedence | ✅ |
| Subagents with isolated context returning only a result | Claude Code subagents; orchestrator–worker research systems | `delegateTool`, `runSupervisor`, Markdown agent definitions with `delegates:` | ✅ |
| Agent definitions as Markdown files with frontmatter | Claude Code (`.claude/agents/*.md`) | `.forge/agents/*.md` (`model`, `tools`, `skills`, `memory`, `delegates`) | ✅ |
| Handoffs between specialist agents | OpenAI Agents SDK | `handoffTool` (`transfer_to_<agent>`), `runWithHandoffs` with routes and hop limit | ✅ |
| Graph / DAG workflows with conditional nodes | LangGraph | `Workflow` (deps, `when`, retries, concurrency, function nodes) | ✅ (no checkpoint/resume yet) |
| Evaluator–optimizer loop | Anthropic "Building effective agents" patterns | `runEvaluatorLoop` | ✅ |
| Prompt caching with a stable prefix | Anthropic prompt caching | stable-first system layout, one breakpoint + automatic tail caching; offline cache simulator | ✅ (simulated offline) |
| Clearing old tool results when context grows | Anthropic context editing | `clearOldToolResults` with keep-last, min size and batching | ✅ (client-side) |
| Summarizing old turns | Claude Code compaction, server-side compaction | `summarizeOldTurns` with safe cut points, LLM or extractive summarizer | ✅ |
| Truncating huge observations, condensing history | SWE-agent, OpenHands condensers | `truncateToolResults` (head+tail), `dedupeToolResults` | ✅ |
| Line-ranged, size-capped file tools | Claude Code, SWE-agent ACI | `read_file` (ranges, caps), `list_files`, `search_text`, opt-in `write_file`, traversal-safe | ✅ |
| Repository map within a token budget | Aider repo map | `repo_map`: files + top-level symbols (regex per language, no parser), BM25 ranking by query over split identifiers, budget-capped | ✅ (no call-graph ranking) |
| Persistent memory with recall instead of history replay | Letta/MemGPT, Mem0, Claude memory tool | `memory/` store with scopes, dedupe/merge, BM25 recall, `remember`/`recall`/`forget`, auto-injection | ✅ (lexical, no embeddings) |
| Budgets per run/team/day with hard stops | LiteLLM budgets, provider spend limits | `BudgetGuard` (run, trace, agent, global; day/month windows; warn + stop) | ✅ |
| Cost ledger and per-call tracing | Langfuse, Helicone, LangSmith | `CostLedger`, `TraceRecorder`, `forge ledger`, dashboard | ✅ |
| Typed event stream as the backbone | OpenHands event stream, OpenTelemetry-style tracing | `EventBus` + typed `ForgeEvent` union | ✅ |
| Exact token counting | Anthropic `count_tokens` | `AnthropicTokenCounter` | ✅ (not live-tested) |
| Tool interoperability via MCP | Model Context Protocol | — | planned |
| Repository map for code navigation | Aider repo map | — | idea |
| Durable workflow checkpoints / resume | LangGraph checkpointers, Temporal-style runtimes | — | idea |
| Embedding-based memory recall | Mem0, vector stores | — | idea |

## Design choices that differ from the originals

- **One event bus instead of callbacks per feature.** Tracing, ledger, budget and
  the dashboard subscribe to the same events, so adding a feature never touches
  the runner.
- **Plugins only contribute at run start.** Skills index and memory are computed
  once per run, which keeps the prompt prefix byte-stable for caching; dynamic
  content goes through tools.
- **Cache-aware compaction.** Edits that would invalidate the cached prefix are
  batched (thresholds) or applied to the tail only (duplicates keep the first
  copy) — the benchmark showed that naive dedupe *raised* cost under caching.
- **Offline first.** A scripted provider with a prompt-cache simulator makes every
  feature testable and benchmarkable without an API key; live verification is a
  separate, explicit step (`examples/live-smoke.ts`).
