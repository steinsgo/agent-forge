# Evals

`forge eval` runs a fixed set of tasks against your agents and checks what came
back: did the answer contain what it should, did the agent use the tools it
should, how much did it cost, how many tokens, how long. Each run is saved, so
you can change something — the model, a skill, an agent's instructions, the
context preset — run again and see case by case what got better, what broke
and what it costs now.

```bash
forge eval list                                    # suites in .forge/evals/, with their last result
forge eval run support                             # every case; exit 1 unless all pass
forge eval run support --model claude-haiku-5-5 --label haiku
forge eval compare support                         # the latest two runs, case by case
forge eval history support                         # saved runs, newest first
forge eval show support [run-id]                   # one run with every failed check
```

`forge init --template team` adds an example suite (`.forge/evals/team-smoke.yaml`).

## From real runs

The best cases come from what people actually ask. Turn a recorded run into a
case with:

```bash
forge eval add regressions --from-trace latest      # or a trace id from forge runs
forge eval add regressions --from-trace trace_0mx… --id refund-window
```

The case gets the run's task (and its agent, when it differs from the suite's),
plus limits that the recorded run met with room to spare: `maxCostUsd` at 1.5×
its cost (the run and its sub-agents, two significant digits, rounded up) and `maxTurns` two
above its turns. A comment above the case records the trace, cost, tools and
the start of the answer, with a TODO: add the checks that make an answer
right (`contains`, `judge`, …). The suite file is created when missing; in an
existing file only the new case's lines are added at the end of `cases:`, the
rest stays byte for byte (comments, blank lines, long lines, CRLF line endings;
a `cases: [ … ]` flow list is the exception and is rewritten as a block list),
and the file is written only if it still loads with every earlier case unchanged. `latest` is the newest run someone started: eval case and judge
runs (trace ids `evaltrace_…`) are skipped.

## Suite files

One YAML file per suite in `.forge/evals/` (commit them; results go to
`.forge/eval-runs/`, which the `.gitignore` that `forge init` writes excludes —
in a workspace created before evals existed, add `eval-runs/` to
`.forge/.gitignore` yourself; `forge eval run` reminds you):

```yaml
name: support                 # letters, digits, _ and -
description: FAQ answers stay correct and short
agent: assistant              # default agent for the cases (default: assistant)
model: claude-haiku-5-5       # optional: replaces the top-level agent's model
judgeModel: claude-sonnet-5-5 # optional: model for `judge` checks (default: workspace default)
repeat: 1                     # run every case N times (models are not deterministic)
concurrency: 1                # cases run at once
timeoutSeconds: 120           # per case, all its turns together (optional)
cases:
  - id: refund-window
    task: How many days do customers have to ask for a refund? Check docs/faq.md.
    expect:
      - contains: "30 days"
      - notContains: ["60 days", "90 days"]
      - toolCalled: read_file
      - maxCostUsd: 0.02
      - judge: States the 30-day window and nothing that contradicts it.
  - id: tone
    agent: writer             # per-case agent
    task: Reply to an angry customer whose refund is late.
    timeoutSeconds: 60
    expect:
      - judge: Apologizes, gives a concrete next step, no blame on the customer.
      - maxTokens: 20000
```

Unknown fields are errors (a typo like `modle:` must not silently do nothing).

**Conversations.** Instead of `task`, a case can give `turns`: each message is
sent after the previous answer, in one trace, with the conversation so far —
so chat behaviour and memory can be tested:

```yaml
  - id: remembers-the-deadline
    agent: lead                       # memory: true
    turns:
      - "Note for later: the Q3 report is due on the 14th."
      - "When is the Q3 report due? One line."
    expect:
      - contains: "14"
      - judge: Gives the date from the earlier message without asking again.
```

Checks look at the last answer; cost, tokens, `maxTurns` (model calls) and
time cover the whole conversation, and the judge sees every user turn. If a
turn does not end `ok`, the later turns are not sent and the case reports
which turn stopped. `forge eval add` on a `forge chat` trace records the
conversation that led to the chosen run as `turns` — the runs that each
continued the previous one's history (after `/new` a new conversation starts).
Workflow nodes share a trace but do not continue each other: the case is the
last node's run on its own, with that node's cost and tools.

## Checks

Each `expect` item is a mapping with exactly one of these keys. Lists mean
"all of them" (`contains`, `toolCalled`) or "none of them" (`notContains`,
`toolNotCalled`).

| Check | Passes when |
|-------|-------------|
| `contains: text` or `[a, b]` | the answer contains every string (`ignoreCase: true` to ignore case) |
| `notContains: text` or `[a, b]` | the answer contains none of them (`ignoreCase: true` allowed) |
| `equals: text` | the trimmed answer equals the text (`ignoreCase: true` allowed) |
| `regex: pattern` | the JavaScript regular expression matches (`flags: i`, `m`, `s`, `u`) |
| `toolCalled: name` or `[a, b]` | each tool was called at least once anywhere in the case's trace (sub-agents included) |
| `toolNotCalled: name` or `[a, b]` | none of them was called |
| `maxCostUsd: 0.02` | the case's spend (sub-agents included, judge excluded) is at most this; fails as "cost unknown" when a model it called has no price |
| `maxTokens: 20000` | input + output + cache read + cache write tokens of the whole trace |
| `maxTurns: 5` | model calls of the top-level agent |
| `maxSeconds: 30` | wall-clock time of the case |
| `maxChars: 1000` | the answer is at most this many characters as a reader counts them (an emoji or a CJK character is one; spaces around it are not counted); `output: Final post` checks one declared text output of a [workflow case](#testing-a-workflow) instead |
| `minChars: 200` | at least this many (an empty or too-short answer fails); `output:` as for `maxChars` — a named output must have come out final (a stand-in's text is another step's) |
| `status: ok` | how the run ended: `ok`, `error`, `budget_exceeded`, `max_turns`, `aborted` |
| `finalOutputs: all` or `[Final post, cover]` | a [workflow case](#testing-a-workflow): those declared outputs (by label or step id), or all of them, came out final — not partial, not missing |
| `judge: rubric` | a model grades the answer against the rubric (PASS/FAIL plus a reason) |

Every case also gets an implicit `status: ok` check unless it lists a `status`
check of its own (e.g. `status: max_turns` to test that a turn limit holds).

**Tool names.** Forge tools by their names (`read_file`, `search_text`,
`load_skill`, `delegate`, `remember`, MCP tools …), including the ones a CLI
agent calls through the tool bridge. For agents run by a vendor CLI
(`--provider claude-code`, `model: codex`), the CLI's own tools count too, by
the name the CLI reports: Claude Code `Read`, `Grep`, `Glob`, `Bash`, `Edit`;
Codex `command_execution`, `file_change`; Gemini CLI `read_file`, … — a CLI
agent reads files with its own tools, so `toolCalled: read_file` only holds for
API-backed agents (and Gemini CLI, whose tool has that name). A call through
the tool bridge counts once, not again under the CLI's name for it.

**Calls that did not run.** `toolCalled` counts only calls whose tool ran: a
`write_file` denied for lack of `--yes`, a call to a tool the agent does not
have, or one whose input was cut off does not count (the result lists them as
not run). `toolNotCalled` fails on any attempt, run or not — trying a tool you
forbade is a failure even when it was blocked. A CLI agent's own tool calls are
counted as the CLI reports them; forge cannot see whether the CLI then refused
one.

### Testing a workflow

A case can run a whole workflow (`.forge/workflows`) instead of one agent: give
the suite a `workflow:` (its cases run it unless they name an `agent`) or a case
its own `workflow:`. The task is the workflow's task; `contains`, `regex`,
`judge` … look at its final text — its declared text outputs, joined (partial
stand-ins included, as `forge workflow run` prints them); cost, tokens, tools
and time cover every step; `maxTurns` counts its model calls; the status is the
workflow's (`error` when a step failed, `aborted` on a timeout). `finalOutputs`
checks that the deliverables came out final:

```yaml
name: launch-packet
workflow: promote
cases:
  - id: spring
    task: "Spring launch of agent-forge (brief: one post, one cover)"
    expect:
      - finalOutputs: all          # the post and the cover, not stand-ins
      - maxChars: 1000             # the platform's limit for the post
        output: Final post
      - notContains: ["TODO", "lorem"]
      - maxCostUsd: 0.50
      - judge: "Reads as a finished social post, not a draft"
```

A suite `model:` runs every agent step of the workflow on that model. A workflow
case takes one task (no `turns`). Its images are kept with its trace like any
run's; the result lists how each declared output came out, and the dashboard's
eval run page links the case to its **Final outputs** — and, in the comparison
with the previous run, to both runs' outputs side by side (**compare outputs**:
the first attempt of each, or — for a case that got better or worse over
several attempts — an attempt that passed next to one that failed).

**Judge checks** run only when every other check of the case passed (a case
that already failed is not worth paying a judge for). The judge is a separate
agent (`eval-judge`, no tools, read-only, low effort where the model takes an
effort level) in its own trace; its cost is reported apart from the agent's
(`+ judge $…`). Through Claude Code the judge gets none of the CLI's tools
either (`--tools ""`); Codex and Gemini CLI have no such switch, so a judge
run there keeps their read-only tools. The graded answer is wrapped in tags the
answer cannot close, and the judge is told to treat it as data. The verdict is
the first line that says PASS or FAIL on its own (`PASS`, `FAIL — reason`,
`Verdict: pass`); a line that only restates the options (`PASS or FAIL`) or uses
the word inside another (`Fail-safe`) is not one. A reply without a verdict
fails the check with the reply quoted.

## Running

```
forge eval run <suite> [--case id]... [--agent name] [--model id] [--judge-model id]
                       [--context off|light|balanced|aggressive|server] [--skills on,off,preload]
                       [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode]
                       [--repeat N] [--concurrency N] [--max-cost usd] [--timeout sec]
                       [--label text] [--junit file] [--baseline run|file.json]
                       [--max-cost-increase pct] [--max-token-increase pct] [--yes] [--json]
```

- `--case` (repeatable) runs only those cases.
- `--agent` replaces the suite's default agent; cases that name their own agent keep it.
- `--model` replaces the model of each case's top-level agent (delegated
  sub-agents keep theirs). With a CLI: `--model claude-code:haiku`. A comma-separated
  list runs one variant per model (see below).
- `--context` picks the context preset, so you can measure what a preset saves
  on your own tasks; a list (`--context off,aggressive`) runs one variant per preset.
  Context presets apply to API-backed agents; a CLI agent manages its own context.
- `--max-cost 0.50` stops *starting* cases once agent + judge spend reaches
  the cap; cases already running finish (with `--concurrency N`, up to N − 1
  may still be in flight). Skipped cases are listed and the run exits 1.
- A case that fails for a reason every case shares — no provider configured,
  the agent CLI missing or not logged in, its usage limit reached — stops the
  run the same way: the remaining cases are skipped with that reason instead of
  failing one by one.
  Workspace budgets (`.forge/budgets.json`) apply to every case as usual.
- Side-effecting tools (`write_file`, `run_command`) are denied unless `--yes`,
  as in workflows; untrusted MCP configs start only with `--yes`.
- `--json` prints the whole result (and the comparison with the earlier run, see below).

Each case is an ordinary run: it is in `forge runs`, has a trace
(`forge trace <id>`, the trace id is in the result) and its spend is in the
ledger.

**Memory.** Agents with `memory: true` or `auto` recall what the workspace has
remembered, but their writes during an eval go to a scratch copy of
`.forge/memory` that is deleted afterwards: evals never add memories to your
project. Cases of one run share that copy (a case may see what an earlier case
of the same run remembered). In the library: `snapshotMemory()` and
`Forge.open({ memoryDir })`.

**Exit codes.** `run` exits 0 only when every case passed, none was skipped
and every cost/token gate held, so it can gate CI; 130 when interrupted.
`compare` exits 1 when a case regressed or a gate failed, with or without
`--json`.

**Ctrl-C.** The running cases are aborted (vendor CLIs and the processes they
started are stopped), the remaining ones are skipped, and the run is still
saved with what finished; the memory copy is removed. A second Ctrl-C quits at
once.

## Several models, context presets or skills on/off in one command

`--model` and `--context` take comma-separated lists, and `--skills on,off`
runs every case with and without skills (no skills index in the prompt, no
`load_skill`, for delegated agents too) — what the skills add in pass rate,
and what they cost in tokens. `preload` is a third mode: skills as configured,
plus the skill that clearly matches each task put in the prompt up front
(`preloadSkills: auto`, see [SKILLS.md](SKILLS.md#making-sure-a-skill-gets-used)) —
whether your agents fail because they never load the skill. The suite runs once per
combination, each run is saved on its own (labelled with its model and
preset, after `--label` if you gave one), and a side-by-side table names the
cheapest variant among those with the best pass rate:

```
$ forge eval run support --model claude-haiku-5-5,claude-sonnet-5-5 --context off,aggressive
variant                                 passed  cost     tokens  time  run
claude-haiku-5-5 · context off          4/4     $0.0058    8.9k  9.1s  eval_0mx7p6…
claude-haiku-5-5 · context aggressive   4/4     $0.0051    7.2k  8.7s  eval_0mx7p6…
claude-sonnet-5-5 · context off         4/4      $0.013    8.9k  7.4s  eval_0mx7p6…
claude-sonnet-5-5 · context aggressive  4/4      $0.011    7.1k  7.0s  eval_0mx7p6…
best: claude-haiku-5-5 · context aggressive — 100% passed at $0.0051 (−61% cost vs claude-sonnet-5-5 · context off)
```

(Illustrative numbers.) A variant whose model has no price shows its cost as
unknown and is never named the cheapest. Every variant starts from the same memory snapshot.
`--max-cost` covers the whole command: variants that start after the cap is
reached have all their cases skipped. `--junit` writes one report with a
`<testsuite>` per variant; `--json` prints `{ runs: [...] }`.

## In CI

`forge eval run` exits 1 unless every case passed, and `--junit <file>` also
writes the run as JUnit XML (one testcase per case attempt: failed checks as
`<failure>`, crashed runs as `<error>`, cases skipped by the cost cap as
`<skipped>`, the answer, cost, tokens and trace id in `<system-out>`), which
GitHub Actions test reporters, GitLab (`artifacts:reports:junit`), Jenkins and
CircleCI display per case. Missing directories in the path are created.

```yaml
# .github/workflows/evals.yml
name: evals
on: [pull_request]
jobs:
  evals:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx forge eval run support --max-cost 1.00 --label "pr-${{ github.event.number }}" --junit reports/evals.xml
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: eval-results
          path: |
            reports/evals.xml
            .forge/eval-runs/
```

`--max-cost` bounds what one CI run can spend. `.forge/eval-runs/` is not kept
between CI jobs; upload it (as above), or commit a run you trust as the
baseline and gate on it.

### Cost and token gates

A change can keep every case passing and still make the agent much more
expensive (a longer prompt, a chattier skill, a costlier model). Gate on it:

```bash
# once, from a run you are happy with:
cp .forge/eval-runs/support/eval_0mx7….json evals-baseline/support.json   # commit it

# in CI:
npx forge eval run support --baseline evals-baseline/support.json \
  --max-cost-increase 10 --max-token-increase 15 --junit reports/evals.xml
```

`--max-cost-increase N` / `--max-token-increase N` fail the command (exit 1)
when the cases both runs ran cost / use more than N% more than the baseline
(per-attempt averages, so different `--repeat` counts compare). Without
`--baseline` the baseline is the newest saved run with the same settings (agent,
model actually used — an override, the agent definition's or the workspace
default; runs saved before 2026-12-04 recorded only overrides and are not
compared on it — the workflows a suite runs and the model of each of their steps
(`stepModels`, recorded since 2026-12-09 UTC; a run whose cases all run workflows
records no agent of its own: it is not compared on one, but a run with agent
cases needs a baseline that ran some), judge model, context preset, provider, access, skills mode) that ran
every case this run ran — a quick `--case a` run, a run with another model or a
run whose cases all failed before the model answered (an outage, a CLI at its
usage limit: $0 says nothing about cost) is never the yardstick; if no such run ran them all, the newest with the same
settings. With no run of the same settings and no `--baseline`, the command
refuses to start (checked once the workspace is open, before any case runs: the
settings are worked out as the run will record them, so a `--model` that changes
a workflow's step models counts). Cases the baseline did not run are not compared, and the
output names them (`not compared (not run there): c`, `over 2 of 3 cases`), so
a case added since the baseline is visible rather than silently ungated. A
baseline from another suite, or a file that is not a saved run, is refused
before anything runs; a `--baseline` configured differently is used but flagged
(`note: the runs differ in model …`). `forge eval compare <suite> <base> [head]`
takes the same flags, and either run may be a file path. With no cases in
common a gate fails (there is nothing to vouch for); from a $0 baseline any cost
is an increase; a model without a price (not in forge's table or
`.forge/pricing.json`) fails the cost gate, because its calls count as $0 on
both sides. Gates take one variant (not `--model a,b`).

## Comparing runs

```
$ forge eval compare support
support: eval_0mx7… (sonnet) → eval_0mx8… (haiku)
case           before  after  change     cost              tokens
refund-window  pass    pass   pass       $0.021 → $0.004   12k → 11k −8%
tone           pass    FAIL   regressed  $0.018 → $0.003   9.1k → 8.7k −4%
pass 100% → 50% (0 improved, 1 regressed) · cost $0.039 → $0.007 −82% · tokens 21k → 20k −6%
```

With `repeat`, a case's result is its pass rate (`2/3`), and costs and tokens
are averages per attempt, so runs with different repeat counts still compare.
The totals line covers only the cases both runs ran (the others are named). `forge
eval run` prints the same line when it finishes, against the newest earlier run
that ran the same cases (with a note when its settings differ); with gates,
against the gates' baseline.

## Dashboard

`forge dashboard` has an **Evals** page: every suite with its latest result,
and the saved runs (newest first, filter by suite). A run's page shows the
pass rate, agent and judge cost, tokens and time, the comparison with the
newest earlier run that ran the same cases, and every case with its checks
(failed ones first), the tools it used, its answer and a link to its trace.

With `forge dashboard --allow-runs` each suite also gets a **Run** button (a
second click confirms, since every case spends tokens). The suite runs in the
background like `forge eval run` — with a scratch copy of the memory and the
dashboard's provider (`--provider`, `--access`) — shows "running 2/5" while it
goes and is saved like any other run (`startedFrom=dashboard` in its settings).
Workspace budgets apply across the dashboard: its agent runs and every eval
run it starts count against one set of limits, read from `budgets.json` again
when each run starts (edits apply without a restart; an invalid file fails the
run with its error). Limits are checked before each model call, so calls
already in flight in parallel jobs can each overshoot by one call. A run that fails before it can be saved (e.g. the memory copy
cannot be made) shows its error next to the suite until the suite runs again,
instead of "running" forever. The same control-plane rules apply
as for agent and workflow runs: the page's token, same-origin requests only,
at most two jobs at once. `POST /api/evals/<suite>/runs` takes an optional
`{ "maxCostUsd": 0.5 }`.

## Results on disk

`.forge/eval-runs/<suite>/<eval id>.json` holds the settings (agent, model,
provider, context preset, repeat, …), every case attempt (status, checks with
details, the first 4,000 characters of the answer, usage, cost, turns, tools,
trace id, judge cost) and the totals. `listEvalRuns`, `readEvalRun`,
`compareEvalRuns` and `runEvalSuite` are exported from the library.

## What has been verified

- Offline tests cover suite parsing, every check kind, the judge (verdict
  parsing, its own trace and cost, skipped after a failed check), repeat,
  concurrency, the cost cap, memory isolation, saved runs, comparison and the
  CLI (including a Claude Code stand-in whose `Read` counts for `toolCalled`).
- Live, 2026-12-04 (JST), Claude Code 2.1.335 with haiku and no API key:
  `forge init --template team`, then
  `forge eval run team-smoke --provider claude-code --model claude-code:haiku --judge-model claude-code:haiku`
  → 3/3 passed, $0.0086 for the agents + $0.0027 for the judge, 26 s. The
  researcher's `Read` and `Bash` calls were recorded as its tools, the judge's
  PASS came with its reason, and a second run plus `forge eval compare` showed
  per-case cost and token changes (−16% cost, same results).
- Live sweep, same setup: `--model claude-code:haiku,claude-code:sonnet`
  → haiku 2/3 for $0.010, sonnet 3/3 for $0.256 (Claude Code writes its
  prompt cache with the 1-hour TTL, which dominates sonnet's cost here). The
  haiku "failure" was the template's fault: haiku wrote "Vitest" and the
  check was case-sensitive. The template now uses `ignoreCase: true`; the
  case then passed 2/2 (`--repeat 2`, $0.0042). Total live spend on evals: ≈ $0.29.
- From the packed npm tarball, installed globally into a fresh prefix:
  `forge init --template team`, `forge eval run team-smoke --provider
  claude-code --model claude-code:haiku --junit reports/evals.xml` → 3/3,
  $0.0081 + judge $0.0007, valid JUnit; `forge eval add`, `forge models` and
  the dashboard's `/api/evals` worked from the installed package. With no
  Claude Code tools (`--tools ""`) the judge's prompt is ≈ 4k tokens instead of
  ≈ 38k: $0.0007 instead of $0.0027 per judged case (−73%).
- Again from a freshly packed tarball on 2026-12-04 (03:20 JST), after the team
  template moved its researcher, critic and writer to `nativeTools: false`:
  `team-smoke` 3/3, $0.0055 + judge $0.0008, valid JUnit, `eval add`, `forge
  ledger` and the dashboard (UI assets and API) from the installed package. The
  first attempt ran into the account's usage limit: every case failed fast with
  Claude Code's own message, reported as errors in the table and the JUnit file.
- Not verified live: the Anthropic API path (no key in the build
  environment) and the Codex / Gemini CLI paths (no logins).

## Limits

- Cases share the workspace: an agent allowed to write files (`--yes`) changes
  the files later cases see. Keep such suites small or run them in a copy.
- `maxTurns` counts the top-level agent's model calls; for a CLI agent that is
  one call per run (the CLI's internal turns are not visible as forge turns).
- Costs are list-price estimates as everywhere in forge (for CLI agents, what
  the CLI reports, or forge's price table).

## In GitHub Actions

`uses: steinsgo/agent-forge@main` with `suite: <name>` runs a suite as a CI
check (JUnit report, job summary, cost/token gates against a committed
baseline). See [ECOSYSTEM.md](ECOSYSTEM.md#evals-in-ci-github-action).

