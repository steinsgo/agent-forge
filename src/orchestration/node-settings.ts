import type { AgentSpec } from "../agents/agent.js";
import { ValidationError } from "../core/errors.js";
import { EFFORT_LEVELS, isEffort, type Effort } from "../core/types.js";
import { listPricing, MODEL_ALIASES } from "../pricing/models.js";
import type { ModelRoute } from "../providers/provider.js";

/**
 * Model settings of one workflow run, per agent node: what was asked for this run
 * (overrides), what each node runs with once the agents' own settings fill the rest
 * (resolved), and checks against what the backend can take. A run with overrides
 * leaves the workflow and agent files as they are; its checkpoint keeps the resolved
 * settings, so a resumed run goes on with them even if an agent file changed since.
 */

/** A node's model and effort as asked for one run; what is unset keeps the agent's own. */
export interface NodeSettings {
  model?: string;
  effort?: Effort;
}

/** What a node runs with, and which of it was set for this run rather than taken from its agent. */
export interface ResolvedNodeSettings {
  model: string;
  effort?: Effort;
  /** Set for this run (by the dashboard form, --node-model / --node-effort): "model", "effort". */
  overridden?: ("model" | "effort")[];
  /** Taken from the run's saved progress: the settings the run started with (a resume). */
  saved?: true;
}

/** The workflow nodes these functions need: id and agent (render nodes have none). */
interface NodeLike {
  id: string;
  agent?: string;
}

/** Model ids reach CLI command lines: letters, digits and . _ : / @ [ ] -, not starting with "-". */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Check per-node settings from a request (the dashboard form, CLI flags). Empty values mean "keep the agent's". */
export function parseNodeSettings(raw: unknown, workflow: string, nodes: readonly NodeLike[]): Record<string, NodeSettings> {
  const out: Record<string, NodeSettings> = Object.create(null) as Record<string, NodeSettings>;
  if (raw === undefined || raw === null) return out;
  if (!isMapping(raw)) throw new ValidationError('settings must be an object: { "<node id>": { "model": "…", "effort": "…" } }');
  for (const [id, v] of Object.entries(raw)) {
    const node = nodes.find((n) => n.id === id);
    if (!node) throw new ValidationError(`settings: workflow ${workflow} has no node "${id}"`);
    if (!node.agent) throw new ValidationError(`settings: ${id} is not an agent step (it renders or attaches images): it has no model or effort`);
    if (!isMapping(v)) throw new ValidationError(`settings.${id} must be an object: { "model": "…", "effort": "…" }`);
    for (const k of Object.keys(v)) {
      if (k !== "model" && k !== "effort") throw new ValidationError(`settings.${id}: unknown key "${k}" (model, effort)`);
    }
    const s: NodeSettings = {};
    const model = typeof v["model"] === "string" ? v["model"].trim() : v["model"];
    if (model !== undefined && model !== "") {
      if (typeof model !== "string" || !MODEL_RE.test(model)) throw new ValidationError(`settings.${id}.model: "${String(model)}" is not a model id (letters, digits and . _ : / @ [ ] -)`);
      s.model = model;
    }
    const effort = v["effort"];
    if (effort !== undefined && effort !== "") {
      if (!isEffort(effort)) throw new ValidationError(`settings.${id}.effort must be one of ${EFFORT_LEVELS.join(", ")}`);
      s.effort = effort;
    }
    if (s.model !== undefined || s.effort !== undefined) out[id] = s;
  }
  return out;
}

/** Saved settings are runtime data: keep only well-formed entries. */
function savedEntry(v: unknown): ResolvedNodeSettings | undefined {
  if (!isMapping(v) || typeof v["model"] !== "string" || !MODEL_RE.test(v["model"])) return undefined;
  const overridden = Array.isArray(v["overridden"]) ? v["overridden"].filter((k): k is "model" | "effort" => k === "model" || k === "effort") : [];
  return { model: v["model"], ...(isEffort(v["effort"]) ? { effort: v["effort"] } : {}), ...(overridden.length ? { overridden } : {}) };
}

/**
 * What each agent node runs with: the settings a resumed run started with (when given) or
 * its agent's own, then this run's overrides on top.
 */
export function resolveNodeSettings(
  nodes: readonly NodeLike[],
  agentSettings: (agent: string) => { model: string; effort?: Effort },
  overrides: Record<string, NodeSettings> = {},
  saved?: Record<string, unknown>,
): Record<string, ResolvedNodeSettings> {
  const out: Record<string, ResolvedNodeSettings> = Object.create(null) as Record<string, ResolvedNodeSettings>;
  for (const n of nodes) {
    if (!n.agent) continue;
    const kept = saved && Object.hasOwn(saved, n.id) ? savedEntry(saved[n.id]) : undefined;
    const base = kept ?? agentSettings(n.agent);
    const overridden = new Set(kept?.overridden ?? []);
    let model = base.model;
    let effort = base.effort;
    const o = Object.hasOwn(overrides, n.id) ? overrides[n.id] : undefined;
    if (o?.model !== undefined) {
      model = o.model;
      overridden.add("model");
    }
    if (o?.effort !== undefined) {
      effort = o.effort;
      overridden.add("effort");
    }
    out[n.id] = { model, ...(effort ? { effort } : {}), ...(overridden.size ? { overridden: [...overridden].sort() } : {}), ...(kept ? { saved: true as const } : {}) };
  }
  return out;
}

/**
 * Settings set for this run that the backend cannot take: a model the backend is known not to
 * run, or an effort level it would not send. The agents' own settings are not refused here
 * (they ran like this before); what a backend rejects at run time fails its node.
 */
export function checkNodeSettings(settings: Record<string, ResolvedNodeSettings>, describe: (model: string) => ModelRoute | undefined): string[] {
  const problems: string[] = [];
  for (const [id, s] of Object.entries(settings)) {
    if (!s.overridden?.length) continue;
    const route = describe(s.model);
    if (!route) continue;
    if (s.overridden.includes("model") && route.rejects) problems.push(`${id}: ${route.rejects}`);
    if (s.effort && s.overridden.includes("effort") && !route.offline && route.efforts[s.effort] === null) {
      problems.push(`${id}: effort ${s.effort} would not be sent — ${route.effortNote ?? `${route.label} takes no effort setting`}`);
    }
  }
  return problems;
}

/** The agent spec a node runs with: its agent's, with the node's model and effort for this run. */
export function applyNodeSettings(spec: AgentSpec, s: ResolvedNodeSettings | undefined): AgentSpec {
  if (!s) return spec;
  const { effort: _effort, ...rest } = spec;
  return { ...rest, model: s.model, ...(s.effort ? { effort: s.effort } : {}) };
}

/**
 * Model ids to offer in a settings form: forge's model table, routed the way forge runs
 * them (Claude models on the API and through Claude Code, OpenAI's through Codex and the
 * OpenAI API, Google's through Gemini CLI), and each CLI with its own default model.
 */
export function modelSuggestions(): string[] {
  const out = new Set<string>();
  const models = listPricing().filter((p) => !p.custom);
  for (const p of models.filter((m) => !m.vendor || m.vendor === "anthropic")) out.add(p.id);
  out.add("claude-code");
  for (const alias of Object.keys(MODEL_ALIASES)) out.add(`claude-code:${alias}`);
  for (const p of models.filter((m) => !m.vendor || m.vendor === "anthropic")) out.add(`claude-code:${p.id}`);
  out.add("codex");
  for (const p of models.filter((m) => m.vendor === "openai")) out.add(`codex:${p.id}`);
  for (const p of models.filter((m) => m.vendor === "openai")) out.add(`openai:${p.id}`);
  out.add("gemini");
  for (const p of models.filter((m) => m.vendor === "google")) out.add(`gemini:${p.id}`);
  return [...out];
}
