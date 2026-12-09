# Multi-agent orchestration

agent-forge offers three layers, from zero code to full control. Every
multi-agent job shares one `traceId`, so `forge trace`, the ledger and the
dashboard show the whole team's cost and timeline together.

## 1. Agents as files + delegation (no code)

`.forge/agents/lead.md`:

```markdown
---
name: lead
description: Plans the work and writes the final answer
delegates: [researcher]
---
You coordinate. Delegate any reading of more than two files to the researcher
with a complete, standalone instruction; never read files yourself.
```

`.forge/agents/researcher.md`:

```markdown
---
name: researcher
description: Reads the codebase and reports facts with file paths
tools: [read_file, list_files, search_text, repo_map]
model: claude-sonnet-5-5
maxTurns: 25
---
You answer one research question. Cite file paths. Reply in under 200 words.
```

`forge run --agent lead "How does authentication work here?"` — the lead gets a
`delegate` tool; the researcher runs in its **own context** and only its final
answer (clipped to ~2k tokens) returns to the lead. That isolation is the main
token saver for exploration-heavy work (see `docs/BENCHMARKS.md`).

## 2. Declarative workflows (YAML)

`.forge/workflows/report.yaml`:

```yaml
name: report
description: research → critique → write
concurrency: 3            # independent nodes run in parallel
nodes:
  - id: research
    agent: researcher
    prompt: "Collect the facts needed for: {{task}}"
  - id: critique
    agent: critic
    deps: [research]
    prompt: "List gaps or errors in these findings:\n{{research}}"
  - id: write
    agent: writer
    deps: [research, critique]
    when: { node: critique, notContains: "BLOCKER" }   # skip when the critic blocks
    retries: 1
    prompt: |
      Write a report on {{task}}.
      Findings: {{research}}
      Review notes: {{critique}}
```

```bash
forge workflow list
forge workflow show report        # execution steps (parallel layers)
forge workflow run report "Q3 churn drivers"
forge workflow run promote --tasks week.txt   # one run per line: a week of posts
```

`--tasks <file>` runs the workflow on each line of a file (blank lines and
lines starting with `#` are skipped; at most 100), one run after another, each
a plain run with its own trace and progress; the command's other flags
(`--provider`, `--note`, `--node-model` …) apply to every run. A line per run
as it ends, then a table of tasks, status, cost and trace (`--json` for
scripts); exit 1 when any run did not end ok. `--resume`, `--rerun`, `--edit`
and `--given` are for one run. `--save posts/` puts each run's outputs in a
folder of its own (`01 <task>/`, laid out as **Download all** lays them out:
`01 Final post.txt`, the images, `outputs.txt`); on a single run, `--save <dir>`
writes its outputs into that folder. The folder must be new or empty
(`--force` writes into it: first the files an earlier save from this workspace
wrote there and nobody changed since are removed — forge keeps each one's name
and sha256 in `.forge/saves/`. Nothing else is written over: a name taken by
any other file, one you changed or put there, stays, and this save's file goes
next to it as `name (2)`, said as a warning; one save into a folder at a time —
a lock next to the record, taken over when the forge that left it is gone).
Checked before anything
runs, so a run is not paid for and then not saved: a folder that cannot be made
or written, a link or a file where a task's folder goes, outputs to save, the
steps `--note` and `--node-model` name. The tasks file must be UTF-8 (a tab
counts as a space; a task with invisible characters, such as a right-to-left
mark, is printed in the finish command as `$'…'` with those characters' bytes
as `\xHH`, which bash reads back as the same task in any locale). A run that
stops part-way keeps its progress, and the summary names the command that
finishes it (`forge workflow run <wf> --resume --save '<its folder, in full>'
--force --provider … -- '<task>'`: the list's provider and run flags, the task after
`--` so one that starts with `-` is not read as a flag; only the steps that did
not end ok run). `--png` adds a PNG next to each SVG, ready to post (see below).

**PNG files from the command line.** `--png` (with `--save` on `forge workflow
run` and `forge trace`, and on `forge render`) draws each SVG as a PNG at the
image's size, as the dashboard's Download PNG does, with a Chrome, Chromium or
Edge already on the computer: `FORGE_CHROME_BIN` (a path, or a name on PATH)
picks one, `FORGE_CHROME_ARGS` adds flags; otherwise forge looks for
`google-chrome`, `chromium`, `msedge` … on PATH and where macOS and Windows
install them (`forge doctor` says which one it found, and warns about a snap
Chromium, which cannot read forge's temporary files). The browser is found
before anything runs (none: an error saying so). An image under 300 px tall is
drawn in a taller window and cut to its height (headless Chrome draws only a
strip of a short window). Each image is a headless run of its own with a throwaway profile; the SVG
is shown through an `<img>`, so no script in it runs and nothing outside it
loads; the browser's environment has no keys. Text is drawn with that
computer's fonts — CJK text needs a CJK font installed. Run as root (a
container), Chrome only starts without its sandbox, so forge passes
`--no-sandbox` then. An image that cannot be drawn is said on stderr and in
`outputs.txt`, and the rest is saved. Checked with Chrome for Testing 158 on
Linux (a CJK cover and cards, a logo); macOS and Windows paths are not tested.

Progress is checkpointed after every node (`.forge/checkpoints/`, one file per
workflow and task). If a run fails, `forge workflow run report "Q3 churn
drivers" --resume` re-uses the nodes that already succeeded — they are not
re-run or re-billed — and runs only the rest. A successful run deletes its
checkpoint.

Runs started from the dashboard (`forge dashboard --allow-runs`) are
checkpointed the same way. A run that stopped part-way is listed under its
workflow on the **Agents & workflows** page, step by step, with **Retry N
unfinished steps**; a failed run's trace page offers the same button. Either
side can resume the other's run: `forge workflow list` lists the runs that
stopped part-way, wherever they started (API: `POST /api/workflows/<name>/runs`
with `{"task": …, "resume": true}`; one run per workflow and task at a time).

**Stopping one run.** The trace page of a run the dashboard started (a workflow,
or a single agent run) has **Stop run** while it is going. It stops that run only
— other runs and the dashboard go on: no further step starts, the step in flight
ends (its model call or agent CLI process is cancelled; whatever usage it reported
stays in the ledger and the trace), and the trace ends as **stopped**. Steps that
finished stay saved, so **Retry unfinished steps** goes on from there under the
usual checkpoint rules. API: `POST /api/traces/<trace id>/stop` (control token
required) answers 202 `stopping`, then 200 `stopping` or `not running` — asking
twice is harmless. Runs started from a terminal are stopped there (Ctrl-C).

**Editing a step's text.** When the final post only needs a typo fixed or a line
rewritten, edit it instead of asking a model again: `forge workflow run promote
"Spring launch" --edit review=@post.md` (or `review=inline text`; `--trace <id>`
picks the run) starts a new run in which `review` keeps your text, the steps
after it run again — a cover or cards drawn from your text — and every other
result is reused. Only agent steps' text can be edited; several steps can be
edited at once (each keeps its text, also one after another edited step), but
editing a step while a step before it runs again (`--rerun`), or while a step
before it did not finish in that run, is refused (the edit would be thrown
away). A failed run can be fixed this way too: an edit or re-run from the run
whose progress is saved replaces that progress. On
the dashboard, each text output an agent step made has **Edit <step>'s text…**
on a finished run's Final outputs card (with `--allow-runs`; a read-only
dashboard shows the command); `forge mcp serve` takes `edits: { step: text }` in
`run_workflow`. The new trace says `re-run of … · edited: review`, the step's
event says "edited by hand", and so does its output.

**Starting from your own text.** When you wrote the draft yourself, give it to
the run instead of having a step write it: `forge workflow run promote "Spring
launch" --given draft=@my-draft.md` (inline text too). That agent step does not
run — its output is your text ("given by hand" in the trace) — and the steps
after it work from it: the editor edits your draft, the cover and cards are
drawn from it — whatever the steps before it do (it is not skipped when one of
them fails, nor by its `when`). Any agent step can be given (only for a new run;
a re-run takes `--edit`); the text is saved with the run's progress, so
`--resume` and the dashboard's Retry give it again (to steps the workflow still
has as agent steps; any other is named in a warning and runs). A re-run of steps
before a given one keeps its text — only a step named in `--rerun` is the
model's to write again. The dashboard's run form has **Start from your own text** (pick the
step, paste the text), and `forge mcp serve` takes `given: { step: text }`.

**Running a step again.** A finished run whose cover or edit you want redone does
not have to start over. On its trace page, each step's header has **Run <step>
again…** with an optional note ("a darker background", "shorter") — also offered
next to each Final output whose step was an agent run; it starts a
new run in which that step and the steps that depend on it run again, while
every other step's result — its text and its images — is taken from this run's
trace, without a model call. The note is added to that step's prompt for this
run only (`Note for this run: …`); the dashboard's form also takes a model and
an effort for that step, for this run only (`--node-model` / `--node-effort`
in a terminal), so one step can be tried on another model and the two runs
compared. The new trace says what it is a re-run of,
which steps were asked for and how many notes it carries; a re-run can itself be
re-run. From a terminal:

```bash
forge workflow run promote "Spring launch" --rerun cover-spec --note cover-spec='a darker background'
forge workflow run promote --trace trace_… --rerun review     # a specific run; its task is used
```

`--rerun` takes the newest finished run of that workflow and task (`--trace`
picks one); it refuses a run that has not finished (that is what `--resume` is
for), and refuses while another run of the task stopped part-way with its
progress saved (finish that one first: a re-run would replace its progress).
`--note step=text` also works on a plain run; notes are saved with a run's
progress, so **Retry unfinished steps** / `--resume` adds them again. A re-run
keeps the model settings its run started with, those set for that run only
included (set others with `--node-model` / `--node-effort`; to go back to an
agent's own model, name it); a model or effort for a step that does not run
again (reused, edited or given) is refused, as a note for it is. A re-run
saves its progress like any run, and copies the reused images
into its own trace; render and attach steps are reused like the others, and so
are steps reused before (a re-run of a re-run). A step whose output an older
trace does not have runs again.
API: `POST /api/workflows/<name>/runs` with `{"rerun": {"trace": "<id>",
"steps": ["review"]}, "notes": {"review": "…"}}` (the task comes from the trace).
A read-only dashboard shows the command instead of the button. Over MCP
(`forge mcp serve`), `run_workflow` takes `rerun_steps` and `notes` the same way,
and `trace` for the run to start from (default: the newest finished one — start
from an earlier run to leave behind settings set for a later one).

**Comparing two runs.** A finished run's Final outputs card has **Compare
with…**: other runs of the same workflow, the run it re-ran first. The compare
page (`#/compare?a=<trace>&b=<trace>`, A the earlier run) shows how each run
ended, its cost and time, the steps whose model or effort differ (when both
runs recorded them), and each declared output side by side: text with what B
added marked and what it removed struck through on A's side (by line, then by
word or CJK character), images next to each other, and an output a re-run took
over from the other run labelled as reused; images that are the same files
byte for byte (a re-run of a re-run copies them under new names) count as the
same. Nothing is run or written. In a terminal: `forge trace latest --compare
rerun` (the newest run against the run it re-ran), `forge trace <id> --compare
latest` (against the newest other run of that workflow) or `forge trace <id>
--compare <id>` — text as a line difference with two lines around each change
(at most 400 printed per output), `--json` for scripts. A long text with few
changes is still told apart line by line; when more than 2,000 lines differ
between the first and the last change of a long text, that part shows as
removed and added whole.

A step that failed with a **temporary error on the model API's side** is marked
so (`errorCode: "backend_transient"` in the node result, "temporary API error"
in the dashboard). Agent CLIs report these: Claude Code's `API Error: The
response stream was malformed and no response was produced. Try again.`,
overload (529), 5xx server errors, dropped connections, rate limits. Running the
step again usually works, so resume rather than start over. Usage or quota
limits and login problems are not marked transient: they last until something
changes. Every attempt that reached the API is billed in the ledger, the failed
one included.

Rules: node ids and workflow names match `[A-Za-z0-9_-]`; `deps` must exist and
form no cycle; `{{task}}` and `{{<dep id>}}` are substituted (unknown
placeholders are left as-is); `when` supports `contains` / `notContains` on one
dependency's output; a failed node marks its dependents `skipped`. Without a
`prompt`, a node receives the task followed by each dependency's output.

### Model settings for one run

Each step runs with its agent's `model` and `effort` (`.forge/agents/*.md`, or
the workspace default model). A run can change them for some steps without
touching any file:

- **Dashboard** (`forge dashboard --allow-runs`): a workflow's run form has a
  collapsed **Model settings** section listing every agent step with its
  agent's model and effort, where the model goes (Anthropic API, Claude Code,
  Codex CLI, Gemini CLI, OpenAI API, offline) and what each effort level is
  sent as there. Type another model (suggestions come from forge's model table,
  routed the ways forge runs them: `claude-opus-5-5`, `claude-code:opus`,
  `codex:gpt-5.5`, `openai:gpt-5.5`, `gemini:gemini-3.1-pro`) or pick an effort;
  empty fields keep the agent's. A model forge's table lists is marked **known
  model**; any other is **unverified** — only the backend can tell whether it
  exists, and whether your account can use a model is never checked.
- **CLI**: `forge workflow run build "add caching" --node-model implement=codex:gpt-5.5
  --node-effort implement=max` (repeatable). `forge workflow show build` lists
  each step's model and effort.
- **API**: `POST /api/workflows/<name>/runs` with `{"task": …, "settings":
  {"implement": {"model": "codex:gpt-5.5", "effort": "max"}}}`; the 202 answer
  lists the settings each step runs with.

What can never work is refused before anything runs (400 / exit 1, naming the
step): a step that does not exist or renders an image, an effort level that is
not one of `low medium high xhigh max`, a model the backend does not run
(`claude-opus-5-5` reaching Codex, which would quietly run its own default
instead), or an effort set for a backend that would not send it (Gemini CLI,
Claude Haiku 4.5). An unusual id written for a CLI on purpose
(`codex:my-local-model`) is passed on with a warning. Whatever the backend
rejects at run time (a model your account lacks, a level the model does not
offer) fails that step with the backend's message, like any other failure.

**What each effort level is sent as** — the same mapping the adapters use, so
the form and the trace never claim more than was sent:

| Backend | low | medium | high | xhigh | max |
| --- | --- | --- | --- | --- | --- |
| Anthropic API | low | medium | high | xhigh | max (models without the parameter, e.g. Claude Haiku 4.5: none) |
| Claude Code (`--effort`) | low | medium | high | xhigh | max |
| Codex CLI (`model_reasoning_effort`) | low | medium | high | xhigh | max (levels depend on the model: one it lacks fails the step) |
| OpenAI API (`reasoning_effort`, reasoning models) | low | medium | high | **high** | **high** |
| Gemini CLI | none | none | none | none | none |

**In the trace**: `workflow.start` lists each step's model and effort (`overridden`
names what was set for this run, `saved` marks a resume); `run.start` and each
`model.request` carry the effort asked for; each `model.response` carries
`effortSent` (the value sent, or `null` when nothing was) and `reportedModel`
(the model the backend reports, when it does). The trace page shows them on each
run: `effort max · sent`, `effort max → sent as high`, `effort max (not sent)`,
`reported: …`, and **set for this run**. Traces from before have none of these
fields and look as they did.

**Resume**: the checkpoint keeps the settings every step started with, and a
resumed run (dashboard "Retry unfinished steps", `--resume`) goes on with them,
so an agent file edited since cannot quietly change the steps still to run;
settings given with the resume apply on top. A checkpoint written before this
existed has no settings: the agents' current ones are used.

### Final outputs: what the workflow is for

A workflow can name the results it exists to produce. They are shown first —
the **Final outputs** card right below the summary of the run's trace page —
instead of in collapsed `Output` sections inside each step:

```yaml
outputs:
  - node: review              # its text output (type: text is the default)
    label: Final post
  - node: cover               # the image(s) it made
    type: image
    label: Cover
  - node: figure              # an agent step that writes an image file itself
    type: image
    file: out/figure.svg      # .svg or .png, relative to the workspace
  - draft                     # short form: { node: draft }
```

- **Order.** Outputs are listed in the order declared, never in the order steps
  finished: parallel steps cannot reorder them.
- **Text** is shown open, with **Copy text**; a very long one is clamped until
  **Show all**.
- **Images** get a preview, **Download SVG**/**Download PNG** for an SVG (the PNG
  is drawn by your browser at the image's size, with your system's fonts) and
  **Download PNG** for a PNG.
- **Download all (.zip)** puts everything the card shows in one archive, in the
  declared order: each text as `01 <label>.txt` (a stand-in marked
  `(partial)`), each image as it is, an SVG also as the PNG the browser draws,
  and `outputs.txt` listing what each file is, which entries are partial or
  missing and why, and files an attach step could not take in. Made in the
  browser from what the card shows; nothing is sent anywhere.
- **Each output says which step made it** and links to it: the step's run
  section, or its event for a step without a model run (a render step).
- **A failed step's output is not lost.** When a declared step fails (or is
  skipped because a step before it failed), the results it was given stand in,
  marked **Partial** with the reason: if `review` fails, the `draft` shows,
  labelled as the draft and not the final version. Stand-ins are the step's
  `deps` unless you set `fallback: [node, …]` (or `fallback: []` for none); a
  stand-in that is itself a declared output is not shown twice. With nothing to
  stand in, the output shows as **Not produced** with the reason.
- **A step skipped by its `when` condition** was not this run's path: its output
  is left out, not marked missing.
- While the run is going, outputs whose step has not finished show as
  **Pending**.
- A trace without declared outputs (older traces, workflows without `outputs:`)
  looks as before.
- **From the Runs list.** A run of a workflow that declares outputs has a row of
  its own — the workflow's name and task, its steps' totals, the status of the
  first step that did not end ok — with its steps nested under it in the order
  they ran. The row's **Final outputs** link opens the trace on this card and
  moves focus to it (read-only dashboards and the keyboard included; the link is
  `#/trace/<id>?section=outputs`). Each step keeps its own link to its run
  section. Filtering by the workflow's name or task lists its steps too; agent
  runs and traces recorded before outputs existed keep their rows.

`forge workflow run` prints the text outputs on stdout (partial stand-ins too,
each flagged on stderr: `Final post (review): partial — review failed: …`) and
where each image is on stderr (`Cover (cover): .forge/artifacts/<trace>/cover.svg
(1080×1440)`); `--json` adds `outputs` (status `final` / `partial` / `missing`,
`from`, `text`, `artifacts`). The run's `output` field keeps only the final text
outputs, joined. `forge workflow show` lists the outputs; `forge mcp serve`'s
`run_workflow` answers with a heading per output and the images' full paths.
For a run that is over, `forge trace <id|latest> --outputs` prints them the
same way (`latest`: the newest run that declares outputs; `--json` for the
resolved list), and `--save <dir>` writes them into a folder laid out like the
dashboard's Download all — `01 <label>.txt`, the images, `outputs.txt` — without
overwriting anything unless `--force` (`--png` adds a PNG of each SVG, drawn by
a local Chrome, Chromium or Edge: see "PNG files from the command line").

An agent step's `file:` image is checked when the step ends: it must exist inside
the workspace (no symlinks out, no secrets files), be the PNG or SVG its name
says, at most 16 MB, and be written during the step — a file older than the step
fails it (with `retries`, the step runs again).

### Attach steps: images the workspace already has

A launch packet often needs images that exist already — README screenshots, an
exported diagram. An `attach:` step hands them over with the run, in the order
listed, without a model call and without giving any agent write access:

```yaml
  - id: screenshots
    attach: [docs/screenshot-trace.png, docs/flow.svg]
outputs:
  - { node: review, label: Final post }
  - { node: cover, type: image, label: Cover }
  - { node: screenshots, type: image, label: Screenshots }
```

Each file is copied into the trace's `.forge/artifacts/<trace>/` as
`<node>-<n>-<name>`, so the run keeps the version it took even if the file
changes later. The checks are the ones for an agent's `file:` output — inside
the workspace (no symlinks out, no secrets files), a PNG or SVG by its content,
at most 16 MB — except freshness: an attached file may be as old as it likes
(an agent's `file:` output must still be written during its step). A file that
cannot be taken in is named with the reason (`Not attached: docs/flow.svg — no
such file`) and the others still go through; only when none can is the step a
failure. Up to 20 files per step; paths are relative `.png` / `.svg` paths.

### Render steps: a cover image without a model call

```yaml
  - id: cover-spec
    agent: designer         # answers with JSON: {"title", "subtitle", "kicker", "footer", "theme", "accent"?}
    deps: [draft]
    prompt: "Plan the cover of this post:\n{{draft}}"
  - id: cover
    deps: [cover-spec]
    render:
      template: cover       # the built-in cover template (cards: see below)
      from: cover-spec      # a dep whose output holds a JSON object of fields
      fields:               # optional, over `from`; {{task}} and {{<dep>}} work
        footer: "@my-shop"
      size: 1080x1440       # default 1080x1440 (3:4); each side 200–4096 px
```

The cover is an SVG: the title (large, bold), a short accent bar, the subtitle,
an optional `kicker` label in a pill above the title and a `footer` line, on one
of five themes (`warm` — the default —, `cool`, `mint`, `dark`, `mono`). A brand
colour goes in `accent` (`"#FF2442"`, quoted — YAML reads `#` as a comment): the
pill, the bar, the dots and the background circles take it, and the pill's text
turns near-black when white would not read on it (yellows, pastels). Only
`#RRGGBB` / `#RGB` is taken; anything else from a step's JSON is ignored. A
brand logo goes in `logo: assets/logo.svg` — a PNG or SVG of the workspace, at
most 256 KB, read by the rules of `attach:` (inside the workspace, no secrets
files, the kind of image its extension says) and embedded in the image: top
right on a cover, bottom right on each card. It is named in the workflow file
only: never a template, never taken from a step's output or JSON. The file is
checked before the run starts any step: a wrong path (or a file too large) ends
the run there, with the reason, before the agent steps spend anything. Text is
wrapped and sized to fit: CJK text breaks between words (Node's ICU
dictionaries), closing punctuation never starts a line, lines are balanced, and
a title never ends in a lone character when that can be helped: the break before
it moves back a word (`跨模型任务，/每一步都/查得清`, not `…/每一步都查得/清`), else
a size up to 15% smaller is used; a line break you wrote yourself is kept. A
title too long even at the smallest size is cut with `…`. The JSON may be the whole answer, a fenced
```` ```json ```` block, or embedded in prose; unknown keys are ignored, an
unknown theme falls back to `warm`, and no JSON or no `title` fails the step
(its stand-in — the designer's answer — then shows as partial).

Honest limits: text widths are estimated (no font metrics), so the layout leaves
margin rather than filling the line exactly; the SVG names common system fonts
(PingFang SC, Noto Sans CJK, Microsoft YaHei, Helvetica, Arial), so how it looks
depends on the fonts of the machine that draws it — the PNG download uses the
viewer's. There is no image-generation model integration yet: an agent that
creates images (an MCP image tool, a plotting script) can hand them over with
`file:` today.

`forge init --template promo` adds the use case this was built for: a
`promote` workflow (copywriter → editor, and designer → cover) whose final
outputs are the edited post and its cover, and an eval suite, `promote-check`,
that fails a run whose post or cover is a stand-in or whose post is longer than
the platform allows (`maxChars` on the Final post; set your platform's limit).

### Render steps: text cards after the cover

The images after the cover of an image-and-text post (Xiaohongshu, an Instagram
carousel) are often the post's points, a few per image. `template: cards` makes
them from a step's text, again without a model call:

```yaml
  - id: cards
    deps: [review]
    render:
      template: cards
      from: review          # its text: bullet / numbered lines, else paragraphs
      fields:               # optional; {{task}} and {{<dep>}} work
        title: "{{task}}"   # on every card (a JSON card's own title wins)
        kicker: 开源         # in the page pill: "开源 · 2 / 5"
        footer: "@my-shop"
        theme: warm         # warm, cool, mint, dark, mono
        accent: "#FF2442"   # optional brand colour, as for the cover
        logo: assets/logo.svg  # optional, as for the cover
        # body: "{{review}}"  # the text, instead of from
      size: 1080x1440
outputs:
  - { node: cards, type: image, label: Cards }
```

Each card is an SVG saved as `cards-1.svg`, `cards-2.svg`, … in order: a page
pill (`kicker · 2 / 5`), the title, an accent bar and the points as a list, at the
largest size (5.8% of the short side down to 3.4%) at which they all fit. The text
is split into points — bullet and numbered lines (`-`, `*`, `•`, `1.`, `2)`, `①`,
and the emoji posts use as bullets: `✅`, `👉`, `📌`, `1️⃣`…) when there are two
or more, each with the indented lines under it (a wrapped line, or the
explanation under a `**bold title**` bullet: "Title: explanation"), else
paragraphs, and a single paragraph into sentences (a `.` inside `1.5` does not
end one); headings, rules, code fences, `**emphasis**` marks and lines of
hashtags only are dropped, and so is text between the bullets that is not
indented under one. Points are packed in order, at most five
a card and spread evenly (six points make 3 + 3, not 5 + 1); a point too long
for a card of its own is split at its sentences. At most 18 cards: what does not
fit is left out, and the step's output says how many points were.

A step can also choose the cards itself with JSON (whole answer, fenced or in
prose): `{"title", "kicker", "footer", "theme", "accent", "cards": [{"title"?, "points":
[…]} or {"body": "…"}]}`, or one card's `{"points": […]}`. Those cards are kept
as written, up to 12 points a card; one whose points do not fit even at the
smallest size is cut with `…` where the room ends, and the step's output names it
(`cards 3 cut to fit`) along with the points left out past 18 cards or 12 points.
Cards are drawn one at a time, so stopping the run (or its timeout) ends the
step between two cards.
Fields from `fields:` win over the JSON's. An answer that is just a JSON object
with none of `cards`, `points` or `body` (a cover spec, say) fails the step, as
does text with no points. The same limits as the cover apply: widths are estimated, fonts are the
viewer's.

### Trying a look without a run: `forge render`

The same templates are a command of their own, so a cover or a set of cards can
be tried — or made from text you already have — without running a workflow or
calling a model:

```bash
forge render cover --title "春季新品上线" --subtitle "限时 8 折" --kicker 新品 --accent "#FF2442"
forge render cards --text post.md --title "5 个小技巧" --theme mint --out cards/
forge render cards --spec answer.json      # a step's JSON answer: {"cards": [...]} and its fields
forge render cover --title "新品" --logo assets/logo.png
```

Files are written as `cover.svg` or `cards-1.svg`, `cards-2.svg`, … in `--out`
(default: the current folder); an existing file is not replaced without
`--force`, which also removes the `cards-N.svg` (and `cards-N.png`) an earlier
drawing with more cards left there. Flags win over a `--spec`'s fields; `--json` prints what was written.
`--png` writes `cover.png` / `cards-1.png` … next to them, drawn by a local
Chrome, Chromium or Edge (all drawn before anything is written, so a failure
leaves the folder as it was); without it, a PNG an earlier `--png` drawing left
next to a redrawn SVG is pointed out.

The dashboard has the same as a page, **Covers & cards** (`#/render`, linked from
the Workflows card on the Agents page): paste the post, pick the template, theme,
brand colour, a logo file and the size, and the preview redraws as you type; each image downloads
as PNG or SVG, and several cards as one .zip (SVG + PNG of each). Nothing is
saved and no model is called, so it works on a read-only dashboard too; what was
typed stays in that browser (local storage) for the next visit. A text output on
a run's Final outputs card has **Make cards**: it opens this page with that text.
**Use this look in a workflow or a terminal** shows the look as a render step to
paste under `nodes:` (size, kicker, footer, theme, brand colour, logo; a cover's
title and subtitle are left to the step it draws from) and as a `forge render`
command, each with a Copy button.

### Where the files are

Images live with their trace in `.forge/artifacts/<traceId>/` (render steps save
`<node>.svg`, or `<node>-1.svg`, `<node>-2.svg`, … for cards; collected files are
named `<node>-<file name>`). It is runtime data:
`forge init` lists it in `.forge/.gitignore` (add `artifacts/` there in a
workspace made before). A resumed run
copies the images of the steps it reuses into its own trace's folder, so each
trace stays complete; a reused step whose image is gone runs again. `forge prune
--older-than 30d` deletes a pruned trace's images with it. The dashboard serves
them read-only at `/api/artifacts/<traceId>/<file>` (regular files under
`.forge/artifacts` only, PNG/SVG content checked, `nosniff`, and SVGs under a
`sandbox` content security policy so one opened on its own runs no script);
`?download` sends them as attachments.

In TypeScript, a function node can return `{ output, artifacts }` and save files
with `ctx.artifacts.save(name, data)`; pass `artifacts: fileArtifactStore({ root,
forgeDir })` to `Workflow.run`, and `outputs` to the `Workflow` constructor.

### Recipe: a week of posts

The pieces above, end to end, with the promo template (`forge init --template
promo`):

```bash
cat > week.txt <<'TASKS'
# one post per line
春季新品上线：限时 8 折
预算超了自动停：再也不怕半夜烧钱
TASKS
forge render cover --title "春季新品上线" --accent "#FF2442" --png  # try the look first: no run, no model call
forge workflow run promote --tasks week.txt --save posts --png      # a run per line; posts/01 …/ holds each post, cover and PNG
forge workflow run promote --resume --save '/full/path/posts/02 …' --force -- '<that task>'
                                                                     # only if a run stopped part-way: the summary prints this line
forge trace latest --compare rerun                                   # after re-running one step (--rerun review --note …)
```

The texts are ready to copy from `posts/NN …/01 Final post.txt`, the images to
upload as PNG (drawn by your Chrome; the dashboard's Download all does the same
without one). To try one step on another model, re-run it from the dashboard
("Run review again…" takes a model and an effort) or with `--rerun review
--node-model review=<model>`, then compare the two runs side by side
(`#/compare` or `forge trace <id> --compare rerun`). `forge eval run
promote-check` holds the posts to the template's checks (final outputs, length).

## 3. Library patterns (TypeScript)

```ts
import {
  AgentRuntime, AnthropicProvider, defineAgent,
  runPipeline, runParallel, runSupervisor, runWithHandoffs, runEvaluatorLoop, Workflow,
} from "agent-forge";

const runtime = new AgentRuntime({ provider: new AnthropicProvider() });
const writer = defineAgent({ name: "writer", instructions: "Write clearly." });
const critic = defineAgent({ name: "critic", instructions: "Reply PASS or give concrete fixes." });

await runPipeline(runtime, [{ agent: researcher }, { agent: writer, prompt: (prev) => `Write up:\n${prev}` }], "topic");
await runParallel(runtime, [{ agent: a, task: "…" }, { agent: b, task: "…" }], { aggregator: writer });
await runSupervisor(runtime, lead, [researcher, coder], "task");           // delegate tool
await runWithHandoffs(runtime, [triage, billing, support], "triage", "…"); // transfer_to_<agent>
await runEvaluatorLoop(runtime, writer, critic, "Draft the release notes", { maxRounds: 3 });
```

Every pattern returns `totalCostUsd`, `totalUsage`, `modelCalls` and `traceId`
for the whole job, sub-agents included.

| Pattern | Use when | Notes |
|---------|----------|-------|
| `runPipeline` | fixed sequence of transformations | stops at the first failed step |
| `runParallel` | independent sub-tasks | optional aggregator agent merges results |
| `runSupervisor` / `delegateTool` | open-ended work with exploration | workers get fresh, isolated contexts |
| `runWithHandoffs` | routing a conversation to specialists | history carries over; `maxHandoffs` stops ping-pong |
| `runEvaluatorLoop` | quality bar matters more than latency | stops on `PASS` or after `maxRounds` |
| `Workflow` | known dependency graph | concurrency limit, retries, conditions, function nodes, declared final outputs |
