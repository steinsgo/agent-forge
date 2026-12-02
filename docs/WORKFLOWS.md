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
```

Progress is checkpointed after every node (`.forge/checkpoints/`). If a run
fails, `forge workflow run report "Q3 churn drivers" --resume` re-uses the nodes
that already succeeded — they are not re-run or re-billed. A successful run
deletes its checkpoint.

Rules: node ids and workflow names match `[A-Za-z0-9_-]`; `deps` must exist and
form no cycle; `{{task}}` and `{{<dep id>}}` are substituted (unknown
placeholders are left as-is); `when` supports `contains` / `notContains` on one
dependency's output; a failed node marks its dependents `skipped`. Without a
`prompt`, a node receives the task followed by each dependency's output.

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
| `Workflow` | known dependency graph | concurrency limit, retries, conditions, function nodes |
