import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent, type AgentSpec } from "../agents/index.js";
import { EventBus, type EventOf, type ForgeEvent } from "../core/events.js";
import { textOf } from "../core/types.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { fileArtifactStore } from "./artifacts.js";
import { checkpointPath, fileCheckpoint } from "./checkpoint.js";
import { resolveOutputs, Workflow, type NodeResult } from "./workflow.js";
import { buildWorkflow, parseWorkflowFile } from "./workflow-file.js";

// Issue #2: a workflow names the results it is for (text, images); they come first, in the order
// declared, and a step that did not succeed is stood in for by what it was given, marked partial.

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-outputs-")));
  await mkdir(join(dir, ".forge"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Agents answer by the marker at the start of their instructions; a handler may wait or throw. */
function setup(handlers: Record<string, (prompt: string) => string | Promise<string>>) {
  const provider = new ScriptedProvider(async (req) => {
    const marker = /^\[([\w-]+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "";
    const last = req.messages[req.messages.length - 1];
    const h = handlers[marker];
    if (!h) throw new Error(`no handler for ${marker}`);
    return h(last ? textOf(last) : "");
  });
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  return { runtime: new AgentRuntime({ provider, bus }), events, artifacts: fileArtifactStore({ root: dir, forgeDir: join(dir, ".forge") }) };
}
const agent = (name: string): AgentSpec => defineAgent({ name, instructions: `[${name}] You are ${name}.` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nodeEvents = (events: ForgeEvent[]) => events.filter((e): e is EventOf<"workflow.node"> => e.type === "workflow.node");

const PROMOTE = `
name: promote
nodes:
  - id: draft
    agent: copywriter
    prompt: "Write a post about: {{task}}"
  - id: review
    agent: editor
    deps: [draft]
    prompt: "Edit: {{draft}}"
  - id: cover-spec
    agent: designer
    deps: [draft]
    prompt: "Plan the cover of: {{draft}}"
  - id: cover
    deps: [cover-spec]
    render: { template: cover, from: cover-spec, size: 600x800, fields: { footer: "@shop · {{task}}" } }
outputs:
  - node: review
    label: Final post
  - { node: cover, type: image, label: Cover }
`;

describe("declared outputs", () => {
  it("come in the order declared, not the order the steps finished", async () => {
    const { runtime } = setup({
      slow: async () => {
        await sleep(40);
        return "slow result";
      },
      fast: () => "fast result",
    });
    const wf = new Workflow("two", [{ id: "slow", agent: agent("slow") }, { id: "fast", agent: agent("fast") }], { outputs: [{ node: "slow" }, { node: "fast" }] });
    const r = await wf.run(runtime, "go");
    expect(r.outputs?.map((o) => [o.node, o.status, o.text])).toEqual([
      ["slow", "final", "slow result"],
      ["fast", "final", "fast result"],
    ]);
    expect(r.output).toBe("slow result\n\nfast result");
  });

  it("render a cover from a step's JSON and keep it as an image of the trace", async () => {
    const { runtime, events, artifacts } = setup({
      copywriter: (p) => `Draft for ${p.replace("Write a post about: ", "")}`,
      editor: (p) => `Final: ${p.replace("Edit: ", "")}`,
      designer: () => 'Here is the plan:\n```json\n{"title": "春季新品 & 限时优惠", "subtitle": "<全场>八折", "theme": "mint"}\n```',
    });
    const wf = buildWorkflow(parseWorkflowFile(PROMOTE), agent);
    const r = await wf.run(runtime, "spring sale", { artifacts });
    expect(r.status).toBe("ok");
    expect(r.output).toBe("Final: Draft for spring sale");
    const [post, cover] = r.outputs ?? [];
    expect(post).toMatchObject({ node: "review", label: "Final post", type: "text", status: "final", from: "review" });
    expect(cover).toMatchObject({ node: "cover", type: "image", status: "final", from: "cover" });
    expect(cover?.artifacts).toEqual([{ path: `${r.traceId}/cover.svg`, mime: "image/svg+xml", bytes: expect.any(Number), width: 600, height: 800 }]);
    const svg = await readFile(join(dir, ".forge", "artifacts", r.traceId, "cover.svg"), "utf8");
    expect(svg).toContain('width="600" height="800"');
    expect(svg).toContain("&amp;");
    expect(svg).toContain("&lt;全场&gt;八折");
    expect(svg).toContain("@shop · spring sale");
    expect(svg).toContain("#EEFBF4"); // mint

    // The trace says what the workflow is for, and carries what those steps made.
    const start = events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");
    expect(start?.outputs).toEqual([
      { node: "review", type: "text", label: "Final post", fallback: ["draft"] },
      { node: "cover", type: "image", label: "Cover", fallback: ["cover-spec"] },
    ]);
    const ok = new Map(nodeEvents(events).filter((e) => e.status === "ok").map((e) => [e.node, e]));
    expect(ok.get("review")?.output).toBe("Final: Draft for spring sale");
    expect(ok.get("review")?.nodeRunId).toBe(r.nodes["review"]?.runId);
    expect(ok.get("draft")?.output).toBe("Draft for spring sale"); // review's stand-in
    expect(ok.get("cover")?.artifacts?.[0]?.path).toBe(`${r.traceId}/cover.svg`);
    expect(ok.get("cover-spec")?.output).toContain('"title"'); // cover's stand-in
    expect(events.at(-1)).toMatchObject({ type: "workflow.end", workflow: "promote", status: "ok" });
  });

  it("stand in a failed step's result with what it was given, marked partial (the run's output keeps only final ones)", async () => {
    const { runtime, events, artifacts } = setup({
      copywriter: () => "the draft",
      editor: () => {
        throw new Error("Overloaded (529)");
      },
      designer: () => '{"title": "Cover"}',
    });
    const r = await buildWorkflow(parseWorkflowFile(PROMOTE), agent).run(runtime, "x", { artifacts });
    expect(r.status).toBe("error");
    expect(r.outputs?.map((o) => ({ node: o.node, status: o.status, from: o.from, text: o.text }))).toEqual([
      { node: "review", status: "partial", from: "draft", text: "the draft" },
      { node: "cover", status: "final", from: "cover", text: undefined },
    ]);
    expect(r.outputs?.[0]?.reason).toMatch(/^review failed: editor ended with error: .*Overloaded \(529\)/);
    expect(r.output).toBe("");
    expect(nodeEvents(events).find((e) => e.node === "review" && e.status === "error")?.nodeRunId).toBe(r.nodes["review"]?.runId);
    expect(events.at(-1)).toMatchObject({ type: "workflow.end", status: "error" });
  });

  it("follow the rules: missing without a stand-in, left out when a condition skipped the step, no repeats", () => {
    const ok = (output: string, extra: Partial<NodeResult> = {}): NodeResult => ({ status: "ok", output, attempts: 1, durationMs: 1, ...extra });
    const results: Record<string, NodeResult> = {
      a: ok("A"),
      b: { status: "error", error: "boom", attempts: 1, durationMs: 1 },
      c: { status: "skipped", attempts: 0, durationMs: 0 }, // its condition was false
      d: { status: "skipped", error: "dependency did not succeed", attempts: 0, durationMs: 0 },
      img: ok("no image"),
    };
    const out = resolveOutputs(
      [
        { node: "a", type: "text", fallback: [] },
        { node: "b", type: "text", fallback: ["a"] }, // a is declared itself: not repeated
        { node: "c", type: "text", fallback: ["a"] },
        { node: "d", type: "text", fallback: ["b"] },
        { node: "img", type: "image", fallback: [] },
        { node: "e", type: "text", fallback: [] },
      ],
      results,
    );
    expect(out.map((o) => [o.node, o.status, o.reason ?? ""])).toEqual([
      ["a", "final", ""],
      ["b", "missing", "b failed: boom"],
      ["d", "missing", "d was skipped: dependency did not succeed"],
      ["img", "missing", "img finished without saving an image"],
      ["e", "missing", "e did not run"],
    ]);
  });

  it("are checked when the workflow is built", () => {
    const fn = () => "x";
    expect(() => new Workflow("w", [{ id: "a", fn }], { outputs: [{ node: "zz" }] })).toThrow(/unknown node "zz"/);
    expect(() => new Workflow("w", [{ id: "a", fn }], { outputs: [{ node: "a", fallback: ["a"] }] })).toThrow(/not another node/);
    expect(() => new Workflow("w", [{ id: "a", fn }], { outputs: [{ node: "a", type: "video" as "text" }] })).toThrow(/text or image/);
  });

  it("keep an image an agent step wrote in the workspace; a step that did not write it fails", async () => {
    let writes = true;
    const { runtime, artifacts } = setup({
      figure: async () => {
        if (writes) {
          await mkdir(join(dir, "out"), { recursive: true });
          await writeFile(join(dir, "out", "chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
        }
        return "the figure spec";
      },
    });
    const def = parseWorkflowFile(`
name: fig
nodes:
  - { id: figure, agent: figure }
outputs:
  - { node: figure, label: Spec }
  - { node: figure, type: image, label: Chart, file: out/chart.svg }
`);
    const r = await buildWorkflow(def, agent).run(runtime, "plot", { artifacts });
    expect(r.outputs?.map((o) => [o.label, o.status, o.text ?? o.artifacts?.[0]?.path])).toEqual([
      ["Spec", "final", "the figure spec"],
      ["Chart", "final", `${r.traceId}/figure-chart.svg`],
    ]);
    // Next time the agent writes nothing: the file on disk is from before the step, so the step failed.
    writes = false;
    const past = new Date(Date.now() - 60_000);
    await utimes(join(dir, "out", "chart.svg"), past, past);
    const again = await buildWorkflow(def, agent).run(runtime, "plot", { artifacts });
    expect(again.nodes["figure"]).toMatchObject({ status: "error" });
    expect(again.nodes["figure"]?.error).toMatch(/out\/chart\.svg was not written by this step/);
  });

  it("are copied into a resumed run's trace; a restored step whose image is gone runs again", async () => {
    const calls = { copywriter: 0, editor: 0, designer: 0 };
    let editorFails = true;
    const { runtime, artifacts } = setup({
      copywriter: () => (calls.copywriter++, "draft"),
      editor: () => {
        calls.editor++;
        if (editorFails) throw new Error("flaky");
        return "final";
      },
      designer: () => (calls.designer++, '{"title": "T"}'),
    });
    const wf = () => buildWorkflow(parseWorkflowFile(PROMOTE), agent);
    const checkpoint = fileCheckpoint(checkpointPath(join(dir, ".forge"), "promote", "t"), { workflow: "promote", task: "t" });
    const first = await wf().run(runtime, "t", { artifacts, checkpoint });
    expect(first.status).toBe("error");
    editorFails = false;
    const second = await wf().run(runtime, "t", { artifacts, checkpoint });
    expect(second.status).toBe("ok");
    expect(second.nodes["cover"]).toMatchObject({ restored: true });
    expect(second.outputs?.[1]?.artifacts?.[0]?.path).toBe(`${second.traceId}/cover.svg`);
    expect(await readFile(join(dir, ".forge", "artifacts", second.traceId, "cover.svg"), "utf8")).toContain("<svg");
    expect(calls).toEqual({ copywriter: 1, editor: 2, designer: 1 });

    // The checkpoint now points at the second trace's copy; remove it and resume once more.
    await rm(join(dir, ".forge", "artifacts", second.traceId), { recursive: true });
    const third = await wf().run(runtime, "t", { artifacts, checkpoint });
    expect(third.nodes["cover"]?.restored).toBeUndefined();
    expect(third.nodes["cover"]?.status).toBe("ok");
    expect(third.outputs?.[1]?.artifacts?.[0]?.path).toBe(`${third.traceId}/cover.svg`);
  });

  it("fail a render step clearly when its input has no JSON, or when nothing keeps images", async () => {
    const { runtime, artifacts } = setup({ copywriter: () => "d", editor: () => "e", designer: () => "Sorry, no cover today." });
    const r = await buildWorkflow(parseWorkflowFile(PROMOTE), agent).run(runtime, "x", { artifacts });
    expect(r.nodes["cover"]?.error).toMatch(/cover-spec's output has no JSON object/);
    expect(r.outputs?.[1]).toMatchObject({ node: "cover", status: "partial", from: "cover-spec", type: "text", text: "Sorry, no cover today." });
    const { runtime: rt2 } = setup({ copywriter: () => "d", editor: () => "e", designer: () => '{"title":"T"}' });
    const noStore = await buildWorkflow(parseWorkflowFile(PROMOTE), agent).run(rt2, "x");
    expect(noStore.nodes["cover"]?.error).toMatch(/artifacts store/);
  });
});

describe("workflow files with outputs and render steps", () => {
  const base = "name: w\nnodes:\n  - { id: a, agent: x }\n  - { id: spec, agent: x }\n";
  const bad = (extra: string) => () => parseWorkflowFile(base + extra);

  it("accept the short forms", () => {
    const wf = parseWorkflowFile(`${base}  - { id: img, deps: [spec], render: { template: cover, from: spec } }\noutputs: [a, { node: img, type: image, fallback: a }]\n`);
    expect(wf.outputs).toEqual([
      { node: "a", type: "text" },
      { node: "img", type: "image", fallback: ["a"] },
    ]);
    expect(wf.nodes[2]).toEqual({ id: "img", deps: ["spec"], render: { template: "cover", from: "spec" } });
    // fallback: [] turns stand-ins off.
    const none = buildWorkflow(parseWorkflowFile(`${base}outputs: [{ node: spec, fallback: [] }]\n`), agent);
    expect(none.outputs).toEqual([{ node: "spec", type: "text", fallback: [] }]);
  });

  it("refuse what would fail later or do something else than written", () => {
    expect(bad("outputs: []")).toThrow(/non-empty list/);
    expect(bad("outputs: [zz]")).toThrow(/node must be the id/);
    expect(bad("outputs: [{ node: a, kind: text }]")).toThrow(/unknown key "kind"/);
    expect(bad("outputs: [a, a]")).toThrow(/already declared/);
    expect(bad("outputs: [{ node: a, type: video }]")).toThrow(/text or image/);
    expect(bad("outputs: [{ node: a, label: '' }]")).toThrow(/label/);
    expect(bad("outputs: [{ node: a, fallback: [a] }]")).toThrow(/fallback/);
    expect(bad("outputs: [{ node: a, type: image }]")).toThrow(/needs file:/);
    expect(bad("outputs: [{ node: a, type: image, file: ../x.svg }]")).toThrow(/relative \.svg or \.png path/);
    expect(bad("outputs: [{ node: a, type: image, file: /etc/x.svg }]")).toThrow(/relative \.svg or \.png path/);
    expect(bad("outputs: [{ node: a, type: image, file: out/x.pdf }]")).toThrow(/relative \.svg or \.png path/);
    expect(bad("outputs: [{ node: a, file: out/x.svg }]")).toThrow(/goes with type: image/);
    expect(bad("  - { id: c, deps: [spec], render: { template: cover, from: spec } }\noutputs: [{ node: c, type: image, file: x.svg }]")).toThrow(/saves its own image/);
  });

  it("check render steps", () => {
    expect(bad("  - { id: c, agent: x, render: { template: cover, fields: { title: T } } }")).toThrow(/no agent or prompt/);
    expect(bad("  - { id: c, render: { template: poster, fields: { title: T } } }")).toThrow(/must be "cover"/);
    expect(bad("  - { id: c, render: { template: cover, from: spec } }")).toThrow(/from must be one of the node's deps/);
    expect(bad("  - { id: c, render: { template: cover } }")).toThrow(/needs a title/);
    expect(bad("  - { id: c, render: { template: cover, fields: { title: T, color: red } } }")).toThrow(/unknown field "color"/);
    expect(bad("  - { id: c, render: { template: cover, fields: { title: T, theme: neon } } }")).toThrow(/theme must be one of/);
    expect(bad("  - { id: c, render: { template: cover, fields: { title: T }, size: huge } }")).toThrow(/size must look like/);
    expect(bad("  - { id: c, render: { template: cover, fields: { title: T }, font: x } }")).toThrow(/unknown key "font"/);
    expect(bad("  - { id: c }")).toThrow(/agent must be an agent name \(or give the node a render: or attach: block\)/);
  });
});
