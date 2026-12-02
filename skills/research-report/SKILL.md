---
name: research-report
description: Produce a structured, well-sourced research report or comparison (technologies, vendors, papers, options) with explicit evidence and confidence levels. Use when asked to research, compare, evaluate or summarize a topic for a decision.
tags: [research, writing, analysis]
version: "1.0"
---
# Research report

## Method
1. Restate the decision or question the report must answer, and the audience.
2. List the 3–7 criteria that matter for that decision before collecting facts.
3. Gather evidence per criterion. Prefer primary sources (official docs, papers,
   changelogs, benchmarks with methodology) over blog summaries. Record where each
   fact came from.
4. Separate facts from inference. Mark every claim with a confidence level:
   **high** (primary source, verified), **medium** (reputable secondary source),
   **low** (single unverified source or your inference).
5. Write the report with `references/template.md`. Lead with the answer.

## Quality bar
- Every comparison table cell is backed by a source or marked "unknown".
- Numbers carry units, dates and context ("p95 latency 120 ms on 8 vCPU, 2026-05").
- Disagreements between sources are shown, not averaged away.
- The recommendation states its assumptions and what would change it.
- Keep it short: the executive summary fits on one screen.

## When delegating
If sub-agents gather evidence, give each one a single criterion or source set and
ask for findings with sources only — synthesis happens in one place.
