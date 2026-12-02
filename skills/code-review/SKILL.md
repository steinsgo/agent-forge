---
name: code-review
description: Review a code change (diff, PR or set of files) for correctness bugs, security problems and maintainability issues, and report prioritized, actionable findings. Use when asked to review, audit or sanity-check code changes.
tags: [code, review, quality]
version: "1.0"
---
# Code review

Goal: find the problems that matter, prove each one, and say exactly how to fix it.
Do not pad the review with style nits when there are real bugs.

## Procedure

1. **Scope** — identify what changed (diff, files, commit range). Read the change in
   full before commenting; read surrounding code only where a finding depends on it.
2. **Understand intent** — one sentence: what is this change trying to do? If the
   intent is unclear, say so first; many "bugs" are intent mismatches.
3. **Hunt by category**, in this order (stop to verify each candidate):
   - Correctness: wrong conditions, off-by-one, null/undefined paths, error handling
     that swallows failures, async races, resource leaks, broken invariants.
   - Security: injection (SQL/shell/HTML), path traversal, secrets in code or logs,
     missing authz checks, unsafe deserialization, SSRF.
   - Data & API contracts: schema changes without migrations, breaking public APIs,
     timezone/encoding assumptions.
   - Tests: is the new behaviour tested? Do tests assert the right thing?
   - Maintainability: duplication, misleading names, dead code (lowest priority).
4. **Verify** — for every finding, name the concrete input or state that triggers it.
   If you cannot construct one, downgrade it to a question or drop it.
5. **Report** using the format below. See `references/checklist.md` for the full
   per-language checklist when the change is large or security-sensitive.

## Report format

```
## Summary
<one paragraph: what the change does, overall risk: low / medium / high>

## Findings
1. [severity: critical|major|minor] path/to/file.ts:42 — <what is wrong>
   Trigger: <input/state that breaks it>
   Fix: <specific change>

## Questions
- <things that may be intentional>
```

Severity guide: **critical** = data loss, security hole, crash in a common path;
**major** = wrong result in a realistic case; **minor** = edge case or maintainability.
