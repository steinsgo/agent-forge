import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentSpec } from "../agents/agent.js";
import { errorMessage, ForgeError, ValidationError } from "../core/errors.js";
import { CARDS_FIELD_NAMES, CARDS_MAX, JSON_POINTS_MAX, planCardContents, renderCardSvg, type CardsFieldName } from "./cards.js";
import { COVER_FIELD_NAMES, coverFields, DEFAULT_COVER_SIZE, isCoverTheme, jsonObjectIn, parseCoverSize, parseHexColor, renderCoverSvg, type CoverFieldName, type CoverFields, type CoverLogo, type CoverSize } from "./cover.js";
import { coverLogo, LOGO_MAX_BYTES } from "./logo.js";
import { readWorkspaceImage, type ArtifactRef } from "./artifacts.js";
import { Workflow, type NodeInputs, type UnattachedFile, type WorkflowNode, type WorkflowOutput } from "./workflow.js";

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
 *
 * A node can render an image instead of running an agent, and the workflow can
 * name the results it is for (shown first in the dashboard, printed by the CLI):
 *
 *   - id: cover
 *     deps: [cover-spec]
 *     render: { template: cover, from: cover-spec, size: 1080x1440 }
 *   - id: cards
 *     deps: [draft]
 *     render: { template: cards, from: draft, fields: { kicker: Guide } }   # the draft's points as numbered cards
 *   - id: screenshots
 *     attach: [docs/screenshot-1.png, docs/flow.svg]   # existing images, copied in as they are
 * outputs:
 *   - { node: review, label: Reviewed draft }
 *   - { node: cover, type: image, label: Cover }
 *   - { node: screenshots, type: image, label: Screenshots }
 */
export interface WorkflowFileNode {
  id: string;
  /** The agent that runs the node (absent on render nodes). */
  agent?: string;
  deps: string[];
  prompt?: string;
  when?: { node: string; contains?: string; notContains?: string };
  retries?: number;
  /** Render an image (no model call) instead of running an agent. */
  render?: RenderSpec;
  /** Hand over existing workspace images (.png / .svg, in this order) instead of running an agent. */
  attach?: string[];
}

/**
 * A render node: a built-in template filled from a dependency's output and/or field templates.
 * `cover` makes one cover image; `cards` makes numbered text cards (the images after the cover).
 */
export interface RenderSpec {
  template: "cover" | "cards";
  /**
   * A dependency to fill it from. For a cover, its output holds a JSON object of cover fields
   * ({"title", "subtitle", "kicker", "footer", "theme", "accent"}); for cards, its text (bullet lines or
   * paragraphs) or a JSON object with "cards" (see cards.ts).
   */
  from?: string;
  /** Field templates (`{{task}}`, `{{<dep>}}`), over what `from` gives. Cards take `body` (the text) and no subtitle. */
  fields?: Partial<Record<CoverFieldName | CardsFieldName, string>>;
  size?: CoverSize;
}

/** A declared final output (see {@link WorkflowOutput}); `file` names the image an agent node writes. */
export interface WorkflowFileOutput {
  node: string;
  type: "text" | "image";
  label?: string;
  fallback?: string[];
  /** With type image on an agent node: the workspace path (.svg / .png) the agent writes the image to. */
  file?: string;
}

export interface WorkflowFile {
  name: string;
  description?: string;
  concurrency?: number;
  nodes: WorkflowFileNode[];
  outputs?: WorkflowFileOutput[];
  file?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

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
    const deps = o["deps"] ?? [];
    if (!Array.isArray(deps) || !deps.every((d) => typeof d === "string")) throw new ValidationError(`${at}.deps must be a list of node ids`);
    const node: WorkflowFileNode = { id: o["id"], deps: deps as string[] };
    if (o["render"] !== undefined && o["attach"] !== undefined) throw new ValidationError(`${at}: a node either renders an image or attaches files, not both`);
    if (o["render"] !== undefined) {
      if (o["agent"] !== undefined || o["prompt"] !== undefined) throw new ValidationError(`${at}: a render node has no agent or prompt`);
      node.render = parseRender(o["render"], node.deps, `${at}.render`);
    } else if (o["attach"] !== undefined) {
      if (o["agent"] !== undefined || o["prompt"] !== undefined) throw new ValidationError(`${at}: an attach node has no agent or prompt`);
      node.attach = parseAttach(o["attach"], `${at}.attach`);
    } else {
      if (typeof o["agent"] !== "string" || !o["agent"]) throw new ValidationError(`${at}.agent must be an agent name (or give the node a render: or attach: block)`);
      node.agent = o["agent"];
    }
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
  if (r["outputs"] !== undefined) wf.outputs = parseOutputs(r["outputs"], nodes, `workflow${where}: outputs`);
  if (typeof r["description"] === "string") wf.description = r["description"];
  if (r["concurrency"] !== undefined) {
    if (typeof r["concurrency"] !== "number" || !Number.isInteger(r["concurrency"]) || r["concurrency"] < 1) throw new ValidationError(`workflow${where}: concurrency must be a positive integer`);
    wf.concurrency = r["concurrency"];
  }
  if (file) wf.file = file;
  return wf;
}

function parseRender(v: unknown, deps: string[], at: string): RenderSpec {
  if (!isMapping(v)) throw new ValidationError(`${at} must be a mapping, e.g. { template: cover, from: <dep> }`);
  for (const k of Object.keys(v)) {
    if (!["template", "from", "fields", "size"].includes(k)) throw new ValidationError(`${at}: unknown key "${k}" (template, from, fields, size)`);
  }
  const template = v["template"];
  if (template !== "cover" && template !== "cards") throw new ValidationError(`${at}.template must be "cover" (a cover image) or "cards" (numbered text cards)`);
  const spec: RenderSpec = { template };
  if (v["from"] !== undefined) {
    if (typeof v["from"] !== "string" || !deps.includes(v["from"])) throw new ValidationError(`${at}.from must be one of the node's deps`);
    spec.from = v["from"];
  }
  const names: readonly string[] = template === "cards" ? CARDS_FIELD_NAMES : COVER_FIELD_NAMES;
  if (v["fields"] !== undefined) {
    const f = v["fields"];
    if (!isMapping(f)) throw new ValidationError(`${at}.fields must be a mapping of ${names.join(" / ")}`);
    const fields: Partial<Record<CoverFieldName | CardsFieldName, string>> = {};
    for (const [k, val] of Object.entries(f)) {
      if (!names.includes(k)) throw new ValidationError(`${at}.fields: unknown field "${k}" for ${template} (${names.join(", ")})`);
      if (typeof val !== "string") throw new ValidationError(`${at}.fields.${k} must be a string${k === "accent" && val === null ? ' (quote the colour, "#FF2442": YAML reads # as the start of a comment)' : ""}`);
      if (k === "theme" && !val.includes("{{") && !isCoverTheme(val)) throw new ValidationError(`${at}.fields.theme must be one of warm, cool, mint, dark, mono`);
      if (k === "accent" && !val.includes("{{") && !parseHexColor(val)) throw new ValidationError(`${at}.fields.accent must be a hex colour such as "#FF2442" (quoted: YAML reads # as a comment)`);
      // A file of the workspace, named here only (never by a step's output or JSON): read when the step runs.
      if (k === "logo" && (val.includes("{{") || !isImagePath(val.trim()))) throw new ValidationError(`${at}.fields.logo must be a relative .png or .svg path inside the workspace (no {{templates}})`);
      fields[k as CoverFieldName | CardsFieldName] = val;
    }
    spec.fields = fields;
  }
  if (template === "cover" && spec.from === undefined && spec.fields?.title === undefined) throw new ValidationError(`${at} needs a title: from (a dep whose output is a JSON object with "title") or fields.title`);
  if (template === "cards" && spec.from === undefined && spec.fields?.body === undefined) throw new ValidationError(`${at} needs text for the cards: from (a dep whose output is the text, or JSON with "cards") or fields.body`);
  if (v["size"] !== undefined) {
    const size = parseCoverSize(String(v["size"]));
    if (!size) throw new ValidationError(`${at}.size must look like 1080x1440 (each side 200–4096 px)`);
    spec.size = size;
  }
  return spec;
}

/** A workspace-relative .svg or .png path (no absolute paths, no `..`). */
function isImagePath(file: string): boolean {
  return /\.(?:svg|png)$/i.test(file) && !file.startsWith("/") && !/^[A-Za-z]:/.test(file) && !file.split(/[\\/]/).includes("..");
}

function parseAttach(v: unknown, at: string): string[] {
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list) || list.length === 0) throw new ValidationError(`${at} must be a list of image paths (.png or .svg, relative to the workspace)`);
  if (list.length > 20) throw new ValidationError(`${at}: at most 20 files per node`);
  return list.map((f: unknown, i: number) => {
    if (typeof f !== "string" || !f.trim() || !isImagePath(f.trim())) throw new ValidationError(`${at}[${i}] must be a relative .png or .svg path inside the workspace`);
    return f.trim();
  });
}

function parseOutputs(v: unknown, nodes: WorkflowFileNode[], at: string): WorkflowFileOutput[] {
  if (!Array.isArray(v) || v.length === 0) throw new ValidationError(`${at} must be a non-empty list of { node, type?, label? }`);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  return v.map((o: unknown, i: number): WorkflowFileOutput => {
    const where = `${at}[${i}]`;
    if (typeof o === "string") o = { node: o };
    if (!isMapping(o)) throw new ValidationError(`${where} must be a node id or { node, type?, label? }`);
    for (const k of Object.keys(o)) {
      if (!["node", "type", "label", "fallback", "file"].includes(k)) throw new ValidationError(`${where}: unknown key "${k}" (node, type, label, fallback, file)`);
    }
    const node = typeof o["node"] === "string" ? byId.get(o["node"]) : undefined;
    if (!node) throw new ValidationError(`${where}.node must be the id of one of the workflow's nodes`);
    const type = o["type"] ?? "text";
    if (type !== "text" && type !== "image") throw new ValidationError(`${where}.type must be text or image`);
    const key = `${type}:${node.id}`;
    if (seen.has(key)) throw new ValidationError(`${where}: ${node.id} is already declared as a ${type} output`);
    seen.add(key);
    const out: WorkflowFileOutput = { node: node.id, type };
    if (o["label"] !== undefined) {
      if (typeof o["label"] !== "string" || !o["label"].trim() || o["label"].length > 80) throw new ValidationError(`${where}.label must be a short text (≤ 80 chars)`);
      out.label = o["label"].trim();
    }
    if (o["fallback"] !== undefined) {
      const fb = typeof o["fallback"] === "string" ? [o["fallback"]] : o["fallback"];
      if (!Array.isArray(fb) || !fb.every((f) => typeof f === "string" && f !== node.id && byId.has(f))) throw new ValidationError(`${where}.fallback must name other nodes of the workflow`);
      out.fallback = fb as string[];
    }
    if (type === "image") {
      if (node.render || node.attach) {
        if (o["file"] !== undefined) throw new ValidationError(`${where}.file: ${node.render ? "a render node saves its own image" : "an attach node's files are its attach: list"}`);
      } else {
        const file = o["file"];
        if (typeof file !== "string" || !file.trim()) throw new ValidationError(`${where}: an agent node's image output needs file: (the .svg or .png path the agent writes, relative to the workspace)`);
        if (!isImagePath(file)) throw new ValidationError(`${where}.file must be a relative .svg or .png path inside the workspace`);
        out.file = file;
      }
    } else if (o["file"] !== undefined) throw new ValidationError(`${where}.file goes with type: image`);
    return out;
  });
}

/** Replace `{{task}}` and `{{node}}` placeholders; unknown placeholders are left as-is. */
export function renderTemplate(template: string, task: string, inputs: NodeInputs): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (whole, key: string) => {
    if (key === "task") return task;
    return Object.prototype.hasOwnProperty.call(inputs, key) ? (inputs[key] as string) : whole;
  });
}

/**
 * Turn a parsed definition into a runnable Workflow using agent specs from `resolveAgent`, which
 * also gets the node's id (a run can give one node other model settings than its agent's).
 */
export function buildWorkflow(def: WorkflowFile, resolveAgent: (name: string, nodeId: string) => AgentSpec): Workflow {
  const nodes: WorkflowNode[] = def.nodes.map((n) => {
    const logo = n.render?.fields?.logo?.trim();
    const node: WorkflowNode = n.render
      ? {
          id: n.id,
          deps: n.deps,
          fn: renderNode(n.id, n.render),
          // The logo file is read before the run starts: a wrong path fails the run before the agent steps spend.
          ...(logo ? { preflight: async (ctx) => void (ctx.artifacts?.read && coverLogo((await ctx.artifacts.read(logo, { maxBytes: LOGO_MAX_BYTES })).data, `the logo ${logo}`)) } : {}),
        }
      : n.attach
        ? { id: n.id, deps: n.deps, fn: attachNode(n.id, n.attach) }
        : { id: n.id, deps: n.deps, agent: resolveAgent(n.agent ?? "", n.id) };
    const collect = (def.outputs ?? []).filter((o) => o.node === n.id && o.file).map((o) => o.file as string);
    if (collect.length) node.collect = collect;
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
  const outputs: WorkflowOutput[] = (def.outputs ?? []).map((o) => ({ node: o.node, type: o.type, ...(o.label ? { label: o.label } : {}), ...(o.fallback ? { fallback: o.fallback } : {}) }));
  return new Workflow(def.name, nodes, outputs.length ? { outputs } : {});
}

/**
 * An attach node's function: each listed image is copied into the trace as it is now (no model call,
 * nothing written in the workspace; unlike an agent's `file:` output, the file may be older than the
 * step). A file that cannot be taken in is named with the reason and the rest still go through; only
 * when none can is the step a failure.
 */
function attachNode(id: string, files: readonly string[]): NonNullable<WorkflowNode["fn"]> {
  return async (_inputs, ctx) => {
    if (!ctx.artifacts) throw new ValidationError(`node ${id} attaches files: run the workflow with an artifacts store (forge workflow run, the dashboard and forge mcp serve do)`);
    const artifacts: ArtifactRef[] = [];
    const unattached: UnattachedFile[] = [];
    for (const [i, file] of files.entries()) {
      try {
        artifacts.push(await ctx.artifacts.collect(file, { name: `${id}-${i + 1}-${file.split(/[\\/]/).pop() ?? file}` }));
      } catch (err) {
        unattached.push({ file, reason: errorMessage(err) });
      }
    }
    if (!artifacts.length) throw new ValidationError(`no file could be attached: ${unattached.map((u) => `${u.file}: ${u.reason}`).join("; ")}`);
    const output = `attached ${artifacts.length} of ${files.length}: ${artifacts.map((a) => `.forge/artifacts/${a.path}`).join(", ")}${unattached.length ? ` (not attached: ${unattached.map((u) => `${u.file} — ${u.reason}`).join("; ")})` : ""}`;
    return { output, artifacts, ...(unattached.length ? { unattached } : {}) };
  };
}

/**
 * A render node's function. A cover: fields from `from`'s JSON and the field templates, saved as
 * `<id>.svg`. Cards: see {@link planCards}, saved as `<id>-1.svg`, `<id>-2.svg`, … in order.
 */
function renderNode(id: string, spec: RenderSpec): NonNullable<WorkflowNode["fn"]> {
  return async (inputs, ctx) => {
    const templated: Record<string, string> = {};
    for (const [k, t] of Object.entries(spec.fields ?? {})) if (k !== "logo") templated[k] = renderTemplate(t, ctx.task, inputs);
    const size = spec.size ?? DEFAULT_COVER_SIZE;
    let logo: CoverLogo | undefined;
    if (spec.fields?.logo) {
      const file = spec.fields.logo.trim();
      if (!ctx.artifacts?.read) throw new ValidationError(`node ${id} draws a logo: run the workflow with an artifacts store (forge workflow run, the dashboard and forge mcp serve do)`);
      logo = coverLogo((await ctx.artifacts.read(file, { maxBytes: LOGO_MAX_BYTES })).data, `the logo ${file}`);
    }
    if (spec.template === "cards") {
      const { body, ...rest } = templated;
      const plan = planCardContents({ ...(spec.from !== undefined ? { from: { node: spec.from, text: inputs[spec.from] ?? "" } } : {}), ...(body !== undefined ? { body } : {}), fields: rest }, size, { logo: Boolean(logo) });
      if (!ctx.artifacts) throw new ValidationError(`node ${id} renders images: run the workflow with an artifacts store (forge workflow run, the dashboard and forge mcp serve do)`);
      const artifacts: ArtifactRef[] = [];
      const cut: number[] = [];
      for (const [i, card] of plan.cards.entries()) {
        // One card at a time, giving the event loop a turn in between: a stop or a timeout lands here.
        await new Promise((resolve) => setImmediate(resolve));
        if (ctx.signal?.aborted) throw new ForgeError("aborted", `stopped after ${i} of ${plan.cards.length} cards`);
        const drawn = renderCardSvg(card, { index: i + 1, count: plan.cards.length }, plan.fields, size, logo ? { logo } : {});
        if (drawn.cut) cut.push(i + 1);
        artifacts.push(await ctx.artifacts.save(`${id}-${i + 1}.svg`, drawn.svg, size));
      }
      const notes = [
        ...(cut.length ? [`${cut.length === 1 ? "card" : "cards"} ${cut.join(", ")} cut to fit ("…")`] : []),
        ...(plan.dropped ? [`${plan.dropped} ${plan.dropped === 1 ? "point" : "points"} left out (at most ${CARDS_MAX} cards, ${JSON_POINTS_MAX} points on a card)`] : []),
      ];
      const count = `${artifacts.length} ${artifacts.length === 1 ? "card" : "cards"}`;
      return { output: `${count} (${size.width}×${size.height}${plan.fields.title ? `: ${plan.fields.title.replace(/\n/g, " ")}` : ""}): ${artifacts.map((a) => `.forge/artifacts/${a.path}`).join(", ")}${notes.length ? `; ${notes.join("; ")}` : ""}`, artifacts };
    }
    const json = spec.from !== undefined ? jsonObjectIn(inputs[spec.from] ?? "") : undefined;
    const fields = { ...coverFields(json ?? {}), ...coverFields(templated) };
    if (!fields.title) {
      throw new ValidationError(
        spec.from !== undefined && !json
          ? `node ${spec.from}'s output has no JSON object: the cover needs at least {"title": "…"}`
          : `the cover has no title (${spec.from !== undefined ? `no "title" in ${spec.from}'s JSON` : "fields.title is empty"})`,
      );
    }
    if (!ctx.artifacts) throw new ValidationError(`node ${id} renders an image: run the workflow with an artifacts store (forge workflow run, the dashboard and forge mcp serve do)`);
    const ref = await ctx.artifacts.save(`${id}.svg`, renderCoverSvg(fields as CoverFields, size, logo ? { logo } : {}), size);
    return { output: `.forge/artifacts/${ref.path} (${size.width}×${size.height} cover: ${fields.title.replace(/\n/g, " ")})`, artifacts: [ref] };
  };
}

/**
 * What a workflow file names that is not there to use — a render step's logo that cannot be read — as
 * messages naming the step. The run checks the same before it starts (preflight); this says it before
 * anyone runs it (`forge doctor`, the dashboard's problems).
 */
export async function workflowFileProblems(def: WorkflowFile, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const n of def.nodes) {
    const logo = n.render?.fields?.logo?.trim();
    if (!logo) continue;
    try {
      coverLogo((await readWorkspaceImage(root, logo, { maxBytes: LOGO_MAX_BYTES })).data, `the logo ${logo}`);
    } catch (err) {
      out.push(`step ${n.id}: its logo cannot be used: ${errorMessage(err)}`);
    }
  }
  return out;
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
