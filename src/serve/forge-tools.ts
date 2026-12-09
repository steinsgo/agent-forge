import { join } from "node:path";
import { errorMessage, ValidationError } from "../core/errors.js";
import type { JsonSchema, ToolSpec } from "../core/types.js";
import { summarizeLedger } from "../budget/ledger.js";
import type { Forge } from "../forge.js";
import type { McpServedPrompts, McpServedResult, McpServedTools } from "../mcp/server.js";
import { renderSkillBody } from "../skills/disclosure.js";
import { isMemoryKind, MEMORY_KINDS, type MemoryKind } from "../memory/types.js";
import { artifactsDir, fileArtifactStore, readArtifact } from "../orchestration/artifacts.js";
import { describeOutputs } from "../orchestration/workflow.js";
import { applyNodeSettings, checkNodeSettings, parseNodeSettings, resolveNodeSettings } from "../orchestration/node-settings.js";
import { buildWorkflow, loadWorkflowFiles } from "../orchestration/workflow-file.js";
import { checkEditsRestorable, checkSettingsRun, givenAgain, latestFinishedRun, parseGiven, parseStepNotes, planEdits, recordedWorkflowRun, rerunCheckpoint, stepsRunning, type RecordedWorkflowRun } from "../orchestration/rerun.js";
import { compareRuns, diffHunks, markSameImages } from "../orchestration/compare.js";
import { formatUsd } from "../pricing/models.js";
import { readTrace } from "../tracing/recorder.js";
import { skillTools } from "../skills/tools.js";
import { EventBus } from "../core/events.js";
import { newId } from "../core/ids.js";

/** Every tool `forge mcp serve` can offer. */
export const FORGE_MCP_TOOLS = [
  "run_agent",
  "list_agents",
  "run_workflow",
  "list_workflows",
  "compare_runs",
  "search_memory",
  "remember",
  "list_skills",
  "load_skill",
  "read_skill_resource",
  "cost_report",
] as const;
export type ForgeMcpToolName = (typeof FORGE_MCP_TOOLS)[number];

export interface ForgeMcpToolsOptions {
  /** Tools to offer (default: all of FORGE_MCP_TOOLS). */
  tools?: readonly string[];
  /** Agents callers may run (default: every definition plus the built-in assistant). */
  agents?: readonly string[];
  /** Longest agent or workflow run before it is aborted (default 10 minutes). */
  runTimeoutMs?: number;
  /** Progress lines for the server's log (stderr): runs started and finished. */
  onLog?: (message: string) => void;
  /** Offer the workspace's skills as MCP prompts too (default true): slash commands in Claude Code and Claude Desktop. */
  prompts?: boolean;
}

const DEFAULT_RUN_TIMEOUT_MS = 10 * 60_000;
const MAX_TASK_CHARS = 100_000;

const str = (input: Record<string, unknown>, key: string, required = true): string | undefined => {
  const v = input[key];
  if (v === undefined || v === null) {
    if (required) throw new ValidationError(`"${key}" is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new ValidationError(`"${key}" must be a string`);
  return v;
};
const num = (input: Record<string, unknown>, key: string): number | undefined => {
  const v = input[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ValidationError(`"${key}" must be a number`);
  return v;
};

/** One line under a run's output: what it cost and where its trace is. */
function footer(r: { status: string; costUsd: number; modelCalls: number; simulatedCalls?: number; traceId: string; turns?: number }): string {
  const simulated = r.simulatedCalls ? (r.simulatedCalls === r.modelCalls ? " (simulated: offline provider)" : ` (${r.simulatedCalls} simulated call(s))`) : "";
  const turns = r.turns !== undefined ? ` · ${r.turns} turn${r.turns === 1 ? "" : "s"}` : "";
  return `[forge: ${r.status}${turns} · ${r.modelCalls} model call${r.modelCalls === 1 ? "" : "s"} · ${formatUsd(r.costUsd)}${simulated} · trace ${r.traceId}]`;
}

/**
 * Forge's workspace as MCP tools: run its agents and workflows, search and add
 * to its memory, use its skills and read what it has spent. Runs go through
 * the same runtime as `forge run` — budgets, tracing, approvals (the Forge's
 * `approve`) and the context policy all apply. Plug into `serveMcpStdio` or
 * `startMcpToolServer`.
 */
export async function forgeMcpTools(forge: Forge, opts: ForgeMcpToolsOptions = {}): Promise<McpServedTools> {
  const log = opts.onLog ?? (() => {});
  const runTimeoutMs = opts.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const offered = new Set<string>(opts.tools ?? FORGE_MCP_TOOLS);
  for (const t of offered) {
    if (!(FORGE_MCP_TOOLS as readonly string[]).includes(t)) throw new ValidationError(`unknown forge MCP tool "${t}" (choose from ${FORGE_MCP_TOOLS.join(", ")})`);
  }

  // A trace named by a client: an id, never a path; refused when this workspace has no such trace.
  const traceEvents = async (id: string) => {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id)) throw new ValidationError(`"${id.slice(0, 40)}" is not a trace id`);
    const events = await readTrace(forge.paths, id);
    if (!events.length) throw new ValidationError(`no trace ${id} in this workspace`);
    return events;
  };

  const known = [...new Set([...forge.agents.keys(), "assistant"])].sort();
  const allowedAgents = opts.agents ? [...opts.agents] : known;
  for (const a of allowedAgents) {
    if (!known.includes(a)) throw new ValidationError(`unknown agent "${a}" (known: ${known.join(", ")})`);
  }
  // An agent runs its delegates too: --agents must cover everything an offered agent can hand work to.
  const closure = (name: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(name)) return seen;
    seen.add(name);
    for (const d of forge.agents.get(name)?.delegates ?? []) closure(d, seen);
    return seen;
  };
  if (opts.agents) {
    for (const a of allowedAgents) {
      const outside = [...closure(a)].filter((x) => !allowedAgents.includes(x));
      if (outside.length) throw new ValidationError(`agent "${a}" delegates to ${outside.join(", ")}, which --agents does not include (add them, or leave ${a} out)`);
    }
  }
  const agentLine = (name: string) => {
    const def = forge.agents.get(name) ?? (name === "assistant" ? forge.defaultDefinition() : undefined);
    return `${name}${def?.description ? ` — ${def.description}` : ""}`;
  };

  const workflowsDir = join(forge.paths.forgeDir, "workflows");
  const { workflows } = await loadWorkflowFiles(workflowsDir);

  // Skill tools reused as they are (same lookup, resource rules and secret-file refusals as inside a run).
  const skillToolMap = new Map(skillTools(forge.skills).map((t) => [t.spec.name, t]));
  const skillCtx = { traceId: "mcp", runId: "mcp", agent: "mcp-client", events: new EventBus().withContext({}) };

  const specs: ToolSpec[] = [];
  const add = (name: ForgeMcpToolName, description: string, inputSchema: JsonSchema) => {
    if (offered.has(name)) specs.push({ name, description, inputSchema });
  };

  add(
    "run_agent",
    `Run one of this workspace's forge agents on a task and return its answer (workspace: ${forge.paths.root}). ` +
      `Agents:\n${allowedAgents.map((a) => `- ${agentLine(a)}`).join("\n")}\n` +
      "The run has the agent's own tools, skills and memory; it is traced, and its cost counts against the workspace budgets.",
    {
      type: "object",
      properties: {
        task: { type: "string", description: "What the agent should do, with everything it needs to know." },
        agent: { type: "string", enum: allowedAgents, description: `Agent name (default ${allowedAgents.includes("assistant") ? "assistant" : allowedAgents[0]}).` },
        timeout_seconds: { type: "number", description: `Stop the run after this many seconds (default and maximum ${Math.round(runTimeoutMs / 1000)}).` },
      },
      required: ["task"],
      additionalProperties: false,
    },
  );
  add("list_agents", "List the forge agents this server can run, with their models, tools, skills, memory and delegates.", {
    type: "object",
    properties: {},
    additionalProperties: false,
  });
  add(
    "run_workflow",
    `Run one of this workspace's multi-agent workflows (.forge/workflows) on a task and return the final output.${workflows.length ? ` Workflows:\n${workflows.map((w) => `- ${w.name}${w.description ? ` — ${w.description}` : ""}`).join("\n")}` : " (No workflows are defined yet.)"}`,
    {
      type: "object",
      properties: {
        workflow: { type: "string", ...(workflows.length ? { enum: workflows.map((w) => w.name) } : {}), description: "Workflow name." },
        task: { type: "string", description: "The task the workflow works on ({{task}} in its prompts)." },
        rerun_steps: {
          type: "array",
          items: { type: "string" },
          description: "Redo only these steps (and the steps after them) of the last finished run of this workflow and task; every other step's result, images included, is reused without a model call.",
        },
        notes: { type: "object", additionalProperties: { type: "string" }, description: 'A note added to a step\'s prompt for this run only, by step id, e.g. {"cover-spec": "a darker background"}.' },
        edits: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Text written by hand for agent steps of the last finished run of this workflow and task, by step id: each keeps that text, the steps after it run again (a cover or cards drawn from it), every other result is reused.",
        },
        trace: {
          type: "string",
          description:
            "With rerun_steps or edits: the finished run of this workflow and task they start from, a trace id run_workflow returned (default: the last finished one). A re-run keeps the model settings of the run it starts from, those set for that run included: start from an earlier run to leave them behind.",
        },
        given: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "For a new run: your own text for agent steps, by step id (e.g. a draft you wrote). Those steps do not run; the steps after them work from your text.",
        },
        settings: {
          type: "object",
          additionalProperties: {
            type: "object",
            properties: { model: { type: "string" }, effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] } },
            additionalProperties: false,
          },
          description: 'Model and/or effort for agent steps, this run only, by step id, e.g. {"review": {"model": "claude-sonnet-5-5"}} — with rerun_steps, try one step on another model; then compare_runs.',
        },
        timeout_seconds: { type: "number", description: `Stop the workflow after this many seconds (default and maximum ${Math.round(runTimeoutMs / 1000)}).` },
      },
      required: ["workflow", "task"],
      additionalProperties: false,
    },
  );
  add("list_workflows", "List this workspace's workflows and their steps.", { type: "object", properties: {}, additionalProperties: false });
  add(
    "compare_runs",
    "Two runs of a workflow side by side — say, a re-run with another model or a note, and the run it re-ran: how each ended and what it cost, the steps whose model or effort differ, and each declared output (its changed text lines with two lines around them; images the same or not).",
    {
      type: "object",
      properties: {
        a: { type: "string", description: "A run's trace id (run_workflow returns it)." },
        b: { type: "string", description: "The other run's trace id (default: the run `a` re-ran)." },
      },
      required: ["a"],
      additionalProperties: false,
    },
  );
  add(
    "search_memory",
    "Search the workspace's long-term memory (facts, preferences, past episodes that forge agents and other clients stored) by keywords.",
    {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or a question." },
        limit: { type: "number", description: "Maximum results (default 5, max 20)." },
        scope: { type: "string", description: 'Only this scope, e.g. "global", "project" or "agent:<name>".' },
      },
      required: ["query"],
      additionalProperties: false,
    },
  );
  add(
    "remember",
    "Store something worth knowing later in the workspace's long-term memory (shared with forge agents). A near-duplicate updates the existing memory instead of adding another.",
    {
      type: "object",
      properties: {
        text: { type: "string", description: "One self-contained fact, preference or note." },
        kind: { type: "string", enum: [...MEMORY_KINDS], description: "Default note." },
        tags: { type: "array", items: { type: "string" } },
        importance: { type: "number", description: "1 (trivia) to 5 (critical); default 3." },
        scope: { type: "string", description: 'Default "global".' },
      },
      required: ["text"],
      additionalProperties: false,
    },
  );
  add("list_skills", "List the skills (packaged instructions) available in this workspace, by name and description.", {
    type: "object",
    properties: {},
    additionalProperties: false,
  });
  for (const name of ["load_skill", "read_skill_resource"] as const) {
    const t = skillToolMap.get(name);
    if (t) add(name, t.spec.description, t.spec.inputSchema);
  }
  add("cost_report", "What this workspace has spent on model calls (real and simulated), by agent, and where each budget limit stands.", {
    type: "object",
    properties: { days: { type: "number", description: "Look back this many days (default 30)." } },
    additionalProperties: false,
  });

  const timeoutFor = (input: Record<string, unknown>): number => {
    const sec = num(input, "timeout_seconds");
    if (sec === undefined) return runTimeoutMs;
    if (!(sec > 0)) throw new ValidationError('"timeout_seconds" must be positive');
    return Math.min(runTimeoutMs, sec * 1000);
  };
  const taskOf = (input: Record<string, unknown>): string => {
    const task = (str(input, "task") as string).trim();
    if (!task) throw new ValidationError('"task" is empty');
    if (task.length > MAX_TASK_CHARS) throw new ValidationError(`"task" is over ${MAX_TASK_CHARS} characters`);
    return task;
  };
  const json = (value: unknown): McpServedResult => ({ content: JSON.stringify(value, null, 2), isError: false });

  const handlers: Record<ForgeMcpToolName, (input: Record<string, unknown>, signal?: AbortSignal) => Promise<McpServedResult>> = {
    run_agent: async (input, signal) => {
      const task = taskOf(input);
      const agent = str(input, "agent", false) ?? (allowedAgents.includes("assistant") ? "assistant" : (allowedAgents[0] as string));
      if (!allowedAgents.includes(agent)) return { content: `Unknown agent "${agent}". Agents: ${allowedAgents.join(", ")}`, isError: true };
      log(`run_agent ${agent}: ${task.slice(0, 80).replace(/\s+/g, " ")}`);
      const r = await forge.run(agent, task, { timeoutMs: timeoutFor(input), ...(signal ? { signal } : {}) });
      log(`run_agent ${agent}: ${r.status} · ${formatUsd(r.totalCostUsd)} · trace ${r.traceId}`);
      const tail = footer({ status: r.status, turns: r.turns, modelCalls: r.modelCalls, costUsd: r.totalCostUsd, traceId: r.traceId, ...(r.simulatedCalls ? { simulatedCalls: r.simulatedCalls } : {}) });
      const body = r.status === "ok" ? r.output : `${r.output ? `${r.output}\n\n` : ""}The run ended with status "${r.status}"${r.error ? `: ${r.error}` : ""}.`;
      return { content: `${body}\n\n${tail}`, isError: r.status !== "ok" };
    },
    list_agents: async () =>
      json(
        allowedAgents.map((name) => {
          const def = forge.agents.get(name) ?? forge.defaultDefinition();
          return {
            name,
            description: def.description ?? "",
            model: def.model ?? "(workspace default)",
            tools: def.tools,
            skills: def.skills,
            memory: def.memory,
            mcp: def.mcp,
            delegates: def.delegates,
          };
        }),
      ),
    run_workflow: async (input, signal) => {
      const name = str(input, "workflow") as string;
      const task = taskOf(input);
      // Read again: the file may have changed since the server started.
      const { workflows: current } = await loadWorkflowFiles(workflowsDir);
      const def = current.find((w) => w.name === name);
      if (!def) return { content: `Unknown workflow "${name}". Workflows: ${current.map((w) => w.name).join(", ") || "(none)"}`, isError: true };
      const outside = def.nodes.flatMap((n) => (n.agent ? [...closure(n.agent)] : [])).filter((a) => !allowedAgents.includes(a));
      if (outside.length > 0) return { content: `Workflow "${name}" uses agents this server does not offer: ${[...new Set(outside)].join(", ")}`, isError: true };
      // rerun_steps: the last finished run of this workflow and task, minus those steps and the ones after them;
      // edits: agent steps' text written by hand, the steps after them run again.
      const asked = input["rerun_steps"];
      if (asked !== undefined && !(Array.isArray(asked) && asked.every((s) => typeof s === "string"))) throw new ValidationError('"rerun_steps" must be a list of step ids');
      const from = str(input, "trace", false)?.trim();
      if (from !== undefined && asked === undefined && input["edits"] === undefined) throw new ValidationError('"trace" picks the run rerun_steps or edits start from');
      let recorded: RecordedWorkflowRun | undefined;
      let rerunOf: { traceId: string; steps: string[]; edited?: string[] } | undefined;
      let again: string[] = [];
      let edits: Record<string, string> = {};
      // An empty list is refused like the CLI and the dashboard do, never read as "run everything".
      if (asked !== undefined || input["edits"] !== undefined) {
        ({ edits, again } = planEdits(input["edits"], def.nodes, (asked as string[] | undefined) ?? []));
        const latest = from ? { traceId: from, recorded: recordedWorkflowRun(await traceEvents(from)) } : await latestFinishedRun(forge.paths, def.name, task);
        if (!latest) return { content: `No finished run of workflow "${name}" with this task: run it first.`, isError: true };
        if (!latest.recorded || latest.recorded.workflow !== def.name) throw new ValidationError(`trace ${from} is not a run of workflow ${name}`);
        if (latest.recorded.task !== task) throw new ValidationError(`trace ${from} ran another task: give its own task`);
        if (!latest.recorded.ended) throw new ValidationError(`the run in trace ${from} has not finished`);
        recorded = latest.recorded;
        checkEditsRestorable(edits, def.nodes, recorded);
        rerunOf = { traceId: latest.traceId, steps: (asked as string[] | undefined) ?? [], ...(Object.keys(edits).length ? { edited: Object.keys(edits) } : {}) };
      }
      if (input["given"] !== undefined && recorded) throw new ValidationError('"given" is for a new run (a re-run takes "edits")');
      // A re-run gives again the text its run was given for steps that run again only because of what came before.
      const given = recorded ? givenAgain(recorded, (asked as string[] | undefined) ?? []) : parseGiven(input["given"], def.nodes);
      // The steps that run: notes and settings for the others would not be used, yet would be recorded as set.
      const running = stepsRunning(def.nodes, recorded ? { recorded, again } : {}, given, Object.keys(edits));
      const notes = parseStepNotes(input["notes"], running, new Set(def.nodes.filter((n) => n.agent).map((n) => n.id)));
      // Each step on its agent's model and effort — a re-run on the settings its run was recorded with —
      // applied to the steps that run and recorded in the trace, like dashboard and CLI runs.
      // `settings` override a step's model or effort for this run only, checked as for any run.
      const overrides = parseNodeSettings(input["settings"], def.name, def.nodes);
      checkSettingsRun(overrides, running);
      const nodeSettings = resolveNodeSettings(def.nodes, (a) => forge.agentSettings(a), overrides, recorded?.settings);
      const problems = checkNodeSettings(nodeSettings, (m) => forge.describeModel(m));
      if (problems.length) throw new ValidationError(`settings: ${problems.join("; ")}`);
      const wf = buildWorkflow(def, (agentName, nodeId) => applyNodeSettings(forge.agent(agentName), nodeSettings[nodeId]));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timed out")), timeoutFor(input));
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      log(`run_workflow ${name}: ${task.slice(0, 80).replace(/\s+/g, " ")}`);
      try {
        const artifacts = fileArtifactStore({ root: forge.paths.root, forgeDir: forge.paths.forgeDir });
        const r = await wf.run(forge.runtime, task, {
          concurrency: def.concurrency ?? 4,
          signal: controller.signal,
          artifacts,
          nodeSettings,
          ...(Object.keys(notes).length ? { notes } : {}),
          ...(Object.keys(given).length ? { given } : {}),
          ...(recorded && rerunOf ? { rerunOf, checkpoint: rerunCheckpoint(recorded, again, { load: async () => undefined, save: async () => undefined }, edits) } : {}),
        });
        log(`run_workflow ${name}: ${r.status} · ${formatUsd(r.totalCostUsd)} · trace ${r.traceId}`);
        const nodes = Object.entries(r.nodes)
          .map(([id, n]) => `${id}: ${n.status}${n.status === "error" && n.error ? ` (${n.error})` : ""}`)
          .join("; ");
        const tail = footer({ status: r.status, modelCalls: r.modelCalls, costUsd: r.totalCostUsd, traceId: r.traceId, ...(r.simulatedCalls ? { simulatedCalls: r.simulatedCalls } : {}) });
        const body = r.outputs ? describeOutputs(r.outputs, artifactsDir(forge.paths.forgeDir)) : r.output;
        const reused = Object.entries(r.nodes).filter(([, n]) => n.restored).map(([id]) => id);
        const editedNow = Object.keys(edits);
        const reusedOnly = reused.filter((id) => !editedNow.includes(id));
        // What ran is read from the result: a step that had not finished in the recorded run runs too.
        const ranNow = Object.entries(r.nodes).filter(([, n]) => !n.restored && !n.byHand && n.attempts > 0).map(([id]) => id);
        const rerunLine = rerunOf ? `\nran again: ${ranNow.join(", ") || "(nothing)"}${editedNow.length ? `; edited: ${editedNow.join(", ")}` : ""}${reusedOnly.length ? `; reused from trace ${rerunOf.traceId}: ${reusedOnly.join(", ")}` : ""}` : "";
        return { content: `${body}\n\nnodes: ${nodes}${rerunLine}\n${tail}`, isError: r.status !== "ok" };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
    compare_runs: async (input) => {
      const traceOf = traceEvents;
      const a = (str(input, "a") as string).trim();
      const eventsA = await traceOf(a);
      const start = eventsA.find((e) => e.type === "workflow.start");
      const b = str(input, "b", false)?.trim() || (start?.type === "workflow.start" ? start.rerunOf?.traceId : undefined);
      if (!b) throw new ValidationError(`trace ${a} is not a re-run: give "b", the other run's trace id`);
      if (b === a) throw new ValidationError('"b" must be another run than "a"');
      const c = compareRuns({ traceId: a, events: eventsA }, { traceId: b, events: await traceOf(b) });
      await markSameImages(c, async (path) => (await readArtifact(forge.paths.root, forge.paths.forgeDir, path).catch(() => undefined))?.data);
      // For a model: the changed lines and their context, not both texts whole — and not a whole rewrite either.
      const capped = (lines: string[]) => (lines.length > 400 ? [...lines.slice(0, 400), `… ${lines.length - 400} more lines (forge trace ${a} --compare ${b} --json has them all)`] : lines);
      const side = (s: (typeof c.outputs)[number]["a"]) => (s ? { status: s.status, ...(s.reason ? { reason: s.reason } : {}), ...(s.images ? { images: s.images } : {}) } : null);
      return json({
        a: c.a,
        b: c.b,
        ...(c.settingsDiffer ? { settingsDiffer: c.settingsDiffer } : { settingsNotRecorded: true }),
        outputs: c.outputs.map((o) => ({
          label: o.label,
          node: o.node,
          type: o.type,
          same: o.same,
          ...(o.reused ? { reused: o.reused } : {}),
          a: side(o.a),
          b: side(o.b),
          ...(o.diff ? { changes: capped(diffHunks(o.diff).map((d) => (d ? `${d.op}${d.line}` : "…"))) } : {}),
        })),
      });
    },
    list_workflows: async () => {
      const { workflows: current, errors } = await loadWorkflowFiles(workflowsDir);
      return json({
        workflows: current.map((w) => ({
          name: w.name,
          description: w.description ?? "",
          steps: w.nodes.map((n) => ({ id: n.id, ...(n.render ? { render: n.render.template } : n.attach ? { attach: n.attach } : { agent: n.agent }), after: n.deps })),
          ...(w.outputs ? { outputs: w.outputs.map((o) => ({ node: o.node, type: o.type, ...(o.label ? { label: o.label } : {}) })) } : {}),
        })),
        ...(errors.length ? { errors: errors.map((e) => e.message) } : {}),
      });
    },
    search_memory: async (input) => {
      const query = (str(input, "query") as string).trim();
      if (!query) throw new ValidationError('"query" is empty');
      const limit = Math.min(20, Math.max(1, Math.floor(num(input, "limit") ?? 5)));
      const scope = str(input, "scope", false);
      const hits = await forge.memory.search({ query, k: limit, ...(scope ? { scopes: [scope] } : {}) });
      if (hits.length === 0) return { content: "No matching memories.", isError: false };
      return {
        content: hits.map((h) => `[${h.record.id}] (${h.record.kind}, ${h.record.scope}${h.record.tags.length ? `, #${h.record.tags.join(" #")}` : ""}) ${h.record.text}`).join("\n"),
        isError: false,
      };
    },
    remember: async (input) => {
      const text = (str(input, "text") as string).trim();
      if (!text) throw new ValidationError('"text" is empty');
      const kind = input["kind"];
      if (kind !== undefined && !isMemoryKind(kind)) throw new ValidationError(`"kind" must be one of ${MEMORY_KINDS.join(", ")}`);
      const tags = input["tags"];
      if (tags !== undefined && !(Array.isArray(tags) && tags.every((t) => typeof t === "string"))) throw new ValidationError('"tags" must be a list of strings');
      const importance = num(input, "importance");
      const scope = str(input, "scope", false);
      const r = await forge.memory.add({
        text,
        ...(kind ? { kind: kind as MemoryKind } : {}),
        ...(tags ? { tags: tags as string[] } : {}),
        ...(importance !== undefined ? { importance } : {}),
        ...(scope ? { scope } : {}),
        source: { agent: "mcp-client" },
      });
      return { content: `${r.action === "created" ? "Remembered" : "Updated"} ${r.record.id} (${r.record.kind}, ${r.record.scope}).`, isError: false };
    },
    list_skills: async () => json(forge.skills.list().map((s) => ({ name: s.name, description: s.description }))),
    load_skill: (input) => runSkillTool("load_skill", input),
    read_skill_resource: (input) => runSkillTool("read_skill_resource", input),
    cost_report: async (input) => {
      const days = Math.min(3650, Math.max(1, Math.floor(num(input, "days") ?? 30)));
      const since = new Date(Date.now() - days * 86_400_000);
      const entries = forge.ledger ? await forge.ledger.read({ since }) : [];
      const real = entries.filter((e) => !e.simulated);
      const simulated = entries.filter((e) => e.simulated);
      const byAgent = summarizeLedger(real, "agent").rows.slice(0, 10).map((r) => ({ agent: r.key, calls: r.calls, costUsd: Number(r.costUsd.toFixed(6)) }));
      const budgets = (forge.budget?.status() ?? []).filter((r) => r.scope === "global" || r.scope === "agent");
      return json({
        days,
        realCostUsd: Number(real.reduce((sum, e) => sum + e.costUsd, 0).toFixed(6)),
        realCalls: real.length,
        simulatedCostUsd: Number(simulated.reduce((sum, e) => sum + e.costUsd, 0).toFixed(6)),
        simulatedCalls: simulated.length,
        byAgent,
        budgets: budgets.map((b) => ({ limit: b.limitId, scope: b.scope, metric: b.metric, used: Number(b.used.toFixed(6)), max: b.limit, state: b.state })),
      });
    },
  };

  async function runSkillTool(name: string, input: Record<string, unknown>): Promise<McpServedResult> {
    const tool = skillToolMap.get(name);
    if (!tool) return { content: `${name} is not available`, isError: true };
    // Each call is its own "conversation": one server process serves many, so "already loaded" never applies.
    const out = await tool.run(input, { ...skillCtx, runId: newId("mcp") });
    if (typeof out === "string") return { content: out, isError: false };
    const content = typeof out.content === "string" ? out.content : JSON.stringify(out.content);
    return { content, isError: Boolean(out.isError) };
  }

  // Skills as prompts: the client's user picks one (a slash command) and the skill's instructions go into the chat.
  const prompts: McpServedPrompts | undefined =
    opts.prompts === false
      ? undefined
      : {
          list: () =>
            forge.skills.list().map((sk) => ({
              name: sk.name,
              description: sk.description,
              arguments: [{ name: "task", description: "What to do with this skill (optional)", required: false }],
            })),
          get: async (name, args) => {
            const sk = forge.skills.list().find((x) => x.name === name);
            if (!sk) throw new ValidationError(`unknown prompt "${name}" (a skill of this workspace)`);
            const task = (args["task"] ?? "").trim();
            return {
              description: sk.description,
              messages: [
                {
                  role: "user",
                  content: { type: "text", text: `Follow the "${sk.name}" skill below${task ? ` for this task: ${task}` : ""}.\n\n${renderSkillBody(sk)}` },
                },
              ],
            };
          },
        };

  return {
    name: "agent-forge",
    ...(prompts ? { prompts } : {}),
    instructions:
      `agent-forge workspace at ${forge.paths.root}. run_agent / run_workflow start real model calls that cost money and count against the workspace budgets; ` +
      "search_memory before asking the user for something they may have told forge already; remember durable facts and preferences.",
    tools: specs,
    async call(name, input, signal) {
      const handler = handlers[name as ForgeMcpToolName];
      if (!handler || !offered.has(name)) return { content: `unknown tool ${name}`, isError: true };
      try {
        return await handler(input, signal);
      } catch (err) {
        if (err instanceof ValidationError) return { content: `Invalid input: ${err.message}`, isError: true };
        return { content: `Error: ${errorMessage(err)}`, isError: true };
      }
    },
  };
}
