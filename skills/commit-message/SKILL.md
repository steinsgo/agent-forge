---
name: commit-message
description: Write clear git commit messages (Conventional Commits style) from a diff or a description of changes. Use when asked to write, improve or check a commit message or PR title.
tags: [git, writing]
version: "1.0"
---
# Commit messages

Format:

```
<type>(<optional scope>): <imperative summary, ≤ 72 chars, no trailing period>

<body: why the change was needed and what it does, wrapped at 72 columns.
Mention user-visible behaviour changes and anything reviewers must know.>

<footer: BREAKING CHANGE: …, Refs: #123, Co-authored-by: …>
```

Types: `feat` (new capability), `fix` (bug fix), `perf`, `refactor` (no behaviour
change), `docs`, `test`, `build`, `ci`, `chore`, `revert`.

Rules:
1. Summary in the imperative mood: "add", "fix", "remove" — not "added"/"fixes".
2. One logical change per commit; if the diff mixes concerns, suggest splitting it
   and propose one message per part.
3. The body explains *why*; the diff already shows *what*.
4. Call out breaking changes with a `BREAKING CHANGE:` footer and a `!` after the
   type (`feat!: …`).
5. Never include secrets, internal hostnames or customer data.

Examples:

```
fix(ledger): count cache writes at the 1h TTL price when requested

Cost reports undercounted runs that used 1-hour prompt caching because
writes were always priced at the 5-minute rate.
```

```
feat(skills)!: load skill bodies on demand instead of at startup

BREAKING CHANGE: skills are no longer inlined into the system prompt;
agents must call load_skill. Saves ~90% of skill tokens per run.
```
