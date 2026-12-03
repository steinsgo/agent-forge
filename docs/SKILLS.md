# Writing skills for agent-forge

A **skill** is a folder that teaches an agent how to do one kind of task. agent-forge
uses the Anthropic Agent Skills format, so skills written for Claude Code or the
Claude API work here unchanged.

```
my-skill/
  SKILL.md              # required: YAML frontmatter + instructions
  references/*.md       # optional: long material, loaded only when needed
  scripts/*             # optional: helper scripts the instructions mention
  assets/*              # optional: templates, examples
```

## Progressive disclosure — why skills are cheap

| Level | What | When it costs tokens |
|-------|------|----------------------|
| L1 | `- name: description` line in the system prompt | every model call |
| L2 | the SKILL.md body, returned by the `load_skill` tool | once, when the agent decides it needs the skill |
| L3 | files under the skill folder, via `read_skill_resource` | only for the files the body points to |

With 100 skills installed, a task that needs one skill sends ~4.5k tokens of
skill index instead of ~71k tokens of inlined bodies (see `docs/BENCHMARKS.md`).
A repeated `load_skill` for the same skill in the same run returns a short
reminder instead of the body again; `load_skill {name, reload: true}` forces a
resend (useful after context compaction cleared the earlier copy).

L3 resources are the skill folder's files, except dotfiles, `node_modules` and
well-known secrets files (`.env`, private keys, credential files … — the same
deny list as forge's file tools): those are never listed or read, also not
through a symlink. Project skills must really live inside the workspace:
a project skill folder (or `.forge/skills` itself) that is a symlink leading
outside it, to the workspace root, or above it (e.g. `.forge/skills/x -> ../..`,
which would make the whole workspace that skill's resources) is not loaded and
is reported as a skill error. Keep skills you share between projects in
`~/.forge/skills` (user skills, which may link anywhere).

## SKILL.md

```markdown
---
name: invoice-extraction            # required: lowercase letters, digits, hyphens; ≤ 64 chars
description: Extract invoice fields (number, dates, totals, line items) from PDFs or text into JSON. Use when the user asks to read, parse or reconcile invoices.
tags: [finance, extraction]         # optional (agent-forge): improves search_skills ranking
version: "1.2"                      # optional
license: MIT                        # optional
allowed-tools: read_file            # optional, informational
---
# Invoice extraction

1. …step-by-step instructions…
2. For the full field list see `references/fields.md`.
```

**Compatibility check (2026-12-03):** all 20 skills of the public
`anthropics/skills` repository parse, install with `forge skills add` and load;
the validator flags one whose description exceeds the spec's 1024-character limit
(reported, still installable). The rules follow the Agent Skills specification
(agentskills.io).

Rules checked by `forge skills validate`:

| Code | Level | Rule |
|------|-------|------|
| `name-missing` / `name-format` / `name-too-long` | error | required, `^[a-z0-9]+(-[a-z0-9]+)*$`, ≤ 64 chars |
| `name-mismatch` | warning | `name` should equal the folder name |
| `name-reserved` | warning | avoid "anthropic"/"claude" in names |
| `description-missing` / `-too-long` | error | required, ≤ 1024 chars |
| `description-too-short` | warning | < 20 chars rarely says *when* to use the skill |
| `body-empty` | warning | instructions are the point of a skill |
| `body-too-long` | warning | > 5000 tokens — move detail into `references/` |
| `broken-link` | warning | relative links in the body must point to files in the folder |
| `body-too-many-lines` | warning | the spec recommends keeping SKILL.md under 500 lines |
| `compatibility-invalid` | error | optional `compatibility` must be 1–500 characters |
| `load` | error | the folder did not load at all (no YAML front matter, unreadable, or a link leading outside the workspace); named by its path, e.g. `.forge/skills/x` |
| `parse` | error | `forge skills validate <folder>`: its SKILL.md could not be read or parsed |

`--json` prints one object per issue: `{ "skill", "level", "code", "message" }`.

`forge skills add` only refuses skills that cannot be loaded (parse errors, missing
or invalid name, missing description); other violations are reported as warnings.

## Writing good descriptions

The description is the only thing the model sees until it loads the skill, so it
decides whether the skill gets used at all.

- Say **what** it does and **when** to use it ("Use when the user asks to…").
- Use the words users actually type (file types, tool names, task verbs).
  Ranking (`search_skills`, index truncation) is lexical BM25 with light
  stemming and CJK bigrams.
- Keep it to one or two sentences; every description is paid for on every call.

## Where skills live (precedence)

| Root | Precedence | Notes |
|------|------------|-------|
| added in code (`registry.add`) | 100 | wins every tie |
| `.forge/skills/<name>/` | 30 | project skills — commit them |
| `~/.forge/skills/<name>/` | 20 | personal skills across projects |
| bundled `skills/` | 10 | shipped with agent-forge |

A higher-precedence skill with the same name shadows the lower one.

## CLI

```bash
forge skills list                 # catalog with L1/L2/L3 token cost per skill
forge skills show code-review     # what load_skill returns (L2)
forge skills new deploy-checklist --description "…"   # scaffold in .forge/skills
forge skills validate             # all skills; or: forge skills validate path/to/skill
forge skills disable meeting-notes  # persisted in .forge/skills.state.json
forge skills add ./path/to/skills   # copy validated skills into .forge/skills
forge skills add https://github.com/org/skills --only pdf,xlsx   # shallow git clone
forge skills remove pdf             # project skills only (others: disable)
```

## Using skills from code

```ts
import { AgentRuntime, defineAgent, openWorkspaceSkills, skillsPlugin } from "agent-forge";

const skills = await openWorkspaceSkills(process.cwd());
const agent = defineAgent({
  name: "writer",
  instructions: "You write release notes.",
  plugins: [skillsPlugin(skills, { include: ["commit-*", "research-report"], maxIndexTokens: 1500 })],
});
```

`skillsPlugin` options: `mode` (`"progressive"` default, or `"eager"`),
`autoPreload` (preload the single clearly-best-matching skill and skip the
`load_skill` round trip — one model call fewer in `docs/BENCHMARKS.md`),
`include`/`exclude` (globs), `preload` (bodies to put in the system prompt up
front), `maxIndexTokens` (keep only the most task-relevant index lines and add a
`search_skills` hint).

## Making sure a skill gets used

With progressive disclosure the agent decides itself whether to call
`load_skill` — and for a task it believes it can do anyway, it often doesn't.
`preloadSkills` in an agent definition takes that decision away:

```markdown
---
name: writer
skills: true
preloadSkills: auto   # or a list: [commit-message]
---
```

`auto` puts the single skill that clearly matches the task (BM25 over name,
description and tags: score ≥ 1.5 and ≥ 1.5× the runner-up) into the system
prompt up front, as if it had been loaded; tasks no skill clearly covers
preload nothing, and the index and `load_skill` stay for the rest. In a
conversation (`forge chat`, multi-turn eval cases) a preloaded skill stays for
the following messages — "make it shorter" still gets the commit-message
skill, and the system prompt (and its cache) stays the same. A list
always preloads those skills (they must be among the agent's `skills`).
Preloads count as loads in `forge skills usage`. `forge eval run <suite>
--skills on,preload` measures whether preloading changes your results.

Live check (2026-12-04 JST, Claude Code 2.1.335, haiku, the bundled
`commit-message` skill, "Write the commit message for this change: … Reply with
the commit message only.", 2 runs per variant, small samples):

| variant | load_skill called | Conventional Commits format | answer in a code fence | prompt |
|---|---|---|---|---|
| skills off | — | 0/2 | 2/2 | — |
| skills on | 0/4 | 3/4 | 3/4 | +526 index tokens (est.) |
| skills preload | (preloaded 2/2) | 2/2 | 1/2 | +526 index +345 skill tokens (est.) |

The agent never loaded the skill although its instructions say to; the format
still came through most of the time because the index line itself says
"Conventional Commits style". Write descriptions that carry the essentials, and
preload skills whose body matters (the code fences are the model's habit — the
skill does not mention them).

## Which skills are actually used

Every enabled skill puts its one-line index entry (L1) into every prompt, used
or not. `forge skills usage [--days 30]` reads the `skill.load` events of the
traces written in that window and lists, per skill, how often its body was
loaded, how many of its files were read, the tokens that put into prompts, in
how many traces and when it was last used. Enabled skills that were never
loaded come last, with the index tokens they cost on every model call:

```
$ forge skills usage
skill              enabled  L1 index  loads  files read  tokens loaded  traces  last used
pdf                yes            38      2           1            240       2  2026-12-03 00:00
commit-message     yes            31      1           0             60       1  2026-12-02 00:00
never-used         yes            27      0           0              0       0  never

3 trace(s) in the last 30 days.
1 enabled skill(s) were never loaded; their index lines add ~27 tokens (est.) to every model call. ...
```

The dashboard's Skills page shows the same in a "Used (30d)" column. Loads by
the auto-preload count, as do loads through the tool bridge from CLI agents;
a CLI agent reading a `SKILL.md` with its own file tools is not seen.

## Does a skill help?

Run an eval suite with and without skills and compare pass rate and tokens:
`forge eval run <suite> --skills on,off` (see [EVALS.md](EVALS.md)). The run
without skills has no index in the prompt and no `load_skill` tool, for every
agent of the workspace, so the difference is what the skills add — answers that
pass only with the skill, and the tokens the index and the loaded bodies cost.
Add `preload` (`--skills on,off,preload`) to see what changes when the matching
skill is in the prompt from the start.

