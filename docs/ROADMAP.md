# agent-forge ROADMAP

Ordered work queue. Take the first unchecked item; each item = code + tests +
`npm run check` green + commit + push to `main`, then tick it here.

## P0 — Foundation

- [x] 1. Scaffold: TS/ESM project, vitest, typecheck, build, CLAUDE.md, ROADMAP
- [x] 2. Core: provider-neutral types, ids, errors, EventBus
- [x] 3. Providers: `ModelProvider` interface, `ScriptedProvider`/`EchoProvider`
      (offline), `AnthropicProvider` (@anthropic-ai/sdk, prompt caching, usage mapping)
- [x] 4. Tokens & pricing: CJK-aware estimator, `AnthropicTokenCounter`
      (count_tokens), per-model price table incl. cache read/write, `costOf(usage)`
- [x] 5. Storage & tracing: `.forge/` workspace, JSONL helpers, `TraceRecorder`

## P1 — Pillars

- [x] 6. Skills: SKILL.md parser/validator, multi-root registry with precedence,
      progressive disclosure (L1 index → L2 body → L3 resources) as tools,
      relevance ranking, per-level token report
- [x] 7. Context engineering: token-budgeted `ContextBuilder`, compaction
      strategies (tool-result clearing, head/tail truncation, duplicate-read
      dedupe, LLM summary of old turns), prompt-cache breakpoint planner
- [x] 8. Memory: scoped persistent store (JSONL), BM25 recall, memory tools
      (remember / recall / forget), budgeted auto-injection
- [x] 9. Budget & ledger: JSONL cost ledger for every model call, aggregation
      (run / agent / model / day), budget policies with warn + hard stop
- [x] 10. Agent runner: tool loop with hooks, parallel tool calls, max turns,
      budget enforcement, context management, skills + memory wiring, tracing
- [x] 11. Orchestration: pipeline, parallel fan-out/aggregate, supervisor with
      `delegate` tool (isolated sub-context, condensed result), handoff,
      evaluator–optimizer loop, DAG workflow engine

## P2 — Surfaces

- [x] 11b. Built-in workspace tools: read_file (line ranges), list_files, search_text,
      opt-in write_file — all confined to the workspace (traversal/symlink-safe)
- [x] 11c. Agent definition files (`.forge/agents/*.md`, frontmatter like Claude Code
      subagents: model, tools, skills, memory, delegates)

- [x] 12. CLI `forge`: init, skills (list/show/validate/new), run, ledger,
      budget, memory, traces, dashboard, bench
- [x] 13. Dashboard: local server (JSON API + SSE live events) — overview
      (cost/tokens), runs + trace timeline, skills catalog with token cost per
      level, memory browser, budgets, context composition
- [x] 14. Token-savings benchmark: deterministic scenarios (progressive vs eager
      skills, compaction on long tool sessions, memory recall vs full history,
      sub-agent isolation) → `docs/BENCHMARKS.md`

## P3 — Quality & docs

- [x] 15. End-to-end example: multi-agent workflow on mock provider + live smoke
      script (skips without `ANTHROPIC_API_KEY`)
- [x] 16. Docs: README quickstart, `docs/ARCHITECTURE.md`, `docs/SKILLS.md`
      authoring guide, research notes (which product inspired which feature)
- [x] 17. Bundled example skills under `skills/`
- [x] 18. CI workflow (GitHub Actions: typecheck + test on Node 22)

## P4 — Self-directed (added during the nightly build, by value to real users)

- [x] 19. MCP stdio client: tools from MCP servers via `.forge/mcp.json`
      (`mcpServers` format), agent definitions can opt in with `mcp: [...]` — verified
      against the official server-filesystem 2.4.1 (list, read, error, shutdown)
- [x] 20. `forge chat` (multi-turn session in one trace) and write access with
      approval (`--allow-write`, interactive confirm, `--yes` to pre-approve)
- [x] 21. Dashboard end-to-end check in a real browser (Playwright) against a
      workspace produced by real runs
- [x] 22. Test coverage measurement (`npm run coverage`) — 92.7% statements, 83.7% branches, 95.0% lines (2026-12-03)
- [x] 23. Benchmark-driven tuning: batch compaction so cache invalidations are rarer
      — fixed cache-hostile dedupe (cost now tracks tokens); measured that presets already
      batch history rewrites (2 passes in a 49-call session); extra batching gave no gain
- [x] 24. `forge doctor`: Node version, credentials, workspace, agents, skills, budgets
- [x] 25. Declarative workflows: `.forge/workflows/*.yaml` (nodes = agents + deps +
      prompt templates) with `forge workflow list|show|run`
- [x] 26. Workflow checkpoints: node results saved as they finish; `forge workflow run
      --resume` re-uses successful nodes (no repeat spend after a failure)
- [x] 27. Run timeouts (`timeoutMs`, `forge run --timeout`) for unattended runs
- [x] 28. `forge init --template team`: lead/researcher/critic/writer agents + `report`
      workflow, runnable immediately
- [x] 29. Live-API hardening from the Claude API guide: strip thinking after history
      edits (history-editing check), default-on server-side refusal fallback
- [x] 30. `forge skills add <dir|git-url> [--only a,b] [--force]` / `forge skills remove`
      (validated before install; nothing from the source is executed)
- [x] 31. `forge context [trace]`: per-call context composition, cache hit rate,
      compaction effect and concrete savings suggestions
- [x] 32. 1-hour prompt-cache TTL (`cacheTtl` in agent specs/definitions, `--cache-ttl 1h`
      on run/chat) with 1h/5m write split priced correctly in the ledger
- [x] 33. Skills `autoPreload`: preload a clearly-best-matching skill (BM25 margin) to
      save the load_skill round trip — measured −1 model call, −5…11 pts tokens
- [x] 34. Server-side context editing (Anthropic `clear_tool_uses`, beta) via
      `--context server`: old tool results cleared by the API, which keeps thinking
      blocks valid (client-side clearing has to strip them). Unverified live.
- [x] 35. Dashboard control plane (`forge dashboard --allow-runs`): POST /api/runs and
      /api/workflows/:name/runs with per-start CSRF token + Origin check, concurrency
      cap; GET /api/agents, /api/workflows; Host-header allowlist (DNS rebinding)
- [x] 36. Fix findings of the independent code review (10 issues, see commit log):
      fs symlink escapes, thinking replay after system/tool changes, refusal-fallback
      mapping, memory compaction on close, throwing hooks, budget flag scope, CLI
      number validation, stale dashboard memory view
- [x] 37. Dashboard UI for the control plane: new-run form on Runs (agent, context preset,
      token header, inline 400/403/429 errors), Agents page (agents, workflows by
      dependency level, run forms), live in-progress trace view; read-only servers hide it
- [x] 38. Real-world skills compatibility: all 20 skills of the public anthropics/skills
      repo parse, install and load; spec rules from agentskills.io (compatibility ≤ 500,
      < 500 lines); install blocks only on unloadable skills
- [x] 39. Mem0-style automatic memory extraction (`memory: auto` in agent definitions,
      `memoryPlugin({ extract })`): one model call after successful runs, cost tracked
- [x] 40. OpenTelemetry export (`forge export <trace> [--endpoint …/v1/traces]`): run, model
      and tool spans with gen_ai semantic-convention attributes (OTLP/JSON)
- [x] 41. `run_command` tool (no shell, workspace cwd, timeout, output cap, credentials
      scrubbed from the child env; `--allow-exec`) and a Forge-level approval gate:
      side-effecting built-in tools are denied unless an approver allows them
- [x] 42. Distribution check: `npm pack` → global install in a temp prefix → `forge init
      --template team`, doctor, run, workflow, skills list and dashboard all work from
      the installed package
- [x] 43. `validateConversation` (Messages API structural rules) + seeded runtime fuzz test:
      60 random scripts (unknown/throwing/empty/huge/gated tools, thinking, pause_turn,
      max_tokens, refusals) under aggressive compaction never produce an invalid request
- [x] 44. `forge prune --older-than 30d [--dry-run]`: delete old traces/run summaries and
      stale checkpoints, keep the cost ledger
- [x] 45. MCP safety: servers get a credential-scrubbed environment (secrets only via the
      config's `env`), start only when an agent that uses them is run, and `forge mcp`
      neither spawns servers nor prints expanded `${VAR}` secrets
- [x] 46. Fix findings of the second independent review (12 issues: dashboard concurrency
      and shutdown races, parallel approval prompts, CLI cleanup on errors, agent-definition
      scalars, workflow node ids like `constructor`, skill symlinks, 1h cache pricing on
      fallback turns)
- [x] 47. Trust gate for repository MCP configs: a `.mcp.json` starts only once trusted
      (CLI prompt or `--yes`, `forge mcp trust`); approvals live outside the repo, keyed
      by path + content hash, so an edited config asks again
- [x] 48. `forge doctor` reports MCP config trust; README "Safety defaults" section (en/zh)
- [x] 49. `workflow.start` event carries the user's task: workflow traces in the dashboard
      are titled by it (not the first node's rendered prompt); shown in `forge trace`
- [x] 50. JSONL durability: after a torn write (crash mid-append) the next record starts on
      a fresh line instead of being glued to the torn one and lost (ledger, traces, memory)
- [x] 51. Fix findings of a third independent review (7 issues, all in tonight's MCP/CLI
      hardening): trust checked against the exact parsed bytes and the path as loaded
      (no symlink borrowing), full untruncated review of what will be spawned, one
      prompt queue for trust + approvals, `forge mcp` hang, MCP env allowlist + wider
      credential filter (docs: not a sandbox), skill link text must stay inside the skill
- [x] 52. `repo_map` built-in tool (Aider-style): files with top-level symbols for TS/JS,
      Python, Go, Rust, Java/Kotlin/C#, Ruby within a token budget, ranked by a query
- [x] 53. Dashboard shows MCP trust status: `/api/agents` reports the config's trust, and
      the Agents page warns which agents will run without MCP tools (runs there never prompt)
- [x] 54. Fix findings of a fourth review (6 issues): terminal escape/bidi characters can
      no longer fake the MCP trust listing (every field printed as an inert literal, such
      server names rejected), the listing prints only when its question is on screen,
      type-ahead never answers a trust prompt, symlink text is checked where the link
      will live, credential URLs parsed like a browser, credentials flagged in args too

- [x] 55. Cross-vendor dispatch (`src/backends/`): agents run through Claude Code, Codex
      CLI or Gemini CLI — `model: codex[:model]` per agent or `--provider claude-code`
      as the default; one headless run = one model call, so every orchestration
      pattern, the ledger, budgets and traces work unchanged. `--access` ceiling
      (read-only default; definitions can only lower it), per-vendor credential
      filtering, `forge doctor` checks, `init --template cross-vendor`, docs/BACKENDS.md.
      Claude Code verified live; Codex/Gemini success paths are not (see Blocked)
- [x] 56. MCP bridge for CLI agents: serve forge's tools (skills, memory, delegate,
      workspace MCP servers) over a local MCP server and register it with each CLI
      run, so CLI agents can load skills and remember things through forge —
      per-run Streamable-HTTP server on 127.0.0.1 (token, Host check), calls traced
      through the runtime's tool path; Claude Code verified live (remember via
      `mcp__forge__remember`), Codex registration untested, Gemini not registered
- [x] 57. Record usage and cost of failed CLI runs (today a failed run records none) —
      `ModelCallError` carries what the CLI reported; the runtime books it as a
      `model.response` with `stopReason: "error"` (ledger, budgets, run totals)
- [x] 58. Price table entries for common OpenAI and Google models, so Codex/Gemini
      runs count against USD budgets (they are recorded as $0 today) — 18 OpenAI and
      10 Google models from the official pages (read 2026-12-03), long-context tiers,
      dated price changes, per-model cache-write multipliers (no premium for them)
- [x] 59. Resume vendor sessions in `forge chat` (`claude --resume`, `codex exec resume`)
      instead of replaying the transcript each turn — Claude Code done and verified
      live (turn 2 ran with `--resume`, answered from the session); resumes only when
      forge's history is exactly what the session holds, else replays. Codex/Gemini
      still replay (Codex not installed here to verify `exec resume`)

## P6 — Second night (by value to real users)

- [x] 60. Measure resume vs replay for CLI chat (live, Claude Code): resume costs more
      tokens in short chats (+27%) but keeps the CLI's own context; `forge chat --replay`
      added, numbers in docs/BACKENDS.md (`scripts/cli-chat-resume.mts`)
- [x] 61. Token-by-token streaming for Claude Code agents (`--include-partial-messages`;
      the parser already de-duplicated streamed messages) — verified live
- [x] 62. Dashboard: "Cost by backend" (Anthropic API / Claude Code / Codex CLI / Gemini CLI)
      on the overview when more than one backend ran; `byBackend` in `/api/overview`
- [x] 63. Verify the no-API-key path end to end: the team template's `report` workflow
      through Claude Code (`--provider claude-code`, haiku) — 3/3 nodes ok, $0.015
- [x] 64. Tool-bridge prompt fixes found in live runs: with `load_skill` bridged the SKILL.md
      paths are no longer listed too (the agent read each skill twice), and bridged tools
      are listed with their arguments (agents guessed `skill_name`/`fact` and failed once)
- [x] 65. Fix findings of the cross-vendor review (7 issues): repo Claude Code settings/hooks
      under read-only, access of internal calls, process-group timeouts, Claude Code spend
      before the result event, sibling-model pricing, in-flight bridge calls, resume forks

- [x] 66. Evals: `forge eval list|run|history|show|compare` over YAML suites in
      `.forge/evals/` — checks (contains, regex, equals, tools called incl. a CLI's own
      tools, cost/token/turn/time caps, status, LLM judge in its own trace), `--repeat`,
      `--max-cost`, `--model`/`--context` overrides, memory writes go to a scratch copy,
      results in `.forge/eval-runs/`, case-by-case comparison; docs/EVALS.md, team template suite

- [x] 67. Dashboard Evals page: suites with their latest result, saved runs (filter by
      suite), a run's cases with checks (failed first), tools, answer and trace link, and
      the comparison with the previous run; `/api/evals`, `/api/evals/:suite/:run`; the demo
      workspace gains two eval runs and the Chromium e2e check covers both pages

- [x] 68. `forge eval run --junit <file>`: JUnit XML for CI test reports (failures,
      errors, skipped, answer/cost/trace in system-out; XML-invalid characters replaced,
      checked with a real XML parser); docs/EVALS.md gains a GitHub Actions example

- [x] 69. `forge eval run --model a,b --context x,y`: one saved run per combination, a
      side-by-side table and the cheapest variant at the best pass rate; `--max-cost`
      spans all variants, `--junit` gets a testsuite per variant

- [x] 70. OpenAI-compatible provider (Chat Completions over fetch, no new dependency):
      `--provider openai` and `model: openai:<model>` for OpenAI, Ollama, vLLM, LM Studio,
      OpenRouter …; forge's own tool loop, streaming with split tool calls, cached-token
      usage, retries, `forge doctor` check; docs/PROVIDERS.md (offline-tested only)

- [x] 71. Fix the evals review (10 findings): `toolCalled` counts only calls that ran
      (denied/unknown/cut-off calls listed as not run, still failing `toolNotCalled`);
      `effort` is no longer sent to models without it (Claude Haiku 4.5); `compare --json`
      exits 1 on a regression; stricter judge verdicts ("PASS/FAIL: FAIL", "Fail-safe");
      the judge gets no Claude Code tools (`--tools ""`); bridged calls are not counted
      twice (Codex `mcp_tool_call`); the dashboard filters runs per suite on the server;
      incomplete or misplaced saved runs are skipped; a hint for old `.gitignore`s;
      Ctrl-C aborts, saves and exits 130; docs use current models

- [x] 72. Prices for other models in `.forge/pricing.json` (OpenRouter, Azure, self-hosted,
      fine-tunes; validated, variants match, 0 = free on purpose); `forge models` lists them,
      `forge doctor` checks the file, and unpriced OpenAI-compatible models warn once

- [x] 73. Cost/token regression gates for CI: `--baseline <run id or committed file>`,
      `--max-cost-increase` / `--max-token-increase` on `forge eval run` and `compare`
      (exit 1 when the cases both runs ran got more expensive than allowed)

- [x] 74. `forge eval add <suite> --from-trace <id|latest>`: a recorded run becomes a case
      (task, agent, starting cost/turn limits, a comment with trace, tools and answer);
      the suite file is created or appended with its comments kept

- [x] 75. Walk the README path from the packed tarball (init → doctor → live eval through
      Claude Code → JUnit → eval add → models → dashboard): `latest` picked an eval's own
      case run (eval traces are now `evaltrace_…` and skipped), ids were cut mid-word, and
      `forge init` now points key-less users at `--provider claude-code`

- [x] 76. Multi-turn eval cases (`turns: [...]`): one trace, each turn with the conversation
      so far (chat and memory behaviour), checks on the last answer, the judge sees every
      turn, a failing turn stops the rest; `eval add` records a chat trace as turns

- [x] 77. Run eval suites from the dashboard (`--allow-runs`): a two-step Run button per
      suite, "running x/y" while it goes, saved with `startedFrom=dashboard`; the job uses a
      memory snapshot and the control plane's token/origin/concurrency guards

- [x] 78. Fix the OpenAI-compatible provider review (11 findings): API key validated and
      redacted from errors (it could reach traces); strict streams (cut-off streams, error
      events, multi-line events, JSON answers); `length` + tool calls → max_tokens; OpenAI
      regional/Azure hosts; `reasoning_effort` only for reasoning models; output-limit cap for
      vLLM; `FORGE_OPENAI_*` env so Codex keeps its own endpoint; tool-call fragments without
      or reusing an index; backoff/abort; doctor uses the provider's checks; clearer errors

- [x] 79. `forge skills usage [--days N]`: loads, files read, tokens and last use per skill
      from recent traces, and the enabled skills never loaded (their index lines cost tokens on
      every call); the dashboard's Skills page gets a "Used (30d)" column

- [x] 80. `forge doctor` validates eval suites (a typo like `contians:` fails the check);
      docs/ARCHITECTURE.md covers the evals module, the OpenAI-compatible provider,
      pricing.json and eval-runs

- [x] 81. Remote MCP servers over Streamable HTTP (`"type": "http"`, `url`, `headers` with
      `${VAR}` expanded after trust): JSON and SSE replies, session id and protocol-version
      headers, notifications on the way, server requests declined, cancel on timeout/abort,
      DELETE on close; the trust prompt shows URL and headers; legacy SSE still skipped

- [x] 82. `forge eval run --skills on,off`: every case with and without skills (Forge option
      `skills: false` builds agents without the index or load_skill), side by side —
      what skills add in pass rate and cost in tokens

- [x] 83. `preloadSkills: auto | [names]` in agent definitions and `forge eval run --skills
      preload`: live, the agent never called load_skill (0/4) for a task the bundled skill
      covers; preloading puts the clearly matching skill in the prompt up front (measured)

- [x] 84. Fix the third review (10 findings): gates compared with a partial or differently
      configured run (a 27× rise passed); unpriced models passed cost checks and gates at $0
      (now "cost unknown"), deployment prices applied by the requested id; `eval add` merged
      workflow nodes and post-`/new` chats into fake conversations and re-serialized whole
      suite files; pricing overrides dropped model traits and leaked across workspaces; the
      dashboard could show "running" forever and its eval jobs bypassed shared budgets;
      new-suite quoting, multi-turn timeout messages, pricing.json validation gaps

- [x] 85. Budgets across processes: ledger lines name their writer, and every budget check
      first reads what other processes appended to `.forge/ledger.jsonl` (agent/global
      windows) — a dashboard left open, a long chat and a cron job share one daily limit

- [x] 86. Measured live: Claude Code's own tools vs forge's for codebase questions —
      `nativeTools: false` (now in agent definitions; forge's read-only file tools bridged)
      cost −49% and −74% tokens at the same pass rate; the team template's researcher,
      critic (now checks claims with forge's tools) and writer use it (`report` −56%)

- [x] 87. Budgets also gate the helper calls made for a run (found by the template's critic in
      the live `report` run): memory extraction and LLM compaction summaries called the
      provider without a check; over budget they now skip / fall back to the extractive
      summary, and their cost uses the provider's own figure and the same price lookup

- [x] 88. Dashboard: a "configuration problems" card on the overview (agents, workflows, eval
      suites, skills, pricing.json, budgets.json, MCP config — what `forge doctor` flags);
      an invalid budgets.json no longer turns the overview and budgets pages into HTTP 500s

- [x] 89. Fix the fourth review (11 findings): a local model behind an OpenAI-style server was
      billed at the requested model's price without a warning; no warning for unpriced models
      via the Anthropic API; pricing.json dropped entries over optional fields and overrides
      lost cache discounts; dashboard eval jobs ignored budgets.json edits; `watch` double
      counting; a failed open left its prices installed; auto-preloaded skills vanished on
      follow-up messages; an unpriced variant named the cheapest; pre-change chats lost their
      turns in `eval add`; dashboard runs omitted access, runs omitted the model actually used

- [x] 90. docs/TROUBLESHOOTING.md: what each common message means and what to do (no key,
      CLI not installed/logged in, unpriced models, pricing/budgets errors, denied tools,
      untrusted MCP configs, Claude Code refusing reads, skills never loaded, eval gates,
      busy dashboard port) — quotes checked against the code

- [x] 91. Calls without a price are marked in the ledger: `forge ledger` says the totals are
      incomplete and by which models, the dashboard lists them among its problems

- [x] 92. Packed-tarball walkthrough again (init → doctor → live eval through Claude Code →
      JUnit → eval add → ledger): passes; it ran into the account's usage limit first, which
      showed that a run whose cases all failed before the model answered became the default
      baseline (any cost "up from $0") — such runs are no longer baselines

- [x] 93. `forge eval run` stops at the first case that fails for a reason every case
      shares (no provider, CLI missing / not logged in / at its usage limit): the rest are
      skipped with that reason instead of failing one by one

- [x] 94. `forge doctor` asks Claude Code whether it is logged in (`claude auth status`,
      offline, no model call; only the flag and method are shown) instead of "login not
      checked"; dashboard eval comparisons note when the earlier run was configured differently

- [x] 95. Fix the fifth review (9 findings): budgets escaped when the ledger was rotated,
      and negative or huge ledger values un-blocked or broke the shared budget; pricing.json
      overrides billed long-context cache reads at 10x; the dashboard lost budget events once
      an eval job closed, and its "no price" problem never cleared; forge's file tools read
      `.env` and keys (bridged into Claude Code past the user's deny rules) — they now refuse
      secrets files in every run; docs claimed an invalid budgets.json lifts all limits (it
      refuses runs) and that `nativeTools: false` alone gives forge's read tools

- [x] 96. Tests for the least-covered paths users hit, and the bugs they found: a remote MCP
      server that ended the session (HTTP 404) left its tools dead until forge restarted — the
      client now starts a new session as the spec requires; `forge skills new` without
      `--description` (or with ": " / " #" in it) created a skill that did not parse; a typo in
      `--limit` showed "No memories yet" / "No runs yet"; the `model_context_window_exceeded`
      stop reason was read as a normal end (a cut-off tool call could run). Also covered:
      workflow failure + `--resume`, dashboard request validation and `/api/agents`, the MCP
      HTTP client's handshake/paging/abort/SSE edge cases (functions 59% → 86%)

- [x] 97. Fix the sixth review (6 findings + 1 pre-existing): a skill folder linked to the
      workspace (`.forge/skills/x -> ../..`) let `read_skill_resource` return `.env` and keys —
      skill discovery refuses such links and resources never include secrets files; the deny
      list gained the names it missed (FIDO SSH keys, `.ppk`, Terraform state, `.dev.vars`,
      `.yarnrc.yml`, …); the ledger follower lost or skipped spend on delete-and-recreate,
      copytruncate and rename rotation and crashed on a huge ledger — it now holds the file
      open and reads in chunks from the start; the dashboard and chat use prices added to
      pricing.json from their next run/turn; a bus watched by two Forges stays counted until
      both close; `forge ledger --since 7d`

- [x] 98. `FORGE_PROVIDER`: the default provider from the user's environment (e.g. `claude-code`
      for people who use their Claude Code login), for run, chat, workflow, eval and dashboard
      runs; `--provider` still wins; repository content cannot set it. `forge doctor` reports
      it, stops asking for an Anthropic key it does not need, and fails when its agent CLI is
      missing or logged out. Live check through real Claude Code 2.1.335 (haiku, $0.0012): an
      agent with `nativeTools: false` asked to read `.env` was refused by forge's `read_file`,
      said so, and the token is in no trace

- [x] 99. `forge export` names each model call's real provider (Codex → openai, Gemini CLI →
      gcp.gemini, …; left out when unknown) instead of "anthropic" for all; the dashboard keeps
      the parsed ledger and reads only appended bytes (100,000 calls: overview 809 → 408 ms,
      budgets 521 → 138 ms); tests for the stdio MCP client (scripted server), workflow-file
      validation messages and `retries:`

- [x] 100. `forge context <trace>` lists preloaded skill bodies as their own group instead of
      "skills index" (and does not call them waste); its compaction totals and each saving
      suggestion are tested. `FORGE_PROVIDER=claude-code` verified live (ledger model
      `claude-code:claude-haiku-5-5`, $0.0084)

- [x] 101. Fix the seventh review: closing the Forge that made a budget guard turned it off for
      a Forge sharing it (a regression from 97) — Forges now hold their guard like borrowers and
      the last one out releases the ledger; a symlinked `.forge/skills` (`-> ../..`) still turned
      the workspace and sibling projects into skills — project skills must now really live inside
      the workspace; service-account key files and `.p8` keys on the deny list; follower API
      edges (follow twice, watch before follow, stop during the first read, attach while
      watched); `--since 1M` no longer means a minute; "move the ledger, don't edit it" documented

- [x] 102. Packed-tarball walkthrough on tonight's final code: `npm pack` → global install in a
      fresh prefix → `init --template team` → `doctor` (with `FORGE_PROVIDER=claude-code`: no key
      asked for, Claude Code logged in) → `run`, `skills new` + `validate`, `ledger --since 7d` →
      live `eval run team-smoke` through Claude Code chosen only by `FORGE_PROVIDER`: 3/3,
      $0.0048 + judge $0.0008 → `forge dashboard` serves its pages and APIs

- [x] 103. Fix the eighth review (6 findings + 1 older): two dashboard requests at once corrupted
      the cached ledger (20,000 calls shown as 37,771) — reads are serialized; a skill folder in the
      workspace whose SKILL.md links outside it was loaded — SKILL.md must be inside too; the
      ledger readers now agree with `forge ledger` on a BOM and an unterminated last line (counted
      once); an MCP session renewal no longer outlives the caller's abort; a read-only dashboard
      ignores FORGE_PROVIDER and doctor fails when the default provider cannot work; Forges
      sharing one bus record each call once (it was written twice)
- [x] 104. Fix the ninth review (3 findings): a Forge opened on a bus another Forge had already
      spent on left that spend out of its own budget (3,268 of 3,000 tokens spent, and it still
      ran) — a regression from 103; the guard now skips a watched bus's ledger lines only while it
      counts that bus live (file and size marked when counting starts and stops, rotation-aware);
      an MCP session renewal that failed after its caller aborted could end the process with an
      unhandled rejection; the same workspace through a symlinked root recorded each call twice
- [x] 105. `forge skills validate` names a skill folder that did not load by its path in the
      workspace (it printed the absolute path as the name, ~200 columns, and cut the actual reason
      away); `--json` gives one object per issue with full messages; `skills list` and the
      dashboard no longer repeat the folder in the message. First tests of workspace-wide
      validate and of `skills usage` without traces
- [x] 106. Empty `forge eval list` / `forge workflow list` pointed at docs/EVALS.md and
      docs/WORKFLOWS.md, which the npm package does not ship: they now name `forge eval add
      <suite> --from-trace latest` and `forge init --template team`. A test pins the first-run
      message and exit code of every read command in a fresh workspace
- [x] 107. `forge doctor` checks `.forge/workflows` (a workflow that could not load passed the
      health check while the dashboard flagged it) and names each broken agent, skill, workflow
      or eval file once, relative to the workspace (an agent file was printed absolute, twice)
- [x] 108. The npm package ships the user docs the README links to (it had none of them), and
      `forge eval --help` / `forge models --help` name the doc's path on the machine; a test keeps
      README links and package contents in step. docs/SKILLS.md lists every validation code
- [x] 109. Simulated spend is marked: calls of the offline providers (`--provider echo`, the one
      `forge init` suggests without a key, and `ScriptedProvider`) were booked as claude-opus-5-5
      spend on the Anthropic API. They now carry `simulated` from the provider to the ledger;
      `forge run`/`workflow`/`chat`/`eval` print "simulated (offline provider, not spent)",
      `forge ledger` separates them, the dashboard shows them as "offline (simulated)". Budgets
      still count them (so budgets can be tried offline)
- [x] 110. `npm run bench` is reproducible: the memory-recall rows moved by a few tokens every run
      (recall lines carry random memory ids); memory stores take a `newId` generator and the
      scenario uses fixed ids of the real shape. Two runs now give identical output
- [x] 111. `run_command` stops what a command started: on timeout or abort only the command got
      SIGTERM and the call waited for every holder of its output, so `npm test` → node → a server
      ran past the timeout (1 s timeout, returned after 8 s; with a server, never). Now the whole
      process tree is stopped, an abort is reported as such, and the call returns 2 s after the
      command exits even if something it left running holds the output
- [x] 112. Fix the tenth review (4 findings in 104's budget fix): marks by file identity and byte
      offset broke under copytruncate (chat and dashboard Forges counted calls twice; a borrowed
      guard skipped another Forge's spend), inode reuse (5,000 tokens uncounted), a replaced
      recording or two workspaces on one bus (counted twice), and were never pruned. Every model
      call now gets an id that the ledger writes; a guard skips exactly the lines of calls it
      counted live (last 50,000 ids)
- [x] 113. Fix the eleventh review (8 findings): `--provider echo` only replaces the default
      provider, so eval, chat and run summaries now label from the measured simulated cost (an
      eval with a Claude Code judge was called "not spent" entirely); one-folder `skills
      validate`, the dashboard's error lists and doctor no longer show absolute paths; the init
      hint from a subfolder names `--root` (it created a nested workspace) and `forge init` warns
      inside an existing workspace; doctor fails workflows with unknown agents or cycles; a
      repeated memory id is refused
- [x] 114. Runs say when their cost was simulated: the run index records each run's simulated
      cost; `forge runs` and the dashboard's run lists mark it ("sim" / "~sim"), OTLP model spans
      carry `forge.simulated`. `forge ledger` says "1 of these calls … was"
- [x] 115. `forge eval list`, `eval history` and the variant table mark simulated run costs
      ("sim" / "~sim", legend under the table; JSON unchanged)
- [x] 116. Fix the twelfth review (run_command, call ids): a run aborted before the command
      started still ran it; a SIGTERM-ignoring descendant was never SIGKILLed once the call
      returned; the tree kill needed `ps` (now /proc on Linux); the SIGKILL phase could hit reused
      pids (processes now carry their start time); status lines claimed kills after the command had
      exited; processes left running died at their next write. Clipped output keeps the true tail,
      UTF-8 is decoded across reads, and call ids the ledger cannot carry are replaced
- [x] 117. Fix the thirteenth review: with personal skills in ~/.forge the home folder was the
      workspace of every project below it (the new hints said `--root ~`); a run's simulated total
      took in helper calls, so a real run showed "sim"; a real call with no price ($0) made mixed
      runs read "all simulated" — now decided by calls; doctor builds agents (unknown tools,
      delegates, MCP without config); simulated-vs-real comparisons are labelled and eval add takes
      no cost limit from a simulated run; path shortening only rewrites real path prefixes; OTLP run
      spans, JUnit reports and the dashboard's trace and eval pages carry the simulated cost. Not
      done: eval runs saved before 113 show plain costs (they do not record which part was simulated)
- [x] 118. Fix the fourteenth review (run_command stop, pid identity): the SIGKILL for a process
      that ignored SIGTERM was lost when forge exited within the grace period (now also sent from an
      exit hook); a /proc from another pid namespace could get unrelated processes signalled (now
      refused); the process tree was built in quadratic time; a CLI backend that had already exited
      was reported timed out or aborted when the timeout or abort came while its output drained;
      clipped output could split an emoji into a lone surrogate; `maxOutputChars: 0` kept everything
      (a 1.2 GB output crashed forge); trailing blank lines hid the real end of clipped output; a
      command that exited by itself right at the deadline while forge was busy was reported killed
      (fixed on Linux, where a finished but unreaped process can be told apart).
      Not done (low): forge keeps reading (one CPU core) a chatty background process the command
      left running; double-forked / `setsid` processes escape the tree (by design); start-time
      identity has 10 ms granularity, and macOS/BSD `ps` gives no start time at all

## P7 — Ecosystem (third session: make forge easy to plug into, extend and share)

- [x] 119. `forge mcp serve`: forge as an MCP server over stdio, so Claude Code, Claude Desktop,
      Cursor, Codex or any MCP client can run forge agents and workflows and use its memory,
      skills and cost report (budgets, tracing and approvals as in `forge run`)
- [x] 120. Plugins in the Claude Code plugin format: `forge plugin add <dir|git-url>` (and plugins
      from a marketplace) installs skills, agents (converted from subagents), MCP servers (trust
      as for any config) and forge extras (workflows, evals); `forge plugin list|remove` by lock file
- [x] 121. `forge agents import <dir>`: Claude Code subagents (`.claude/agents/*.md`) as forge agents
- [x] 122. `forge mcp add|remove` with a catalog of well-known servers (package names checked
      against the npm registry)
- [x] 123. GitHub Action: `uses: steinsgo/agent-forge@main` runs an eval suite as a CI gate
      (JUnit + cost/token gates); dogfooded in this repo's CI with the offline provider
- [x] 124. `forge completion bash|zsh|fish` (bash run in tests; zsh reuses it through bashcompinit and fish is generated, neither run here: not installed)
- [x] 125. Scaffolding: `forge new agent|workflow|eval|plugin <name>`
- [x] 126. docs/ECOSYSTEM.md: every integration point in one place (MCP both ways, plugins,
      Claude Code interop, the Action, embedding the library), linked from the README
- [x] 127. Checked against the real ecosystem (no model calls): Claude Code connects to
      `forge mcp serve`; the official plugin marketplace (316 plugins) — all 55 local plugins
      read, their 44 subagents convert, 24 of 25 sampled git-hosted plugins install (the 25th
      repository needs a login, and the error now says so); `claude plugin validate` passes
      `forge new plugin`. Fixed on the way: url sources with `path`, component paths in
      marketplace entries, lenient subagent frontmatter, compact marketplace listing
- [x] 128. This repository is a Claude Code plugin marketplace: `forge-skills` carries the bundled
      skills (`claude plugin validate` passes; Claude Code installs it from a checkout with all
      six skills); a test keeps it in step with `skills/`
- [x] 129. `projectInstructions: true` puts the project's AGENTS.md (or CLAUDE.md,
      .claude/CLAUDE.md, or a named file) in an agent's prompt after its own instructions
      (cached prefix, capped at 32k characters, workspace-confined, no secret files); imported
      Claude Code subagents get it unless `omitClaudeMd`
- [x] 130. `forge doctor` checks the ecosystem pieces: which agents read which AGENTS.md /
      CLAUDE.md (and which find none), and files installed plugins put in the workspace that
      changed or went missing since (with the command that puts them back)
- [x] 131. Dashboard "Integrations" page: how to connect the workspace to Claude Code / Claude
      Desktop / Cursor (`forge mcp serve` snippets), the MCP servers forge's agents use (commands
      as templates, trust state), installed plugins with drift, and which agents read which
      AGENTS.md / CLAUDE.md; in the Chromium e2e (desktop and mobile)
- [x] 132. Fix the fifteenth review (forge mcp serve, plugins): all 19 findings. Critical: a
      marketplace entry name like `../../.git/hooks` was used as the install folder (delete and
      write outside the workspace, then a git hook ran at the next commit) — names must be plain,
      and every write/delete goes through one checked `.forge/<kind>/<name>` target. Also: skill
      names used as paths, converted subagents granted more than Claude Code did (scoped tools,
      single MCP tools), `plugin update` swapped code behind a trusted MCP config, plugin servers
      written into Claude Code's `.mcp.json`, a tampered lock file acted on, plugin symlinks
      followed out of the plugin, half-finished installs, `assistant` taken over, MCP server
      ownership, plugin data, agent folders, installing a plugin into itself; and in `forge mcp
      serve`: load_skill once per process, SIGTERM ignored while stdin was open, `--agents` not
      covering delegates, calls with odd ids run unqueued; plus terminal escapes from plugin text
      and symlinked subagent files in `agents import`. Every fix has a test that fails on the old code
- [x] 133. Plugins by name: `forge plugin add <plugin>@<marketplace>`, `forge plugin search <words>`,
      `forge plugin marketplace list|add|remove` (per user, never from a repository; the official
      `claude-plugins-official` built in). Tried for real: `forge plugin search postgres` lists
      matches from the official marketplace and `forge plugin add neon@claude-plugins-official`
      installs 7 skills and its (untrusted until reviewed) remote MCP server
- [x] 134. forge → Claude Code: `forge agents export` (subagents that can do no more than in forge)
      and `forge plugin pack` (skills, exported agents, forge's exact files under `forge/`); a pack
      installs in forge byte for byte and Claude Code validates and installs it (skill + agent)
- [x] 135. `forge mcp serve` offers each skill as an MCP prompt too (slash commands in Claude Code and
      Claude Desktop, optional `task` argument; `--no-prompts` to leave them out)
- [x] 136. Checked the installed package (`npm pack`, global install into a temp prefix): `forge new`,
      `plugin add`, `mcp add`, `completion`, `doctor` work from the built binary, and Claude Code
      connects to the installed `forge mcp serve`. Fixed on the way: `forge … | head` crashed with an
      EPIPE stack trace (output now stops quietly), and doctor no longer warns about agents that read
      AGENTS.md / CLAUDE.md "when there is one" in a workspace that has none
- [x] 137. README redesign after studying 24 well-known READMEs (uv, opencode, langgraph, excalidraw,
      lobe-chat, ragflow, codex, claude-code…): centered header with a light/dark logo
      (`docs/assets/logo-*.svg`), badges, a language switcher (English · 简体中文 · 日本語, the
      Japanese README is new), a nav row, real dashboard screenshots in both themes as the hero
      (`scripts/readme-images.mts`, WebP), an animated terminal with real CLI output that types itself
      once scrolled into view (`scripts/readme-terminal.mts`; still under reduced motion), highlights,
      a three-step quick start, every command and
      the live measurements in collapsible blocks; the MCP details moved to ECOSYSTEM.md. Checked by
      rendering with cmark-gfm + GitHub's markdown CSS in Chromium, light/dark, desktop/phone (the
      CI badge is GitHub's own, so it shows only to people who can see the private repository)
- [x] 138. `forge mcp search` / `forge mcp add <io.github.x/y>` from the official MCP Registry
      (`registry.modelcontextprotocol.io/v0.1/servers?search=…&version=latest`, and
      `/v0.1/servers/{name}/versions/latest`). Re-surveyed 12,000 latest entries (December 2026): 10,906 remote
      only, 580 package only, 479 both; remotes streamable-http 11,588 vs sse 126; packages npm 796, pypi 151,
      mcpb 123, oci 36, cargo 17, nuget 1; 49 packages use runtimeArguments (5 only `-y`), 86 pin no version,
      101 remotes have `{vars}` in the URL, 1,802 secret headers. Built (`src/mcp/registry.ts`): search ranks the
      registry's substring matches by the server's own name; `add` takes the Streamable HTTP remote (default) or,
      with `--package`, the npm (`npx -y id@version`) / PyPI (`uvx id@version`) package pinned to its version;
      secrets become `${VAR}` references (remote ones named `MCP_<SERVER>_<VAR>` so an entry cannot ask for
      `ANTHROPIC_API_KEY`; package env keeps its names and warns for forge's own keys), other values from
      `--var NAME=VALUE` (choices checked) or defaults, all missing values reported at once; refused with the
      reason: SSE, OCI/mcpb/cargo/nuget, no or ranged version, another registry, runtime arguments other than
      `-y`, a host from a secret, unreadable arguments, and any registry value containing `${` or a control
      character or spelling `${` once joined (forge marks its own references while building a value). The
      config always needs review and `forge mcp trust` afterwards. `FORGE_MCP_REGISTRY` for mirrors (https or
      local http). Tests: 15 unit (with the injection attempts) + 5 CLI against a local stand-in registry;
      checked live against the real registry (search, a remote with a secret header, a URL variable with
      choices, an npm and a PyPI package, SSE / OCI / runtime-argument refusals) — none of the added servers
      was started.

- [x] 139. Fix the sixteenth review (a second pass over plugins and installs; 11 regression tests in
      `src/plugins/install-r16.test.ts`, each failing on the old code, and the reviewer's own scripts
      re-run: no payload runs, no file outside the workspace is written). High: a symlink at the very
      path a plugin writes (`.forge/workflows/x.yaml -> ~/.bash_profile`) was written through, and
      `forge agents import` / `forge skills add|remove` went through a symlinked `.forge/agents` or
      `.forge/skills` — targets are now checked folder by folder, any entry (a dangling link too) is
      "taken", and files are created exclusively. Medium: predictable `<file>.<pid>.tmp` names in every
      atomic write (a repository could ship 32,768 links) → one `writeFileAtomic` with a random name
      and `wx`; the 48-bit `FORGE_PLUGIN` marker → the full sha256; `update` no longer waives conflicts
      with the user's own skills, agents, servers or `assistant`, refuses a source that became another
      plugin, and a failed install or update puts everything back (earlier version and lock entry
      included) instead of deleting the user's files or orphaning trusted servers; subagent MCP grants
      (a disallowed server or tool removes the server, `mcp__plugin_<p>_*` maps only to servers that
      install wrote, never "all"); a symlinked `plugin.json` / `marketplace.json` is refused. Also:
      `node_modules`, device names and case-only name clashes refused, an unowned `.forge/plugins/<name>`
      is a conflict, lock `source` must be a git URL or absolute path, secret files are never copied
      into a plugin copy, plugins with nothing to install are refused, errors and `forge doctor` escape
      terminal control characters, `--force` takeovers move file ownership too, servers without a
      recorded hash stay on remove, a lock may name only `.forge/mcp.json`, a nameless git plugin is
      named after its repository, and `forge mcp add/remove` refuse a symlinked config
- [x] 140. MIT license (`LICENSE`, `package.json`, the plugin marketplace entry, a badge in the three
      READMEs); `package.json` keeps `private: true` until there is a decision to publish to npm
- [x] 141. The GitHub Action is released for GitHub Marketplace ("agent-forge eval"): the owner published
      release `v0.1.0` on 2026-12-08 (tag on `95ffb7e`, CI green there) from the release page, which
      a session cannot do (pushing a tag and creating a release are refused with HTTP 403); the READMEs
      and ECOSYSTEM.md pin `@v0.1.0`. The owner confirmed the listing,
      https://github.com/marketplace/actions/agent-forge-eval (the build session cannot open GitHub's web pages);
      the READMEs link it with a Marketplace badge
- [x] 142. Issue #1 (a Claude Code review step failing with "API Error: The response stream was malformed…"):
      such CLI failures — and overload, 5xx, dropped connections, rate limits — are `backend_transient`
      ("a temporary error on the model API's side … running the step again usually works"), while usage
      limits and login problems are not; the code reaches run results, `run.end`, workflow node results
      and `workflow.node` events. Dashboard workflow runs are now checkpointed like CLI ones: a run that
      stopped part-way is listed under its workflow with each step's state and "Retry N unfinished steps",
      a failed run's trace page offers the same, `POST /api/workflows/<name>/runs` takes `resume: true`
      (400 without saved progress, 409 while the same task runs), and `forge workflow list` / `--resume`
      pick up dashboard runs. Tests fail on the old code (a fake CLI that breaks off once, end to end through
      the CLI and the dashboard); Chromium check of both pages. The real error was not reproduced (no
      deterministic trigger, no live API calls in this session); forge still does not auto-retry CLI runs.
- [x] 143. Issue #2 (final text and image outputs at the top of workflow traces): workflows declare
      `outputs:` (text or image, label, `fallback`, `file:` for an image an agent step writes); the trace
      page shows a **Final outputs** card right below the summary, in declaration order (not completion
      order): text open with Copy text, images previewed with Download SVG / Download PNG (the PNG drawn by
      the viewer's browser), each linked to the step that made it; a failed declared step is stood in for by
      what it was given, marked Partial with the reason (Not produced when nothing stands in, Pending while
      running); traces without declarations look as before. `render:` steps draw a cover SVG (title,
      subtitle, label, footer; five themes; CJK word-aware wrapping, kinsoku, balanced lines, auto-fit) from
      a step's JSON with no model call; images are kept per trace in `.forge/artifacts/` (confined,
      symlink-safe, PNG/SVG content checked, adopted into a resumed run's trace, pruned with their trace)
      and served at `/api/artifacts/…` with nosniff and a sandbox CSP. CLI prints the outputs (and image
      paths), `--json` and `forge mcp serve` include them; `forge init --template promo` adds the issue's
      use case (post + cover). Also fixed in passing: `forge prune` no longer deletes through a symlinked
      `.forge/traces` or `checkpoints` folder. Tests fail on the old code; Chromium e2e checks copy, the
      PNG download (1080×1440), the partial state and mobile layout. Not done: image-generation model
      integrations (an agent can hand over its image with `file:`), font metrics (widths are estimated;
      the look depends on the viewer's fonts); not run against a live model.
- [x] 144. Issue #3 (model and reasoning settings per workflow node for one run): the dashboard's run form
      has a collapsed Model settings section (each agent step with its agent's model and effort, where the
      model goes, what each effort level is sent as there, known vs unverified models, suggestions from the
      model table routed the ways forge runs them); `settings` on `POST /api/workflows/<name>/runs` and
      `--node-model` / `--node-effort` on `forge workflow run` set them for one run, leaving the YAML and
      agent files as they are. Impossible settings are refused per step before anything runs (unknown or
      render steps, bad levels, a model the backend does not run, an effort the backend would not send);
      backend rejections at run time fail the step. Every provider says what it sends from the same mapping
      its adapter uses (`describeModel`); traces record the effort asked for (`run.start`, `model.request`),
      the value sent (`effortSent`, `null` when none) and the model the backend reports (`reportedModel`),
      and `workflow.start` lists each step's settings (`overridden`, `saved`); the trace page shows them, old
      traces render as before. Checkpoints keep the resolved settings and a resume goes on with them, even
      after an agent file changed. Fidelity fix: Codex got `xhigh`/`max` as `high`; its docs now list the
      levels as model-dependent (low … xhigh, max), so they are passed as they are (Claude Code's `--effort`
      takes all five, checked against its `--help`; OpenAI's API still gets `high`, and says so). Tests fail
      on the old code (dashboard runs, resume after an agent edit, fake Codex/Gemini/Claude Code through the
      CLI); Chromium check of the form (light/dark, phone width) and the trace. Not verified against live
      backends: whether a given Codex model takes `xhigh`/`max`, and account availability of any model.
- [x] 145. Issue #4 (a CJK cover title ending in one character, `跨模型任务，/每一步都查得/清`): line breaking
      now works on break positions, so an orphaned last line is mended by moving the break before it back a
      word (same size; never an author's own line break; the moved words must fit), else by a size up to 15%
      smaller without one; the first fit stands only when neither helps. The issue's input now gives
      `跨模型任务，/每一步都/查得清` at 140 px. Over 222 test layouts (three sources, 4–40 characters, with and
      without a subtitle) the old code left 6 orphans and the new none, text unchanged. Regression tests on
      `renderCoverSvg`'s lines fail on the old code; explicit breaks and truncation are covered too.
- [x] 146. Issue #5 (existing workspace images as final outputs): `attach: [paths…]` steps copy listed PNG/SVG
      files into the trace's artifacts (`<node>-<n>-<name>`, in order) with no model call and no agent write
      access, through the same checks as `file:` outputs (containment, no symlinks out or secrets files,
      content sniffed, 16 MB) minus freshness, which agent outputs keep. A file that cannot be taken in is
      named with its reason (`unattached` on the node result, the `workflow.node` event and the resolved
      output; "Not attached" in the dashboard, stderr in the CLI, a line in `forge mcp serve`) while the rest
      go through; the step fails only when none can. The trace keeps the copy when the source changes. With
      several images in one output each gets its own download buttons. The demo workspace has a launch run
      (post, cover, two existing images, one missing file), checked in the Chromium e2e. Tests fail on the
      old code.
- [x] 147. Issue #6 (stop one dashboard workflow and resume from its checkpoint): each run the dashboard starts
      (workflows and single agent runs) gets its own abort signal next to the shutdown one;
      `POST /api/traces/<id>/stop` (control token, origin check, no run slot taken) aborts that run only —
      202 `stopping`, then 200 `stopping` / `not running`, so a repeat is harmless — and the trace response says
      `stoppable` / `stopping` for the page's **Stop run** button. The workflow engine starts no step once its
      signal is aborted (also between steps), the step in flight ends `aborted` (usage the provider reported
      stays booked), and the run ends `workflow.end` `stopped` (`WorkflowResult.stopped`); a stop after every
      step finished changes nothing. The checkpoint keeps what finished, so Retry unfinished steps reuses it;
      the trace shows "stopped" (header chip, step rows, "Run stopped" callout with the retry button) and
      stopped steps' stand-ins say "was stopped". Tests (two runs at once, stop one, repeat, retry; a single
      agent run; the engine between steps) fail on the old code; checked in Chromium.
- [x] 148. Issue #7 (open Final outputs from the Runs list): `GET /api/runs` adds `finalOutputs`
      `{ workflow, task, count }` to every run of a workflow trace that declares outputs, read from the trace's
      first event (`workflow.start`; a line still being written is read again later, other traces are
      remembered as having none). The Runs list gives such a run one row of its own (workflow name and task,
      totals over its steps, the first step that did not end ok as its status) with its steps nested under it
      in the order they ran, and a **Final outputs** link (`#/trace/<id>?section=outputs`) that scrolls the
      trace to the card and focuses its heading. Steps keep their run links; agent runs and older traces are
      unchanged; the text filter matching the workflow lists its steps too. API tests fail on the old code;
      the Chromium e2e checks grouping, mouse and keyboard (complete and partial runs) and that agent runs
      keep their links.
- [x] 149. Run a step of a finished workflow run again (self-directed, after issues #1/#6: content runs are
      iterated, and starting over re-bills every step). `src/orchestration/rerun.ts` reads a run back from its
      trace (each ok step's output from its event, or in full from its run's `run.end`; images as recorded) and
      hands it to the engine as the checkpoint to restore from, minus the chosen steps — the engine already
      re-runs every step downstream of one it did not restore; reused images are copied into the new trace.
      Restored steps now carry their output in their events, so a re-run of a re-run reuses them too. A note
      can be added to a step's prompt for one run (`notes`, recorded on `workflow.start` with `rerunOf`).
      Surfaces: `forge workflow run <wf> "<task>" --rerun <step> [--trace <id>] [--note step=text]`; on the trace
      page, **Run <step> again…** under each step's header (note field; a read-only dashboard shows the command —
      the trace response now says `runsEnabled`, which also stops Retry buttons from showing where they would
      fail); `POST /api/workflows/<name>/runs` with `rerun: { trace, steps }` and `notes`. Tests: CLI re-runs
      (1 model call instead of 3, images copied, chained re-runs, errors), helpers, the dashboard endpoint with a
      scripted provider (only the re-run agent is called, note reaches its prompt, validation, token), and a
      Chromium check (button → new trace tagged "re-run of … · review · 1 note").
- [x] 150. **Download all (.zip)** on the Final outputs card (self-directed: a launch packet is a post plus
      several images, and posting means downloading each one). Built in the browser: a stored-entry zip writer
      with CRC-32 and UTF-8 names (`zipBlob`), the texts as `.txt`, images as they are plus the PNG of each SVG
      (the same drawing as Download PNG), and `outputs.txt` saying what is what, what is partial or missing and
      why, and what an attach step could not take in; names keep CJK labels, collisions get ` (2)`. Checked in
      the Chromium e2e for the promotion run and the launch run (Python's zipfile reads both, every CRC checks,
      the text equals what Copy text copies, the PNG is a PNG). The e2e now picks the demo's own promotion run,
      so it can run again on a workspace where it already re-ran a step.
- [x] 151. `forge mcp serve`: `run_workflow` takes `rerun_steps` (the last finished run of that workflow and task,
      minus those steps and the ones after them) and `notes`, so a client like Claude Code can say "redo the cover
      with a darker background" without paying for the other steps again; the answer says what ran again and
      what was reused from which trace. Test: through `forgeMcpTools` with the echo provider (3 model calls,
      then 1; no recorded run; a malformed `rerun_steps`).
- [x] 152. `forge trace <id|latest> --outputs [--save <dir> [--force]]`: a past workflow run's final outputs from
      the terminal, resolved from its trace by the same rules as at the end of a run (`recordedOutputs`: fallbacks
      stand in as partial, a condition-false skip is left out, a step's full text from its run's `run.end`).
      `--outputs` prints them as `forge workflow run` did (texts on stdout, images and partial/missing notes on
      stderr; `--json` the resolved list; `latest` = the newest run that declares outputs); `--save` writes
      `01 <label>.txt`, the images and `outputs.txt` like the dashboard's zip (labels made file-safe; images read
      through the artifacts module, so a crafted trace's `../` path copies nothing; no overwrite without
      `--force`). Tests: print, JSON, save, refuse a non-empty folder, a partial run, a non-workflow trace, a
      crafted artifact path.
- [x] 153. The Overview's **Recent runs** shows a workflow run that declares outputs as one entry (workflow name and
      task, steps' totals, the first step that did not end ok, **Final outputs (N) →**) that opens its Final outputs,
      like the Runs list since 148; the overview API sends up to 40 root runs with `finalOutputs` so ten entries
      remain once steps are folded. Tests: the overview data; the e2e checks every workflow entry is one item with
      its outputs link and none of its steps is listed on its own.
- [x] 154. Eval cases that run a workflow (self-directed: the GitHub Action gates eval suites, and content
      pipelines are workflows). `workflow:` on a suite (its cases run it unless they name an `agent`) or a case;
      text checks see the workflow's final text, cost/tokens/tools/time cover every step, the status is the
      workflow's; new check `finalOutputs: all | [label or step…]` passes when those declared outputs came out
      final (not partial or missing) and says which did not and why. Workflows and their agents are resolved
      before anything is spent; a suite `model:` applies to every agent step; `turns` and `finalOutputs` on
      agent cases are refused when the suite is read. Tests: a passing and a failing pipeline (the promo
      template's cover step with the offline provider), a named output that is not there, agent cases next to
      workflow cases, the parse rules.
- [x] 155. Follow-ups to 154: a workflow case's result records how each declared output came out
      (`outputs: [{ node, label, type, status }]`), and the eval run page links such a case to **Final outputs →**
      (the trace opened on that card) instead of the bare trace; `forge new eval` mentions `workflow:` and
      `finalOutputs` in its comments. Checked in Chromium on an offline run (both cases link to their outputs,
      focus lands on the card).
- [x] 156. Final outputs entries offer **Run <step> again…** next to "from <step>" when that step was an agent run
      of this finished trace: it opens the step's re-run control (149) with the focus in the note field, so a
      redo starts where the result is read. Checked in the Chromium e2e (the control opens, the note is focused,
      the re-run then goes through).
- [x] 157. Fix the seventeenth review (an independent read of 148, 138 and 149: 13 findings, each reproduced with a
      script; fixed in three commits with regression tests that fail on the old code). High: a registry package
      could set `npm_config_registry`, `UV_DEFAULT_INDEX`, `NODE_OPTIONS`, proxies or CA bundles in its env and so
      fetch its "pinned" version from anywhere or load extra code — now refused (`LAUNCHER_ENV`, also flagged by
      `forge mcp list` in any config). Medium: remote secret variables could collide with another server's
      (`MCP_<SERVER>_<TAG>_<VAR>` now, TAG from the full registry name; adding warns when a variable is already
      set); the host check could be bypassed by URLs the parser reads without `//` (`https:/{x}`, `https:\\{x}`)
      — now the URL must be `https://<host written out>/…` and parse to that host whatever the secrets hold;
      `latest`/`1`/`1.x` passed as "exact" versions (now semver for npm, PEP 440 for PyPI); a note was lost when a
      noted re-run failed and was retried (notes are saved with the progress). Low: render/attach steps that are
      no declared output were never reused and the CLI's "reusing" list was wrong; restored outputs over 200k
      characters were cut; `--rerun` gave up on a newer unfinished run instead of taking the newest finished one;
      the Runs list (and the trace header) showed "ok" for a workflow whose render step failed (the run's own end
      status is now read from its trace); a re-run replaced another stopped run's saved progress (now refused);
      `__proto__`-style keys crashed `forge mcp add`; C1/bidi characters reached the config and `--json` output
      (refused in values; every `--json` escapes them); registry remotes could be `http://127.0.0.1` (https only).
- [x] 158. **Text cards** as a render template (self-directed: the images after the cover of an image-and-text
      post are its points, a few per image, and laying them out by hand is the slow part of posting).
      `render: { template: cards, from: <step> }` splits the step's text into points (bullet and numbered lines,
      including the emoji posts use as bullets, else paragraphs, else sentences; headings, fences, emphasis
      marks and hashtag lines dropped), packs them in order, at most five a card and spread evenly, splits a
      point too long for a card at its sentences, and draws each card as an SVG (`<step>-1.svg`, `-2.svg`…: page
      pill `kicker · 2 / 5`, title, the points at the largest size that fits, footer, the cover's five themes).
      A step can choose its cards as JSON (`{"cards": [{title, points}]}`): kept as written, an overfull card is
      cut with "…" and the step's output names it; at most 18 cards, and the output says how many points were
      left out. `fields.body` takes the text from a template instead. Bidi marks are now dropped from cover and
      card text. Tests: text → points, JSON cards, packing, layout bounds and escaping, the step in a workflow
      run (two SVGs as one image output), the file checks. The demo's launch workflow has a cards step, checked
      in the Chromium e2e (both cards load; Download all has them with their PNGs). Not checked: how the cards
      look with other fonts than Chromium's on Linux (widths are estimated, as for the cover).
- [x] 159. A brand colour for covers and cards (self-directed: a shop or a project posts in its own colour, and
      five fixed themes made every cover look like forge's). `accent: "#FF2442"` in a render step's `fields:` or
      in the step's JSON: the pill, the bar, the dots and both background circles take it, and the pill's text
      turns near-black when white would fall under 2.8:1 contrast (yellows, oranges, pastels; every built-in
      accent keeps its white). Only `#RRGGBB` / `#RGB` is taken: anything else from a model is ignored, a literal
      in the workflow file is checked when the file is read, and an unquoted `#…` (a YAML comment, so no value)
      gets a hint to quote it. Covers are now clipped to their canvas like cards: an `<img>` box of another
      shape showed the circles outside the cover. Tests: colour parsing (incl. attribute-injection attempts), the
      palette, a cover and cards with an accent, the file checks; looked at in Chromium on four theme/accent pairs.
- [x] 160. `forge render cover|cards`: the render templates as a command, to try a look before a run spends anything
      or to make the images from text one already has. Flags (`--title`, `--subtitle`, `--kicker`, `--footer`,
      `--theme`, `--accent`, `--size`), the text from `--text <file>` (cards) or a step's JSON answer from
      `--spec <file>` (its fields under the flags); SVGs into `--out` (default: the current folder), nothing
      replaced without `--force`; notes on stderr when a card was cut or points left out; `--json` lists the files.
      Tests: a cover from flags, cards from a text file and from JSON, no overwrite, every error message.
- [x] 161. Dashboard page **Covers & cards** (`#/render`, linked from the Workflows card): paste a post, choose cover
      or cards, title / subtitle / kicker / footer, theme, brand colour and size; the preview redraws as one types
      (the server draws with the same templates: `POST /api/render`, no run and nothing written, so it needs no
      `--allow-runs`, but the page's token and its own origin; fields ≤ 2,000 and text ≤ 100,000 characters).
      Each image downloads as PNG (drawn by the browser) or SVG, several cards as a .zip with both; an empty
      title or text is said on the page without a failing request; inputs are kept in the browser's local
      storage. Also: packing stops measuring once 18 cards are full (a 20,000-line text took 3 s, now 0.1 s).
      Tests: the endpoint (drawing, notes, every refusal, token/origin, read-only dashboard, nothing written)
      and a Chromium e2e (two cards from pasted text, the .zip's entries, a brand-colour cover, its PNG, the
      empty-title message with no failed request; no overflow on desktop and mobile).
- [x] 162. **Make cards** next to each text output on a workflow run's Final outputs card: opens Covers & cards with
      that text (the same text the card shows, a stand-in's included) as cards, and a link back to the run; a run
      or step that cannot be read is said on the page, which still draws. Checked in the Chromium e2e (the launch
      run's final post opens as two cards).
- [x] 163. Fix the eighteenth review (an independent read of 150–158: 10 findings, each reproduced with a script;
      fixed in three commits with regression tests). Medium: a model's JSON card of hundreds of points was laid out
      at every font size in one synchronous step (an 87 KB answer blocked the process for 59 s; the run's timeout
      and Stop could not fire) — now at most 12 points a JSON card, bisection for the size, one card at a time with
      a turn for the event loop and a stop check in between (0.3 s); `forge mcp serve` re-runs recorded the earlier
      run's models but ran the agents' current ones (now applied, as in the CLI and dashboard); eval checks of a
      workflow case did not see a partial stand-in's text although EVALS.md said they did; workflow suites recorded
      an agent and model that never ran (now `workflows` and `stepModels`, compared for baselines and gates). Low:
      `rerun_steps: []` re-ran (and paid for) everything; Overview workflow entries summed only the runs in the
      newest 40 and left out delegated runs (the server now sends the trace's totals); JSON cards past 18 vanished
      without a note; the indented explanation under a bullet was dropped; saved and zipped file names were cut at
      80 UTF-16 units, losing the extension (and a long CJK label failed with ENAMETOOLONG) — now cut in the stem
      by whole characters to 80 characters / 200 bytes; `--save --force` (and `forge render --force`) wrote through
      a symlink left in the folder (now the entry is replaced). Nothing found in the zip writer, SVG escaping,
      `notes` validation or `--save` paths.
- [x] 164. A brand logo on covers and cards: `fields.logo: assets/logo.svg` in a render step (a workspace PNG or SVG,
      ≤ 256 KB, read by the rules of `attach:` through a new `readWorkspaceImage` that `collect` now shares;
      named in the workflow file only — no templates, nothing from a step's output or JSON), `forge render --logo
      <file>`, and a file picker on the Covers & cards page (sent as a `data:` URI and checked the same way).
      Drawn as an embedded image (an SVG inside <image> runs no script and loads nothing): top right on a cover,
      level with the kicker, which keeps clear of it; bottom right on each card, level with the footer, the
      points stopping above it. Tests: logo parsing and limits, placement on cover and card, the workflow step
      (every image carries it; a missing, outside or too large file fails the step with the reason; the path
      checks), the CLI flag, the preview API; the Chromium e2e picks a logo file and finds it on both cards.
- [x] 165. Checks before a workflow run starts (`WorkflowNode.preflight`): every step that is to run (not restored) is
      checked first, and a failure ends the run there — that step an error with the reason ("… (checked before
      the run started: no step ran)"), the others "not started" — so a mistyped logo path no longer costs the
      agent steps that ran before the render step found it. Render steps with a logo use it. `forge workflow run`
      no longer offers `--resume` when no step finished. Tests: the logo case (0 model calls, the messages).
- [x] 166. Edit a step's text and redo only what depends on it (self-directed: fixing a typo in the final post
      should not cost the model calls, or the risk, of asking again). `forge workflow run <wf> [task] --edit
      review=@post.md` (inline text too; with or without `--rerun`), the dashboard's **Edit <step>'s text…** under
      a text output on a finished run, `edits` in `forge mcp serve`'s `run_workflow`: the edited agent step is
      restored with that text (`edited: true`, its event says "edited by hand"), the steps after it run again (a
      cover or cards drawn from the new text), everything else is reused; `workflow.start.rerunOf.edited` records
      it and the trace header shows "edited: review". Refused: non-agent steps, empty or over-long text, an edit
      together with a re-run of the same step or of a step before it. Tests: planEdits rules, the CLI (0 model
      calls; a later edit of an edited run), the dashboard endpoint, the MCP tool; the Chromium e2e edits the
      launch run's final post and finds the new run's post and cards.
- [x] 167. A render step's logo that cannot be used is a workspace problem before anyone runs the workflow:
      `forge doctor` fails the workflows check with it, and the dashboard lists it with the other config problems
      (`workflowFileProblems`, the same check the run makes before it starts). Tests: the check, the dashboard list.
- [x] 168. Start a workflow run from your own text: `forge workflow run <wf> "<task>" --given draft=@my-draft.md`,
      **Start from your own text** in the dashboard's run form, `given` in `forge mcp serve`'s `run_workflow`. The
      given agent step does not run (its output is the text, `edited`, "given by hand", kept whole in the trace so
      later re-runs reuse it; its pre-run checks are skipped); the steps after it work from it. Recorded on
      `workflow.start.given`. Only for new runs (a re-run takes `--edit`); agent steps only; notes for a given step
      are refused (the note refusal now reads "does not run in this run (reused, edited or given)"). Tests: the
      CLI (2 model calls instead of 3; a later `--rerun` reuses the given draft; the refusals), the dashboard
      endpoint, the MCP tool; the Chromium e2e gives the promote workflow's draft in the run form.
- [x] 169. Dashboard: a run started from this tab that finishes while another page is open shows a notice (bottom
      right: "<workflow> finished · <task> · Open →", or "ended with an error" / "stopped"), linking to its Final
      outputs (a workflow) or its trace; it goes after 20 s or on ×. Edits and given text: "Edit…" is offered on
      text given by hand too, and an edit whose earlier steps did not finish in that run is refused (that step
      would run again and the edit would be lost). Checked in the Chromium e2e with a slow scripted provider.
- [x] 170. Fix the twentieth review (an independent read of 165–169: 7 findings, each reproduced with a script).
      High: text given by hand was replaced by the model's on Retry / `--resume` (it was not saved with the
      progress, and a step whose input failed was skipped before its text applied) and dropped by a `when` —
      now saved in the checkpoint and given again on a resume, applied whatever the step's inputs or condition
      do. Medium: a pre-run check that failed after a re-run restored steps advised `--resume` with nothing
      saved, and the dashboard's Retry then failed — that progress is now saved; "Edit…" on a failed run was
      always refused (another run's progress) — the checkpoint now names its run's trace, and an edit or re-run
      from that very run replaces its progress. Low: text written by hand lost its marker (and its Edit control)
      in later re-runs, and a resumed given step was labelled "edited" (`NodeResult.byHand: "edited" | "given"`,
      kept in recorded runs); `forge mcp serve`'s "ran again" left out steps that had not finished before; the
      docs said edited steps could not follow one another (they can); a stopped agent run's notice said "error".
      Nothing found for `__proto__`-style ids, size limits, `workflowFileProblems` paths or the notice's targeting.
- [x] 171. Fix the nineteenth review (an independent read of 159–164 and the eighteenth review's fixes: 9
      findings, each reproduced with a script). High: laying out text redid its segmentation on every fitting
      pass, so unseen long text blocked the process — a 2.7k-character CJK post 2.9 s, a model's JSON of 18 cards
      × 12 points × 600 characters 34 s — and `POST /api/render` drew every card in one go on the server's
      thread. Each paragraph's tokens are now kept (bounded by characters): 54 ms and 1.8 s; the preview draws
      one card at a time with a turn for other requests in between, stops when the page no longer waits, and
      takes at most 60k characters. Medium: the cost/token gates refused a run of workflow cases ("no earlier run
      has the same settings": the check planned an agent the runner never records); on a wide canvas (1200×630)
      a long title and subtitle ran over the footer and off the cover — the block now gets smaller, then fewer
      lines, until it fits; Make cards saved the run's text over the page's own draft. Low: the preview read
      pasted JSON as text (it now reads a step's JSON answer as a workflow does); `forge render --force` left an
      earlier drawing's extra cards beside the new ones and the check without it missed a broken link (both
      now handled); a bold "**标题：**" joined its explanation with a Latin colon; JSON cards past the 18th were
      counted as one point each; leaving the page still made the drawing it was waiting for.
- [x] 172. Covers & cards page: a look tuned there carries over without retyping it. "Use this look in a
      workflow or a terminal" shows, in step with the form, a render step for a workflow file (size, kicker,
      footer, theme, brand colour, logo — JSON-quoted, so any text is valid YAML; a cover's title and subtitle
      are left to the step it draws from; cards opened with Make cards draw from that run's step) and the same
      look as a `forge render` command (POSIX shell quoting), each with a Copy button. E2E: the step parses with
      the workflow parser and keeps every field (a kicker with quotes and an apostrophe included), and the
      command, run by bash in a temp folder, draws the same two cards.
- [x] 173. Compare two runs of a workflow (dashboard `#/compare?a=…&b=…`): after re-running a step on another
      model or with a note, see what changed without opening two traces. Each run's status, cost (simulated
      marked), time and re-run/given tags; the steps whose model or effort differ (only when both runs recorded
      their settings — older runs did not); every declared output side by side — text with B's additions marked
      and A's removals struck through (line diff, then words / CJK characters inside each changed stretch,
      bounded at 1.5M table cells, past which a stretch is marked whole), images next to each other, an output
      a re-run took over from the other run labelled reused. Entry: **Compare with…** on the Final outputs card
      (the run it re-ran first, then the newest 20 of that workflow), Swap A and B. E2E on the re-run the
      script makes: the note's text marked as added, the reused cover labelled, no horizontal scroll at 390 px.
- [x] 174. Eval checks `maxChars` / `minChars`: a post workflow can be held to a platform's length limit. Counted
      as a reader counts characters (graphemes: an emoji, even a ZWJ family, or a CJK character is one; the
      answer trimmed); `output: <label or step>` checks one declared text output of a workflow case (an image
      output, a missing one or a run without outputs fails with the reason). Docs: the checks table and the
      workflow example (`maxChars: 1000` on the Final post). The promo template gains an eval suite,
      `promote-check` (`forge init --template promo`): the post and the cover final, the post between 120 and
      1000 characters, no placeholders, and a judge for "a finished post" — tested to fail on the echo
      provider's stand-in cover without paying for the judge.
- [x] 175. Fix the twenty-first review (an independent read of the nineteenth and twentieth reviews' fixes: 7
      findings, none high, plus cosmetic ones; each reproduced with a script). Medium: a gated eval of workflow
      cases on another `--model` passed the pre-run check (it planned no workflows or step models), ran every case,
      then failed — the settings a run records now come from one helper shared by the runner and the check, which
      runs before any case; following the edit refusal's advice (`--rerun` the failed step before a given one)
      ran the given step on the model — re-runs (CLI, dashboard, MCP) now give again the text given for steps
      that run again only because of what came before. Low–medium: a resume gave saved text to steps the
      workflow no longer has as agent steps (now dropped, with a warning); the preview read JSON quoted inside a
      post as a step's answer (now only a whole pasted answer; the page's command then offers `--spec`). Low: a
      run of workflow cases alone vouched for a later run's agent cases (the agent is compared when the later run
      ran one); a folder at a card's name failed `forge render` part-way (refused before writing); a run whose
      checks failed before anything ran blocked re-runs of an earlier one (only progress with a finished step or
      given text blocks now, and the CLI says when such progress is worth `--resume`). Cosmetic: the "12 points
      on a card" note only for JSON cards; a bold title's colon follows its script and is left out after "！";
      `/api/render` takes 1 MB (the longest text beside the largest logo); Make cards keeps the saved template.
- [x] 176. `forge trace <id> --compare <id|rerun>`: the compare page in a terminal. A the earlier run, B the
      later, whichever is named first; each run's status, cost (simulated marked), re-run of; the steps whose
      model or effort differ when both runs recorded them; each declared output — text as a line difference
      (common head and tail first, LCS bounded at 4M cells) printed as hunks with two lines of context, images
      by file, "the same images (B reused A's)" for a step the re-run took over; `--json` with the whole diff.
      `rerun` compares a re-run with the run it re-ran (`forge trace latest --compare rerun`). Tests: both
      texts rebuilt from the diff over 200 random line lists, hunks, the re-run case end to end, the errors.
      The comparison itself lives in `src/orchestration/compare.ts` (`compareRuns`, exported), shared with a
      new `forge mcp serve` tool, `compare_runs` (`a`, and `b` defaulting to the run `a` re-ran), which returns
      each output's changed lines with their context instead of both texts; after a `--rerun` / `--edit` the
      CLI names the command (`compare with the run it re-ran: forge trace <id> --compare rerun`), and a
      re-run's trace header links to the compare page.
- [x] 177. Try one step on another model from the dashboard: "Run <step> again…" takes a model (the workspace's
      model list as suggestions; placeholder: the one it ran with) and an effort for that step, for this run
      only — the server checks them as for any run (`settings`), and the new trace tags the step "set for this
      run". With the compare page this is issue #3's loop: re-run the review on another model, then compare.
      E2E: a re-run with effort low is tagged so. `forge mcp serve`'s `run_workflow` takes the same `settings`
      (checked as for any run), so an MCP client can re-run a step on another model and call `compare_runs`.
- [x] 178. Eval runs of workflow cases: the case-by-case comparison with the previous run links each workflow case
      to its two runs side by side (**compare outputs**: the compare page on the first attempt of each). Case
      summaries carry that attempt's trace and whether it ran a workflow with outputs. Unit-tested at the data
      level; the link was checked once in Chromium on a throwaway workspace (two eval runs of a workflow case:
      the link opens the compare page) — the dashboard e2e's demo workspace has no workflow eval suite.
- [x] 179. Fix the twenty-second review (an independent read of 172–175: 11 findings, 4 medium, each reproduced
      with a script). Medium: Swap A and B and Back/Forward between compare pages changed the URL but not the page
      (compare and Covers & cards pages are now keyed by their query); re-running a later step of a run whose
      earlier step failed ran a step given by hand on the model (every recorded given step is now given again
      unless named; a given step edited later stays given); a long text with a small change showed as rewritten
      (the common head and tail are left out before the size cap; one word in a 1,300-line report marks 2
      characters); `maxChars`/`minChars` with `output:` passed on a stand-in's text (a named output must be
      final). Low: "Compare with…" missed render-only re-runs and older runs (now listed from the workflow's
      traces, `GET /api/workflows/<name>/runs`, the run it re-ran always first); the preview read a "Make cards"
      answer with a lead-in differently from the step it suggests (`asStep`), and suggested the stand-in's step;
      the page's command broke on values starting with "-" (`--flag=value`); notes-only progress was advertised
      for `--resume` but not kept from a re-run; a bold title's colon now follows the explanation's first letter;
      the compare page split an output whose stand-in was of another kind into two rows; docs said "cut-off".
- [x] 180. `forge workflow run <name> --tasks <file>`: a week of posts in one command. Each line (blank and `#`
      lines skipped, at most 100) is a plain run of its own — its own trace and progress, through the same code as a
      single run, the command's other flags (`--provider`, `--note`, `--node-model` …) applied to each; a line per
      run as it ends, then a table (task, status, cost — simulated marked — and trace), `--json` for scripts, exit 1
      when any run did not end ok; one run's failure does not stop the others. `--resume` / `--rerun` / `--edit` /
      `--given` / a task on the command line are refused with it. Tests: two runs with a note each, the errors.
      `--save <dir>` collects the outputs: one folder per task (`01 <task>/`, laid out as Download all does), or
      the folder itself for a single run; a folder with files is refused before anything runs (`--force` writes
      into it), and so is a workflow that declares no outputs.
- [x] 181. Fix the twenty-third review (an independent read of 176–177: 10 findings, 5 medium, each reproduced
      with a script). Medium: the re-run form lost its model and effort on every live refresh, so "Run again"
      quietly used the recorded model (kept per run like the note); a model or effort for a step that does not
      run (reused, edited or given) was recorded as set for this run (refused, as a note for it is — MCP, CLI and
      dashboard); "B reused A's" was claimed when B's output came from another step (a stand-in), and both runs'
      output must now come from the same step; two unlabelled outputs of one step (its text and its images)
      shared a row and the image vanished (rows told apart by kind); an output with several stand-ins compared
      only the first (a row per stand-in). Low: a small change at both ends of a long text showed as a rewrite
      — Myers' O(ND) pass (up to 2,000 edits) now runs when the table would be too large, in compare.ts and on
      the page, and the CLI and `compare_runs` print at most 400 lines per output; images copied along a chain
      of re-runs showed as changed (the same files byte for byte now count as the same images: CLI, MCP, page);
      the settings line reached the terminal unescaped; MCP settings stayed on later re-runs with no way back
      (documented; `run_workflow` takes `trace`, the run to start from); the re-run form had no model
      suggestions on a trace page opened directly. Nits: `--compare latest` (the newest other run of that
      workflow), "No events" for a missing trace first, "1 line", an empty text has no lines.
- [x] 182. `--png`: PNG files from the command line, ready to post. `forge workflow run … --save <dir> --png`
      (a task list too), `forge trace <id> --save <dir> --png` and `forge render … --png` draw each SVG as a PNG
      at its size, as the dashboard's Download PNG does, with a Chrome, Chromium or Edge already on the computer
      (`FORGE_CHROME_BIN` / `FORGE_CHROME_ARGS`, else PATH and the usual macOS/Windows places), found before
      anything runs. Each image is a headless run with a throwaway profile, the SVG shown through an `<img>`
      (no script in it runs, nothing outside loads), no keys in the browser's environment, `--no-sandbox` only
      as root; stopped with its helpers after 60 s. An image that cannot be drawn is a warning and a line in
      outputs.txt; `forge render` draws all before writing any. Tests use a stand-in browser
      (`__fixtures__/fake-chrome.mjs`): sizes, flags, no keys, failures, a hang, none found. Checked by hand
      with Chrome for Testing 158 on Linux (a two-task list with a CJK cover and cards, a dark cover with a
      logo); macOS and Windows places are not tested. `forge doctor` says which browser `--png` draws with
      (where a workflow makes images), and `forge init --template promo` names the week-of-posts command.
      The README shows the compare page (a post's review step re-run on another model with a note).
- [x] 183. Fix the twenty-fourth review (two independent reads: 178 and 180, and the fixes 179 and 181 — 15
      findings, 4 medium, each reproduced with a script). Medium: an output with several stand-ins (the team
      template's Report) split into rows marked "not declared" when one run had it final (one row now, paired
      with the first stand-in; a row per stand-in only when both runs stood in with the same steps), and
      unlabelled outputs were always split by kind (counted per run now) — both regressions of 181, on the page
      too; `--save` treated any error as "a new folder" and did not check it could be written, so runs were paid
      for and then not saved, and a task list reported them as $0 errors without a trace (only a missing folder
      is new, the nearest folder above must be writable, a run's result is kept when saving fails); a task list
      that stopped part-way could only be run again whole (the summary names the `--resume` command for each run
      that kept its progress). Low: `--force` left an earlier save's files next to new ones (what its
      outputs.txt lists goes first); a UTF-16 tasks file ran garbled tasks (refused); a link where a task's
      folder goes was followed (refused); real spend in a list was labelled simulated (per-task sums); outputs,
      `--node-model` and `--note` steps are checked once before a list runs; folder names keep whole emoji,
      drop C1 and bidi controls and are numbered as wide as the list; error lines are escaped; settings for a
      step that runs because it failed before were refused, and a resume recorded settings for steps it did
      not run (`stepsRunning`: notes and settings are checked against the steps that really run, resume too);
      "Make cards" on a second stand-in opened the first one's text; the eval comparison's "compare outputs"
      shows a passing attempt next to a failing one when a case changed; docs on the 2,000-edit cap.
- [x] 184. Fix the twenty-fifth review (an independent read of 182 and 183: 6 findings, 1 high, each reproduced
      with a script). High: `--force` removed any `NN …` file whose name appeared anywhere in outputs.txt — your
      own files too (a CSV the text named, a file whose name was a prefix of an output's); now forge records the
      exact names each save wrote (`.forge/saves/`) and removes only those, never a path. Medium: a task list's
      finish command failed for a task starting with "-" and dropped `--provider` (the task now comes after
      `--`, with the list's provider and run flags); PNGs of images 100–200 px tall were mostly transparent
      (drawn in a window at least 300 px tall, then cut: checked with Chrome 158 from 40 to 301 px). Low: a
      snap Chromium cannot read forge's temporary files (named in the error, warned by `forge doctor`; not
      tested on a real snap); two outputs sharing a label hid one on the compare page (told apart by step);
      `forge render --force` left `cards-N.png` past a shorter drawing. Known, not fixed: a browser killed at
      the timeout can leave `org.chromium.*` in the temp folder, and a very long TMPDIR makes Chrome fail with
      a cryptic "zygote" message.
- [x] 185. Fix the twenty-sixth review (a focused read of 184: 8 findings, 2 medium, each reproduced with a
      script). Medium: `--force` removed by name only, so a file put back under that name, or a folder made
      anew, lost its files (each saved file is now recorded with its inode, size and mtime, and the folder with
      its device and inode; only files that still match go, a changed one stays with a warning); a task with a
      tab printed a finish command that ran another task (a tab is a space now; other control and
      text-direction characters are refused, with the line). Low: long names forge wrote itself were not
      removed (names are checked as plain names, not re-cut); a save stopped half-way was never recorded (the
      record is kept up to date file by file — not tested by interrupting one); a step's text and images under
      one label shared a row (told apart by kind); `forge render --force` removed a card PNG with no SVG beside
      it (only next to one that was there); the finish command dropped `--root`; two saves at once could fail
      on a file the other removed (ENOENT ignored).
- [x] 186. Fix the twenty-seventh review (a focused read of 185: 9 findings, 1 medium, each reproduced with a
      script). Medium: a file kept as "changed since" was then written over by the same save when it wrote that
      name again (a hand fix to `01 Post.txt`, a folder's own outputs.txt) — a save now only ever creates files:
      a name taken by anything forge did not save there as it is stays, and the new file goes next to it as
      `name (2)` with a warning (a link left there is not written through either). Low: forge records each
      saved file's sha256 instead of inode, size and mtime (a same-size edit within a coarse timestamp matched;
      a remount changed the folder's device and silently skipped the clean-up); records from before are said,
      not dropped silently; a torn record is said instead of failing the save; `forge render --force --png`
      kept a card PNG of your own; a right-to-left mark in a task is allowed again and quoted as `$'…'` in the
      finish command; the finish command's `--save` is a full path; two saves at once pick another free name.
- [x] 187. Fix the twenty-eighth review (a short read of 186: 3 findings, 1 medium, each reproduced). Medium: the
      finish command's `$'\u…'` only came back as the task in a UTF-8 locale — under C or POSIX bash kept the
      escape, so the command started a new paid run on other text; invisible characters are now written as their
      UTF-8 bytes (`\xHH`), read back the same in any locale (tested with bash under C and C.UTF-8), and folder
      names drop U+061C too. Low: two saves into one folder at once could remove each other's new files (one
      at a time now: a lock next to the record, holding the pid; one left by a forge that is gone is taken
      over); `forge render --png` without `--force` refused over a card PNG of your own that `--force` keeps.

## Later / ideas

- Dashboard: run a task list (the run form's counterpart of `forge workflow run --tasks`), one run after
  another on the server, with a way to cancel the rest — the run handler would first need to become a
  function a queue can call

- SQLite storage backend for large ledgers — measured on a 100,000-call (29 MB) ledger: the
  dashboard overview takes ~0.4 s per refresh (aggregation; parsing is cached since 99) and
  `forge ledger` ~1.5 s, so this matters from roughly a million calls
- Ledger edits: a long-running follower counts a ledger edited in place again (documented in
  TROUBLESHOOTING); per-line identity (e.g. a line hash set) would make edits safe
- Ledger readers disagree in one case only a non-forge writer can cause: appending straight onto
  a complete last line that has no newline (`{A}{B}`) — a live follower counted A already, a
  fresh `forge ledger` drops both. forge's own writer always adds the newline first
- Embedding-based memory recall (lexical BM25 misses paraphrases with no shared words)
- Sixteenth-review leftovers (139): case-only clashes of skill, agent and workflow names on macOS
  and Windows (plugin names are checked); a bare git repository inside a plugin copy is copied as
  plain files (git's `safe.bareRepository=explicit` is the defence); converted subagents with
  `memory: true` read the workspace's shared memory; checks and writes are not atomic against a
  concurrent local attacker
- run_command leftovers from the fourteenth review (see 118): stop reading a background process's
  output once the call returned (pause or close without killing it on its next write), tell a
  clean exit at the deadline from a kill outside Linux, and a start-time check on macOS/BSD
  (`ps -o lstart`)

## Blocked

- Live verification of the OpenAI-compatible provider: no OpenAI key in the build
  environment, and installing a local model server (llama.cpp / Ollama) was not
  permitted there. Offline tests use a local stand-in server. To verify:
  `FORGE_OPENAI_BASE_URL=http://localhost:11434/v1 forge run "list the files" --provider openai --model qwen3:8b`
  with Ollama running, then the same with `OPENAI_API_KEY` against api.openai.com.

- Live verification of the Codex CLI and Gemini CLI backends: the build environment
  has no OpenAI or Google login. Flags are checked against `--help` (codex-cli
  0.173.0, gemini-cli 0.72.0) and the not-logged-in failure path was run for real;
  a successful run — event parsing, usage numbers, what each access mode actually
  permits — still needs someone with a login: `forge run "say hi" --provider codex`
  and `--provider gemini`, then compare with docs/BACKENDS.md.

- Live Anthropic API verification: no `ANTHROPIC_API_KEY` in the nightly build
  environment. `examples/live-smoke.ts` is ready (prints SKIPPED without a key);
  run it with a key to verify request mapping, tool loop, cache fields and
  count_tokens against the real API. Also unverified live: the default-on
  server-side refusal fallback (beta `server-side-fallback-2026-07-01`,
  `fallbacks: "default"`; disable with `refusalFallback: false`) and the
  thinking-block stripping that keeps compacted histories valid.
