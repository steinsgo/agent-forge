import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentSpec } from "../agents/agent.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import { Workflow, type NodeInputs, type WorkflowNode } from "./workflow.js";

/**
 * Declarative multi-agent workflows, e.g. `.forge/workflows/report.yaml`:
 *
 * name: report
 * description: research → critique → write
 * concurrency: 3
 * nodes:
 *   - id: research
 *     agent: researcher
 *     prompt: "Collect facts for: {{task}}"
 *   - id: critique
 *     agent: critic
 *     deps: [research]
 *     prompt: "Find gaps in:\n{{research}}"
 *   - id: write
 *     agent: writer
 *     deps: [research, critique]
 *     when: { node: critique, notContains: "BLOCKER" }
 *
 * Templates: `{{task}}` is the run's task, `{{<node id>}}` a dependency's
 * output. `when` supports `contains` / `notContains` on one dependency output.
 */
export interface WorkflowFileNode {
  id: string;
  agent: string;
  deps: string[];
  prompt?: string;
  when?: { node: string; contains?: string; notContains?: string };
  retries?: number;
}

export interface WorkflowFile {
  name: string;
  description?: string;
  concurrency?: number;
  nodes: WorkflowFileNode[];
  file?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function parseWorkflowFile(text: string, file?: string): WorkflowFile {
  const where = file ? ` (${file})` : "";
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new ValidationError(`workflow${where}: invalid YAML: ${errorMessage(err)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError(`workflow${where}: must be a mapping`);
  const r = raw as Record<string, unknown>;
  if (typeof r["name"] !== "string" || !ID_RE.test(r["name"])) throw new ValidationError(`workflow${where}: "name" must match ${ID_RE}`);
  if (!Array.isArray(r["nodes"]) || r["nodes"].length === 0) throw new ValidationError(`workflow${where}: "nodes" must be a non-empty list`);
  const nodes = r["nodes"].map((n: unknown, i: number): WorkflowFileNode => {
    const at = `workflow${where}: nodes[${i}]`;
    if (!n || typeof n !== "object" || Array.isArray(n)) throw new ValidationError(`${at} must be a mapping`);
    const o = n as Record<string, unknown>;
    if (typeof o["id"] !== "string" || !ID_RE.test(o["id"])) throw new ValidationError(`${at}.id must match ${ID_RE}`);
    if (typeof o["agent"] !== "string" || !o["agent"]) throw new ValidationError(`${at}.agent must be an agent name`);
    const deps = o["deps"] ?? [];
    if (!Array.isArray(deps) || !deps.every((d) => typeof d === "string")) throw new ValidationError(`${at}.deps must be a list of node ids`);
    const node: WorkflowFileNode = { id: o["id"], agent: o["agent"], deps: deps as string[] };
    if (o["prompt"] !== undefined) {
      if (typeof o["prompt"] !== "string") throw new ValidationError(`${at}.prompt must be a string`);
      node.prompt = o["prompt"];
    }
    if (o["retries"] !== undefined) {
      if (typeof o["retries"] !== "number" || !Number.isInteger(o["retries"]) || o["retries"] < 0) throw new ValidationError(`${at}.retries must be a non-negative integer`);
      node.retries = o["retries"];
    }
    if (o["when"] !== undefined) {
      const w = o["when"] as Record<string, unknown>;
      if (!w || typeof w !== "object" || typeof w["node"] !== "string") throw new ValidationError(`${at}.when needs { node, contains | notContains }`);
      if (!node.deps.includes(w["node"])) throw new ValidationError(`${at}.when.node must be one of the node's deps`);
      const contains = w["contains"];
      const notContains = w["notContains"];
      if ((contains === undefined) === (notContains === undefined)) throw new ValidationError(`${at}.when needs exactly one of contains / notContains`);
      if ((contains !== undefined && typeof contains !== "string") || (notContains !== undefined && typeof notContains !== "string")) {
        throw new ValidationError(`${at}.when values must be strings`);
      }
      node.when = { node: w["node"], ...(contains !== undefined ? { contains: contains as string } : { notContains: notContains as string }) };
    }
    return node;
  });
  const wf: WorkflowFile = { name: r["name"], nodes };
  if (typeof r["description"] === "string") wf.description = r["description"];
  if (r["concurrency"] !== undefined) {
    if (typeof r["concurrency"] !== "number" || !Number.isInteger(r["concurrency"]) || r["concurrency"] < 1) throw new ValidationError(`workflow${where}: concurrency must be a positive integer`);
    wf.concurrency = r["concurrency"];
  }
  if (file) wf.file = file;
  return wf;
}

/** Replace `{{task}}` and `{{node}}` placeholders; unknown placeholders are left as-is. */
export function renderTemplate(template: string, task: string, inputs: NodeInputs): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (whole, key: string) => {
    if (key === "task") return task;
    return Object.prototype.hasOwnProperty.call(inputs, key) ? (inputs[key] as string) : whole;
  });
}

/** Turn a parsed definition into a runnable Workflow using agent specs from `resolveAgent`. */
export function buildWorkflow(def: WorkflowFile, resolveAgent: (name: string) => AgentSpec): Workflow {
  const nodes: WorkflowNode[] = def.nodes.map((n) => {
    const node: WorkflowNode = { id: n.id, deps: n.deps, agent: resolveAgent(n.agent) };
    if (n.prompt !== undefined) {
      const tpl = n.prompt;
      node.prompt = (inputs, task) => renderTemplate(tpl, task, inputs);
    }
    if (n.retries !== undefined) node.retries = n.retries;
    if (n.when) {
      const w = n.when;
      node.when = (inputs) => {
        const value = inputs[w.node] ?? "";
        return w.contains !== undefined ? value.includes(w.contains) : !value.includes(w.notContains ?? "");
      };
    }
    return node;
  });
  return new Workflow(def.name, nodes);
}

export interface LoadedWorkflows {
  workflows: WorkflowFile[];
  errors: { file: string; message: string }[];
}

export async function loadWorkflowFiles(dir: string): Promise<LoadedWorkflows> {
  const out: LoadedWorkflows = { workflows: [], errors: [] };
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch {
    return out;
  }
  const seen = new Set<string>();
  for (const n of names) {
    const file = join(dir, n);
    try {
      const wf = parseWorkflowFile(await readFile(file, "utf8"), file);
      if (seen.has(wf.name)) throw new ValidationError(`duplicate workflow name "${wf.name}"`);
      seen.add(wf.name);
      out.workflows.push(wf);
    } catch (err) {
      out.errors.push({ file, message: errorMessage(err) });
    }
  }
  return out;
}
