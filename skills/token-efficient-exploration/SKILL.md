---
name: token-efficient-exploration
description: Explore an unfamiliar codebase or document set while spending as few context tokens as possible (search before reading, read line ranges, delegate broad sweeps, summarize as you go). Use at the start of any task that needs understanding a large repository or many files.
tags: [context, tokens, exploration, agents]
version: "1.0"
---
# Token-efficient exploration

Every token you read stays in your context for the rest of the task and is paid
for on every later turn. Read deliberately.

## Rules of thumb
1. **Map before you read.** `list_files` with a small depth, then `search_text` for
   the identifiers, error strings or routes in the task. Read files only after a
   search tells you where to look.
2. **Read ranges, not files.** Use `read_file` with `start_line`/`end_line` around
   search hits (±30 lines). Expand only if needed.
3. **Never re-read.** If you already read a region, rely on your notes; earlier tool
   results may have been cleared from context to save space, and the placeholder
   tells you what was there.
4. **Delegate wide sweeps.** When the question requires reading many files ("where
   is X used across the repo?"), delegate it to a worker agent with a precise
   question; only its short answer enters your context.
5. **Keep running notes.** After each discovery write a one-line note (in your reply
   or with `remember` for durable facts) so you do not need the raw output again.
6. **Stop when you can answer.** Exploration has diminishing returns; answer with
   what you know and state the remaining uncertainty.

## Budget heuristics
| Situation | Typical cost | Prefer |
|-----------|--------------|--------|
| Whole 2,000-line file | ~20k tokens | search + 60-line ranges (~1k) |
| Directory listing depth 6 | ~5k tokens | depth 1–2 (~300) |
| 30-file sweep in main context | ~100k tokens | delegate (~1k returned) |
