# Troubleshooting

What a message means and what to do about it. `forge doctor` checks most of
this at once (credentials, agent CLIs, `.forge/` config files, MCP trust), and
the dashboard lists configuration files that did not load at the top of its
first page.

## Getting a model to answer

**`No model provider configured: set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), run through an installed agent CLI (--provider claude-code, codex or gemini; FORGE_PROVIDER=claude-code makes it the default), or use the offline echo provider (--provider echo).`**
forge found no Anthropic credentials. Either export `ANTHROPIC_API_KEY`, or
run through an agent CLI you are logged in to — `forge run "…" --provider
claude-code` uses Claude Code's own login, no key needed; `export
FORGE_PROVIDER=claude-code` makes that the default for every command (an
explicit `--provider` still wins) — or use a local or other OpenAI-compatible
API (`--provider openai`, see [PROVIDERS.md](PROVIDERS.md)). `--provider echo`
answers offline with the prompt itself (for trying the CLI).

**`Claude Code is not installed or not on PATH (looked for "claude"): install Claude Code (npm i -g @anthropic-ai/claude-code) and log in with claude, or set ANTHROPIC_API_KEY. Set FORGE_CLAUDE_CODE_BIN to use another path.`**
The same message exists for Codex CLI (`FORGE_CODEX_BIN`) and Gemini CLI
(`FORGE_GEMINI_BIN`). Install it, or point the variable at the binary.

**`forge doctor`: `! claude-code … not logged in — log in by running claude once, or set ANTHROPIC_API_KEY`**
Claude Code answered its own offline login check (`claude auth status`) with
"not logged in": runs through it would fail. Log in once with `claude`. (Codex
and Gemini CLI cannot be checked without a model call: doctor says "login not
checked".)

**`Claude Code failed: … — log in by running claude once, or set ANTHROPIC_API_KEY`**
The CLI started but refused to work, usually because it is not logged in. Run
the CLI once by itself and log in. Gemini CLI may also refuse a folder it does
not trust: trust it in Gemini CLI, or opt in with `FORGE_GEMINI_ARGS=--skip-trust`.

**`Claude Code failed: API Error: The response stream was malformed and no response was produced. Try again. — a temporary error on the model API's side (the response stream broke off); running the step again usually works`**
The API's answer broke off on its way to Claude Code (the same holds for
"overloaded", 5xx and dropped-connection errors from any agent CLI). Nothing
is wrong with the workspace or the prompt, and the call's tokens are already
in the ledger. Run the step again: in a workflow, resume instead of starting
over — `forge workflow run <name> "<the same task>" --resume`, or **Retry
unfinished steps** in the dashboard — so the steps that finished are reused,
not paid for again. If it keeps happening, check
[Claude Code's error reference](https://code.claude.com/docs/en/errors) and the
API status page.

**`request to http://localhost:11434/v1 failed: …`, `HTTP 401: …`, `no complete reply from … within …s`**
The OpenAI-compatible server is down, refused the key, or is too slow.
Check `FORGE_OPENAI_BASE_URL` (it wins over `OPENAI_BASE_URL`) and
`FORGE_OPENAI_API_KEY`; `forge doctor` validates both without calling the
server. (A slow local model: the request timeout is the `timeoutMs` option of
`OpenAICompatibleProvider` in code; there is no environment variable for it.)

**`warning: response hit max_tokens; output may be truncated`**
The reply reached the output limit of the call. Ask for less at a time, or
raise the agent's `maxTokens`. A tool call cut off this way is not run; the
agent is told to retry with a smaller input.

**`warning: the conversation filled the model's context window; output may be truncated — …`**
Different from the one above: the whole conversation (history, tool results
and the reply) reached the model's context window, so a larger `maxTokens`
does not help. Shorten the conversation: a stronger context policy
(`--context aggressive`, or `server` for API-side clearing) compacts old tool
results, and in `forge chat` `/new` starts over. A cut-off tool call is not run.

**A remote MCP server restarted while forge was running**
Nothing to do: when the server answers HTTP 404 for forge's session (it
restarted, or expired the session), forge starts a new session and sends the
request once more, as the MCP spec requires. The trace notes it
(`[mcp:<name>] the server ended the session (HTTP 404); starting a new one`);
only if the new session cannot be started does the tool call fail.

## Costs and budgets

**`warning: no price for model "…" (not in forge's table or .forge/pricing.json): its calls are recorded as $0 …`**
forge does not know what that model costs, so its calls count as $0: USD
budgets cannot stop it, an eval's `maxCostUsd` check fails as "cost unknown"
and cost gates fail. Add the model to `.forge/pricing.json` (`0` for a free
local model) — see [PROVIDERS.md](PROVIDERS.md#prices-for-other-models) — or
use token budgets (`forge budget set --max-tokens …`).

**`costs incomplete: 12 call(s) had no price and count as $0 — llama-local (12); add them to .forge/pricing.json`** (end of `forge ledger`)
The same, after the fact: the totals above it are too low by an unknown
amount. The dashboard lists the models that still have no price among its
configuration problems. Once you add a price, new calls are priced (a running
dashboard or `forge chat` reads `pricing.json` again before each run or turn);
the calls already recorded stay at $0, and `forge ledger` marks the model
`priced now`.

**`warning: …/.forge/pricing.json: models[0] (…): unknown field(s) inputPerMtok`**
A typo in the price file; that entry is skipped (a misspelled field must not
silently price a model at $0). Fields are case-sensitive: `inputPerMTok`.

**`… $0.011 simulated (offline provider, not spent)` / `(incl. $0.011 simulated, not spent)` / `3 of these calls ($0.033) were simulated`**
Calls the offline echo provider answers (or a `ScriptedProvider` in code) never
reach a model: forge simulates their tokens, prompt caching and cost at list
prices so that budgets, cost reports and eval cost gates can be tried offline.
They are marked `simulated` in the ledger, shown as "offline (simulated)" on the
dashboard, and still count against budgets. `--provider echo` only replaces the
default provider: an agent or judge with its own `model:` (`claude-code`,
`codex`, `openai:…`) still runs for real, and that part of the cost is real — the
summaries say how much was simulated. To start over, move `.forge/ledger.jsonl`
away.

**The dashboard or a chat counts more spend than `forge ledger` shows (after editing the ledger)**
Long-running processes follow `.forge/ledger.jsonl` as it grows; a ledger
edited in place (or replaced by an editor's save) is read again from its start,
so its lines count twice until those processes restart. Do not edit the
ledger: to start over, move it away (rotation is handled) or restart the
dashboard and chats after editing.

**Status `budget_exceeded`: `Budget exceeded for global:2026-12-04: 0.5012 usd > limit 0.5 usd`**
A limit in `.forge/budgets.json` was reached; the call was refused before it
was made. `forge budget show` lists limits and usage. Agent and global limits
(per day, month or all time) count every `forge` process on the workspace —
a chat, a dashboard and a cron job share them; run and trace limits are per
process. Limits are checked before each call, so calls already running in
parallel can overshoot by one call each.

**The dashboard's first page says `budgets.json did not load` / lists a configuration problem**
The file is invalid, so runs are **refused** until it is fixed (`forge run`,
`chat`, workflows, evals and the dashboard's run buttons fail with the error):
a typo never lifts your limits. The message names the field
(`limits[0].maxUsd must be a positive number`).

## Tools and permissions

**`The user denied write_file. Do not retry it; explain what you wanted to change instead.`** (in the agent's tool result)
Side-effecting tools need `--allow-write` / `--allow-exec` *and* an approval
for each call: answer the prompt, or pass `--yes`. Workflows, evals and the
dashboard never approve on their own; without `--yes` these calls are denied.

**`MCP servers from .mcp.json were not started: the config is not trusted yet (review it, then run forge mcp trust, or pass --yes)`**
MCP configs can start programs, so a config is trusted once per exact
content. Read it, then `forge mcp trust`; editing the file asks again.

**A Claude Code agent says it could not read a file ("Read was denied", "don't ask mode")**
CLI agents run under their vendor's permission system — by default
read-only, where nobody is there to answer a prompt, so anything that would
prompt is refused (your own Claude Code settings and managed policies apply).
For read-only work, `nativeTools: false` with `tools: [read_file, list_files,
search_text]` in the agent definition makes the agent read through forge's
workspace-confined tools instead (and costs about half, see
[BACKENDS.md](BACKENDS.md)) — note that your Claude Code permission rules do not
apply to forge's tools; for edits, raise the ceiling with `--access workspace-write`.

**`.env looks like a secrets file (.env, private keys, credentials, .git/): forge's file tools do not read it, …`**
forge's `read_file`, `search_text`, `repo_map` and skill resources refuse a
deny list of well-known secrets files — `.env` files (`.env.example` is fine),
private keys, credential and service-account files, Terraform state, anything
under `.git/`, `.ssh/`, `.aws/` and similar — in every run, so those contents
reach neither a model nor a trace. It is a list of common names, not a
guarantee: keep secrets in the environment, and put a value the task needs in
another file.

## Skills

**An agent never uses a skill it should** — `forge skills usage` shows loads
per skill. Agents often skip `load_skill` for tasks they think they can do
anyway (measured: 0 loads in 4 runs). `preloadSkills: auto` in the agent
definition puts the clearly matching skill in the prompt up front; `forge
eval run <suite> --skills on,preload` shows whether that changes your
results. See [SKILLS.md](SKILLS.md#making-sure-a-skill-gets-used).

**A skill error: `… resolves to …, not inside …: project skills must live in the workspace (shared skills go in ~/.forge/skills)`**
A project skill folder — or `.forge/skills` itself — is a symlink leading
outside the workspace, to its root, or above it; forge does not load it,
because the skill's files would become readable resources. Copy the skill into
`.forge/skills` (`forge skills add <path>`), or keep skills you share between
projects in `~/.forge/skills`.

## Evals

**`the cost/token gates need a baseline: no earlier run of "…" has the same settings (agent, model, context, provider, skills); pass --baseline <run id or file>`**
Gates only compare with a run configured the same way. Run once without the
gate flags to create a baseline, or commit a saved run file and pass
`--baseline evals-baseline/<suite>.json` (see [EVALS.md](EVALS.md#in-ci)).

**`gate: no earlier run with the same settings to compare with: FAIL`**
The run itself used another model than earlier runs (e.g. the agent
definition's `model:` changed). Compare explicitly with `forge eval compare`,
or start a new baseline.

**`… could not add the case without changing the rest of the file; add it by hand:`**
`forge eval add` only appends to a block `cases:` list and refuses when the
result would change earlier cases; the message prints the case as YAML to
paste.

## Dashboard

**`port 4317 on 127.0.0.1 is in use (another dashboard?): choose one with --port, or --port 0 for any free port`**
Another process (often a dashboard you already started) has the port.

**Run buttons are missing / `runs are disabled; start the dashboard with --allow-runs`**
The dashboard is read-only unless started with `--allow-runs` (then each
start needs the page's own token, and only same-origin requests are accepted).

## Images and PNG files

**`--png draws with Chrome, Chromium or Edge, and none was found: install one, or set FORGE_CHROME_BIN to its path`**
`--png` (on `forge workflow run … --save`, `forge trace --save` and `forge
render`) draws each SVG with a browser already on the computer. forge looks for
`google-chrome`, `chromium`, `chrome`, `msedge` … on PATH and where macOS and
Windows install them; `FORGE_CHROME_BIN=/path/to/chrome` (or a name on PATH)
picks one, `FORGE_CHROME_ARGS` adds flags. `forge doctor` says which one it
found. Nothing has run when this appears. Without a browser, the dashboard's
**Download PNG** and **Download all** draw PNGs in your own browser instead.

**`FORGE_CHROME_BIN: … is not a program forge can run`**
The variable names a file that does not exist or cannot be executed (or a name
not on PATH). Fix or unset it.

**Chinese, Japanese or Korean text shows as boxes in a PNG**
The browser draws with the computer's fonts. Install a CJK font (on Debian or
Ubuntu, `fonts-noto-cjk`) and draw again. The SVG itself is fine: other
computers draw it with their own fonts.

**`warning: 02 cover.svg: no PNG — the browser drew no PNG: …`**
The browser started but wrote no file; the end of its message follows. The SVG
and the other outputs are saved all the same, and `outputs.txt` notes the PNG
that is missing. In a container, a browser that cannot start usually lacks its
system libraries. Ubuntu's `chromium` is a snap, which has a `/tmp` of its own
and cannot read the page forge writes there: point `FORGE_CHROME_BIN` at a
Chrome that is not a snap (`forge doctor` warns about this). As root, forge
adds `--no-sandbox` itself (Chrome does not start as root with its sandbox). `the browser took longer than 60 s` means it
hung, and forge stopped it and the processes it started.
