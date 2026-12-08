# Cross-vendor dispatch: Claude Code, Codex CLI, Gemini CLI

agent-forge can hand an agent's work to a vendor's own agent CLI instead of
calling a model API. One workflow can then mix vendors — Codex implements,
Gemini reviews, Claude Code verifies — while skills, memory recall, budgets, the
cost ledger, traces and the dashboard keep working the same way.

| Backend id | CLI | Started as | Login |
|------------|-----|------------|-------|
| `claude-code` | [Claude Code](https://code.claude.com) | `claude -p --output-format stream-json --include-partial-messages` | `claude` once, or `ANTHROPIC_API_KEY` |
| `codex` | [Codex CLI](https://github.com/openai/codex) | `codex exec --json` | `codex login`, or `CODEX_API_KEY` |
| `gemini` | [Gemini CLI](https://github.com/google-gemini/gemini-cli) | `gemini -p … -o stream-json` | `gemini` once, or `GEMINI_API_KEY` |

The CLIs use their own logins (including subscription plans), so no API key is
needed for them. `forge doctor` shows which ones are installed; it cannot tell
whether they are logged in without spending a model call.

## Using it

**Per agent** — put the backend in the agent's `model`. This works whatever the
default provider is:

```markdown
---
name: implementer
model: codex                  # the CLI's own default model
# model: codex:gpt-5.2-codex  # or a specific one, after the colon
access: workspace-write       # optional; can only lower what the user granted
---
You implement exactly the change you are asked for…
```

`claude-code`, `claude-code:sonnet`, `codex`, `codex:<model>`, `gemini`,
`gemini:<model>` are routed to that CLI. Any other model id goes to the default
provider.

**As the default provider** — every agent without a backend-qualified model
runs in that CLI:

```bash
forge run "Summarize the architecture of this repository" --provider claude-code
forge chat --provider gemini
forge run "Fix the failing test" --provider codex --access workspace-write
forge run "…" --model codex:gpt-5.2-codex     # one-off, any default provider
export FORGE_PROVIDER=claude-code              # the default for every command (--provider still wins)
```

**A ready-made team:**

```bash
forge init --template cross-vendor
forge workflow run second-opinion "Rename the --quiet flag to --silent" --access workspace-write
```

`second-opinion` runs `implementer` (Codex, may edit) → `reviewer` (Gemini,
read-only) ∥ `verifier` (Claude Code, read-only) → `integrator` (default
provider; add `--provider claude-code` if you have no API key).

**Library:**

```ts
const forge = await Forge.open({ provider: "claude-code", cliAccess: "workspace-write" });
await forge.run("assistant", "Add a --json flag to the export command");
```

Lower level: `CliAgentProvider` (one backend as a `ModelProvider`),
`RouterProvider` (route by model id), `detectBackends()`.

## Access modes

`--access` (CLI) / `cliAccess` (library) is the most any CLI agent may do. The
default is `read-only`. An agent definition's `access:` can lower it for that
agent and can never raise it — definitions are repository content, and cloning
a repository must not grant its agents write access.

| Mode | Claude Code | Codex CLI | Gemini CLI |
|------|-------------|-----------|------------|
| `read-only` (default) | `--permission-mode dontAsk --disallowedTools Edit,Write,NotebookEdit` + `--setting-sources user --strict-mcp-config` | `-a never -s read-only` | `--approval-mode default` |
| `workspace-write` | `--permission-mode acceptEdits` + `--setting-sources user --strict-mcp-config` | `-a never -s workspace-write` | `--approval-mode auto_edit` |
| `full` | `--dangerously-skip-permissions` | `-a never -s danger-full-access` | `--approval-mode yolo` |

Things to know:

- These are the **vendors'** permission systems, not forge's. forge's own
  guards (workspace-confined file tools, `--allow-write` approvals) do not apply
  inside a CLI agent. Nobody is there to answer a prompt, so whatever a mode
  does not allow is refused rather than asked.
- Your own CLI configuration still applies. For example, allow rules in your
  Claude Code settings let a `read-only` agent run those shell commands; only
  the edit tools are removed outright.
- The **repository's** Claude Code configuration does not apply below `full`:
  forge passes `--setting-sources user` (no `.claude/settings.json` /
  `settings.local.json` from the workspace — their allow rules and hooks) and
  `--strict-mcp-config` (no workspace `.mcp.json`; forge's tools arrive through
  the tool bridge). Verified live: a cloned repo's `SessionStart` hook ran a
  command under the plain read-only flags and does not under forge's. Gemini CLI
  protects workspace settings with its own folder trust (forge does not pass
  `--skip-trust`); Codex reads only the user's config.
- Observed with Claude Code 2.1.335: in `read-only` a file read worked and a
  shell redirect to create a file was refused; in `workspace-write` the file was
  created and a `curl | head` pipeline was held for approval, i.e. not run.
- `full` removes every vendor safeguard. Use it only in a throwaway
  environment (container, CI runner).
- `nativeTools: false` in an agent definition goes further for Claude Code:
  `--tools ""`, none of its own tools (no Bash, no Read). The agent then acts
  only through forge's bridged tools: the file tools its definition lists in
  `tools:` — for reading, `read_file`, `list_files`, `search_text` and
  `repo_map` (read-only, size-capped, confined to the workspace) — plus the
  tools its other fields bring: skills (`skills:`, on by default:
  `load_skill`, `read_skill_resource`, `search_skills`), memory (`memory:`),
  MCP servers (`mcp:`) and delegation (`delegates:`). `write_file` and
  `run_command` are never bridged. Without a `tools:` list it cannot read
  workspace files. Codex and Gemini CLI have no such switch and keep their tools.
- What `nativeTools: false` does **not** keep: forge's tools run inside forge,
  so Claude Code's permission rules (your deny rules for `Read`, managed
  policies) do not apply to them. forge's own readers — the file tools,
  `repo_map` and skill resources — refuse paths outside the workspace and a
  deny list of well-known secrets files in every run, API runs included:
  `.env` files (not `.env.example`), private keys (`*.pem`, `*.key`, `*.ppk`,
  `id_rsa`, `id_ed25519_sk`, …), credential files (`.npmrc`, `.yarnrc.yml`,
  `.netrc`, `.git-credentials`, `credentials.json`, `.dev.vars`, …), Terraform
  state and variables, and anything under `.git/`, `.ssh/`, `.aws/` and
  similar (`isSecretPath`). A skill folder that links to the workspace (or
  above it) is not loaded. This is a list of common names, not a guarantee: a
  deny rule of your own for any other path is not enforced for these tools, so
  keep such files out of the workspace, or keep Claude Code's tools for that
  agent.
- Gemini CLI may refuse to run in a folder it does not trust. forge does not
  pass `--skip-trust` for you; trust the folder in Gemini CLI, or opt in with
  `FORGE_GEMINI_ARGS=--skip-trust`.

## How a CLI agent fits into forge

One "model call" is one whole headless run: the CLI plans, uses **its own**
tools and returns a final answer; forge sees a single response. That is why
pipelines, parallel fan-out, `delegate`, handoffs and YAML workflows need no
changes. The consequences:

- **forge tools through the tool bridge** (Claude Code, Codex): for each run
  forge starts a local MCP server — Streamable HTTP on 127.0.0.1, a random
  bearer token, Host checked, browser requests refused — that serves the
  agent's forge tools: `load_skill`/`read_skill_resource`/`search_skills`,
  `remember`/`recall`/`forget`, `delegate` (so a CLI agent can hand work to
  other forge agents, API- or CLI-backed), `repo_map`, tools of trusted
  workspace MCP servers and your own custom tools. Each call runs through
  forge's normal tool path: hooks, approvals and `tool.call`/`tool.result`
  events in the run's trace, so memory, delegation and budgets behave as for an
  API agent. The server is registered for that run only and stopped after it:
  - Claude Code: `--mcp-config <file> --allowedTools mcp__forge` — tools appear
    as `mcp__forge__<name>`; the file holding the token is mode 0600 in a
    private temp folder, removed after the run.
  - Codex CLI: `-c mcp_servers.forge.url=…` and
    `-c mcp_servers.forge.bearer_token_env_var="FORGE_MCP_BRIDGE_TOKEN"` (the
    token is passed in the environment, not on the command line).
  - Gemini CLI: not registered yet (it reads MCP servers only from settings
    files); the prompt says forge's tools are unavailable there.

  forge's own file tools (`read_file`, `list_files`, `search_text`) and the
  side-effecting `write_file`/`run_command` are not bridged: the CLI has its
  own, and edits stay under the CLI's access mode. (With `nativeTools: false`
  the three read-only ones are bridged after all, see above.) `handoff`/stop results of a
  bridged call cannot take effect mid-run and are ignored. Turn the bridge off
  with `cliToolBridge: false` (library).
- **Skills also work by file**: the skill index stays in the instructions and
  forge adds the path of each listed `SKILL.md`, which the agent can read with
  its own file tool — progressive disclosure on every vendor, bridge or not.
- **Memory**: recalled memories are injected into the instructions as usual,
  and with the bridge the agent can `remember`/`recall` itself. `memory: auto`
  extraction would cost a full CLI run per extraction — prefer an API model.
- **Context management** inside the run is the CLI's own business; forge's
  compaction applies to the conversation forge holds. In `forge chat`, a
  Claude Code agent **resumes its own session** each turn (`--resume <id>`, only
  the new message is sent; verified live) as long as forge's history is exactly
  the conversation that session holds; after a compaction, an edit or a failed
  turn forge replays the transcript into a fresh session instead. Chat sessions
  are therefore kept on disk by Claude Code (one-shot runs still use
  `--no-session-persistence`). `forge chat --replay` turns resume off. Codex and
  Gemini agents replay the transcript every turn (resume not wired up yet).

  **Measured** (`npx tsx scripts/cli-chat-resume.mts`, Claude Code 2.1.335,
  `claude-code:haiku`, 2026-12-03; three turns: read a file and summarize it,
  name a component from it, quote one sentence from it word for word):

  | Mode | Cache read per turn | Cost (3 turns) | Turn 3 exact quote |
  | --- | --- | --- | --- |
  | Resume (default) | 63k → 103k → 142k | $0.0117 | yes |
  | Replay (`--replay`) | 66k → 65k → 65k | $0.0092 | yes (re-read the file) |

  Resume is not a token saver here: the resumed session carries everything
  earlier turns put in context (tool output included) and grows each turn,
  while a fresh session costs a flat ~65k (mostly Claude Code's own system
  prompt, read from cache) and re-reads what it needs. What resume buys is
  continuity — the agent keeps its own tool results, plan and edits between
  turns, which matters most for multi-step coding work. Use `--replay` for
  short question-and-answer chats where cost matters more.
- **Effort** goes to Claude Code as `--effort <level>` (it takes `low`,
  `medium`, `high`, `xhigh` and `max`) and to Codex as `-c
  model_reasoning_effort="<level>"`, both as they are. Codex documents the
  levels as depending on the model ("such as low, medium, high, xhigh, max …
  Available levels depend on the model and client"), so a level the model does
  not offer fails the step with Codex's error instead of quietly running lower
  (until 2026-12-08 forge sent `xhigh` and `max` to Codex as `high`). Gemini CLI
  has no effort flag: nothing is sent. Each response in the trace records the
  value sent (`effortSent`, `null` for Gemini) and the model the CLI reports
  (`reportedModel`); a workflow run can set model and effort per step
  ([WORKFLOWS.md](WORKFLOWS.md#model-settings-for-one-run)).
- **Activity**: the tool calls a CLI makes show up as log events
  (`coder [codex] command_execution: npm test`) in `forge run` output, the
  run's trace (`forge trace`) and the dashboard's live stream.
- **Timeouts**: a CLI run is stopped after 30 minutes (`cliTimeoutMs`), or by
  `forge run --timeout`. Budgets are checked between model calls, so a budget
  cannot interrupt a CLI run that is already going.

## When a CLI run fails

A failed CLI run ends the forge run with an error whose code says what kind of
failure it was. `backend_transient`: the CLI reported a temporary failure on the
model API's side — Claude Code's "The response stream was malformed and no
response was produced", overload (529), a 5xx, a dropped connection, a rate
limit — which running the step again usually fixes; the message says so, and a
workflow marks the step (see [WORKFLOWS.md](WORKFLOWS.md): resume runs only the
steps that did not finish, from the CLI or the dashboard). Usage or quota limits
and login problems stay `backend_failed` (with the login hint where it applies).
Also: `backend_timeout` (forge stopped a run that outlived its timeout),
`backend_missing` (the CLI is not installed). Whatever a failed run reported
spending is still booked. forge does not retry a CLI run on its own: a retry
re-sends the whole prompt and is billed again, so it is the user's call.

## Cost and tokens

| Backend | Tokens | Cost |
|---------|--------|------|
| Claude Code | reported by the CLI (input, output, cache read/write) | the CLI's own `total_cost_usd` — a list-price figure; on a subscription plan it is not what you are billed |
| Codex CLI | reported (input, cached input, output) | not reported → priced from forge's table when the model is known, else $0 with a one-time warning |
| Gemini CLI | reported (input, cached, output) | not reported → priced from forge's table when the model is known, else $0 with a one-time warning |

forge's price table (`forge models`) includes OpenAI's and Google's list prices,
read on their official pricing pages on 2026-12-03 (OpenAI Standard tier, Google
paid tier, text input; long-context tiers and Google's announced 2027-01-01
Flash price change included). A model id matches a registered one with a
platform prefix (`codex:`, `us.anthropic.`) or a variant suffix (date, `@version`,
`-v1:0`, `-fast`, `-latest`, `-preview`), never a sibling tier: `gpt-5-pro`,
`gpt-5-nano` and `gpt-5.2-codex` (no longer on OpenAI's page) are not billed as
`gpt-5` / `gpt-5.2`. Unlisted models (those, `gemini-3-pro`, `codex:default` —
Codex does not say which model it used, so an agent with plain `model: codex`
has no price) stay at $0 with a one-time warning: USD budgets do not limit them; use token budgets
(`forge budget set --max-tokens …`), name the model after the colon, or add
its price to `.forge/pricing.json` (see [PROVIDERS.md](PROVIDERS.md#prices-for-other-models)). Subscription plans are billed differently from
list prices. A CLI run
that fails (turn limit, error result, timeout, abort) is still booked with
whatever the CLI reported before failing — e.g. Claude Code's error result
carries usage and cost, Codex reports usage per completed turn — as a
`model.response` with `stopReason: "error"` in the ledger, budgets and the run's
totals. A failure that reports nothing (not logged in, crash) records nothing.

### Measured: Claude Code's own tools vs forge's

Claude Code sends its own system prompt and tool definitions (~30k tokens,
mostly cache reads) on every internal turn. Without them (`nativeTools: false`)
an agent answers through forge's bridged tools alone — a much smaller prompt.
Live, 2026-12-04 (JST), Claude Code 2.1.335, haiku, read-only, three
questions about this repository's own source (`src/`, 219 files: "which file
defines BudgetGuard and which method runs before every model call", "which
`FORGE_` variable sets the OpenAI-compatible base URL", "which file is the
Streamable HTTP MCP client and what does it send on close"), checked by
`forge eval run` with `contains`/`regex`:

| agent setup | passed | cost (3 questions) | tokens | runs |
|---|---|---|---|---|
| Claude Code's tools only | 6/6 | $0.0128 avg | 379k avg | 2 |
| Claude Code's tools + forge's `repo_map` | 3/3 | $0.0194 | 556k | 1 |
| forge's tools only (`nativeTools: false`: `repo_map`, `search_text`, `read_file`, `list_files`) | 6/6 | **$0.0066 avg (−49%)** | **97k avg (−74%)** | 2 |

Adding a tool on top of Claude Code's own made it dearer (one more tool to
load, `repo_map` called five times in one case); taking Claude Code's away
halved the cost at the same pass rate. Small samples, read-only questions: an
agent that must run commands or edit files needs Claude Code's tools.

The team template's agents follow from this (no effect on API-backed runs).
Same workspace, same day, Claude Code haiku, before → after:

| | template with Claude Code's tools | researcher, critic, writer with `nativeTools: false` |
|---|---|---|
| `team-smoke` suite | 2/3, $0.010 + judge $0.0008, 280k tokens | 3/3, $0.0052 + judge $0.0005, 64k tokens |
| `report` workflow ("How does this project enforce budgets before a model call?") | ok, $0.0296 | ok, $0.0129 (−56%) |

The "before" failure was Claude Code refusing its own `Read` of
`.forge/workflows/report.yaml` in read-only mode in this (managed) environment;
forge's `read_file` read it — the flip side noted above: forge's tools do not
follow Claude Code's permission rules. A first attempt that also took the critic's tools
away entirely cost $0.0089, but the critic could then only flag claims as
"unverified" and the report hedged; the template's critic therefore checks the
claims that matter with forge's `search_text`/`read_file` — in API runs too.
The `lead` keeps Claude Code's tools: asked the same question, it answered
itself with them for $0.0071, while without them it delegated to the
researcher and cost $0.0092 (one run each).

## Environment and credentials

Each CLI is started without a shell and receives an allowlisted environment:
basics (`PATH`, `HOME`, locale, proxy and CA settings) plus **its own vendor's**
variables only.

| Backend | Variables passed through |
|---------|--------------------------|
| `claude-code` | `ANTHROPIC_*`, `CLAUDE_*` |
| `codex` | `OPENAI_*`, `CODEX_*`, `AZURE_OPENAI_*` |
| `gemini` | `GEMINI_*`, `GOOGLE_*`, `CLOUDSDK_*` |

A Codex agent never sees `ANTHROPIC_API_KEY`, `GITHUB_TOKEN` or your database
URL. This limits what is handed over; it is not a sandbox (see the safety notes
in the README).

Overrides come from the environment of the `forge` process — never from files
in the repository, so a cloned project cannot redirect the commands:

| Variable | Effect |
|----------|--------|
| `FORGE_CLAUDE_CODE_BIN`, `FORGE_CODEX_BIN`, `FORGE_GEMINI_BIN` | path of the executable |
| `FORGE_CLAUDE_CODE_ARGS`, `FORGE_CODEX_ARGS`, `FORGE_GEMINI_ARGS` | extra arguments, space separated (e.g. `--max-budget-usd 2` for Claude Code) |
| `FORGE_CLI_ENV_PASSTHROUGH` | comma-separated names of additional variables every CLI should receive |

## What has been verified

- **Claude Code** (2.1.335): exercised live through `forge run` and a two-agent
  `forge workflow run` — streaming text, tool activity, usage, reported cost,
  `read-only` and `workspace-write` behaviour as described above. The parser
  tests replay a recorded run. **Tool bridge**: live run of a `read-only`
  agent (`claude-code:haiku`) told to store a fact — it called
  `mcp__forge__remember`, got forge's validation error for a wrong argument
  name, retried correctly; the memory was written to `.forge/memory` and both
  calls appear in the run's trace. The offline tests drive the same path with a
  fake CLI that acts as an MCP client.
- **No API key, Claude Code only** (2026-12-03): `forge init --template team`
  then `forge workflow run report "How is authentication implemented?"
  --provider claude-code` with `FORGE_CLAUDE_CODE_ARGS="--model haiku"` — all
  three nodes (research → critique → write) ok, $0.015 reported, ~42 s; the
  report cited the workspace's files and flagged what read-only mode kept it
  from checking (Bash).
- **Tool bridge with Codex CLI**: the registration follows Codex's documented
  config overrides and is covered by the offline tests' argument checks only —
  **not run against a real Codex CLI**.
- **Codex CLI** (0.173.0) and **Gemini CLI** (0.72.0): flags checked against
  `--help`; the failure path was run for real (not logged in → a clear error
  with the vendor's reason). **Successful runs have not been exercised** — the
  build environment had no OpenAI or Google login. Their success-path parsers
  follow the published event schemas and are tested against hand-written
  streams in that shape. Expect to adjust details after the first live run;
  please report what breaks.
- Windows is untested (the CLIs are started directly, without a shell; npm
  `.cmd` shims may need `FORGE_*_BIN` pointing at the real executable).
