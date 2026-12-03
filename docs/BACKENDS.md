# Cross-vendor dispatch: Claude Code, Codex CLI, Gemini CLI

agent-forge can hand an agent's work to a vendor's own agent CLI instead of
calling a model API. One workflow can then mix vendors — Codex implements,
Gemini reviews, Claude Code verifies — while skills, memory recall, budgets, the
cost ledger, traces and the dashboard keep working the same way.

| Backend id | CLI | Started as | Login |
|------------|-----|------------|-------|
| `claude-code` | [Claude Code](https://code.claude.com) | `claude -p --output-format stream-json` | `claude` once, or `ANTHROPIC_API_KEY` |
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
| `read-only` (default) | `--permission-mode dontAsk --disallowedTools Edit,Write,NotebookEdit` | `-a never -s read-only` | `--approval-mode default` |
| `workspace-write` | `--permission-mode acceptEdits` | `-a never -s workspace-write` | `--approval-mode auto_edit` |
| `full` | `--dangerously-skip-permissions` | `-a never -s danger-full-access` | `--approval-mode yolo` |

Things to know:

- These are the **vendors'** permission systems, not forge's. forge's own
  guards (workspace-confined file tools, `--allow-write` approvals) do not apply
  inside a CLI agent. Nobody is there to answer a prompt, so whatever a mode
  does not allow is refused rather than asked.
- Your own CLI configuration still applies. For example, allow rules in your
  Claude Code settings let a `read-only` agent run those shell commands; only
  the edit tools are removed outright.
- Observed with Claude Code 2.1.335: in `read-only` a file read worked and a
  shell redirect to create a file was refused; in `workspace-write` the file was
  created and a `curl | head` pipeline was held for approval, i.e. not run.
- `full` removes every vendor safeguard. Use it only in a throwaway
  environment (container, CI runner).
- Gemini CLI may refuse to run in a folder it does not trust. forge does not
  pass `--skip-trust` for you; trust the folder in Gemini CLI, or opt in with
  `FORGE_GEMINI_ARGS=--skip-trust`.

## How a CLI agent fits into forge

One "model call" is one whole headless run: the CLI plans, uses **its own**
tools and returns a final answer; forge sees a single response. That is why
pipelines, parallel fan-out, `delegate`, handoffs and YAML workflows need no
changes. The consequences:

- **forge tools are not callable** from inside a CLI (`read_file`,
  `load_skill`, `remember`, `delegate`, MCP tools from `.forge/mcp.json`…). The
  prompt says so and tells the agent to use its built-in tools. A CLI agent can
  be a *worker* of an API-backed supervisor, but cannot itself delegate.
- **Skills still work, by file**: the skill index stays in the instructions and
  forge adds the path of each listed `SKILL.md`, which the agent reads with its
  own file tool — progressive disclosure on every vendor.
- **Memory**: recalled memories are injected into the instructions as usual;
  the `remember`/`recall` tools are not available. `memory: auto` extraction
  would cost a full CLI run per extraction — prefer an API model for it.
- **Context management** inside the run is the CLI's own business; forge's
  compaction applies to the conversation forge holds (e.g. `forge chat`, where
  earlier turns are replayed to the CLI as a transcript).
- **Activity**: the tool calls a CLI makes show up as log events
  (`coder [codex] command_execution: npm test`) in `forge run` output, the
  run's trace (`forge trace`) and the dashboard's live stream.
- **Timeouts**: a CLI run is stopped after 30 minutes (`cliTimeoutMs`), or by
  `forge run --timeout`. Budgets are checked between model calls, so a budget
  cannot interrupt a CLI run that is already going.

## Cost and tokens

| Backend | Tokens | Cost |
|---------|--------|------|
| Claude Code | reported by the CLI (input, output, cache read/write) | the CLI's own `total_cost_usd` — a list-price figure; on a subscription plan it is not what you are billed |
| Codex CLI | reported (input, cached input, output) | not reported → recorded as $0 with a one-time warning |
| Gemini CLI | reported (input, cached, output) | not reported → recorded as $0 with a one-time warning |

USD budgets therefore do not limit Codex or Gemini agents; use token budgets
(`forge budget set --max-tokens …`), or register a price with `registerPricing`
for the model you name after the colon (Codex does not say which model it used,
so an agent with plain `model: codex` is recorded as `codex:default`). A CLI run
that fails is recorded as a failed run without its partial usage.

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
  tests replay a recorded run.
- **Codex CLI** (0.173.0) and **Gemini CLI** (0.72.0): flags checked against
  `--help`; the failure path was run for real (not logged in → a clear error
  with the vendor's reason). **Successful runs have not been exercised** — the
  build environment had no OpenAI or Google login. Their success-path parsers
  follow the published event schemas and are tested against hand-written
  streams in that shape. Expect to adjust details after the first live run;
  please report what breaks.
- Windows is untested (the CLIs are started directly, without a shell; npm
  `.cmd` shims may need `FORGE_*_BIN` pointing at the real executable).
