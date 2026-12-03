import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Forge } from "../forge.js";
import { textOf, type ModelRequest } from "../core/types.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { buildWorkflow, loadWorkflowFiles, parseWorkflowFile, renderTemplate } from "./workflow-file.js";

const YAML = `
name: report
description: research then write
concurrency: 2
nodes:
  - id: research
    agent: researcher
    prompt: "Collect facts for: {{task}}"
  - id: critique
    agent: critic
    deps: [research]
    prompt: "Find gaps in: {{research}}"
  - id: write
    agent: writer
    deps: [research, critique]
    when: { node: critique, notContains: "BLOCKER" }
    prompt: "Write about {{task}} using {{research}} and {{critique}} {{unknown}}"
`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-wf-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("workflow files", () => {
  it("parses and renders templates", () => {
    const wf = parseWorkflowFile(YAML, "report.yaml");
    expect(wf.nodes.map((n) => n.id)).toEqual(["research", "critique", "write"]);
    expect(wf.nodes[2]?.when).toEqual({ node: "critique", notContains: "BLOCKER" });
    expect(renderTemplate("a {{task}} b {{ x }} c {{y}}", "T", { x: "X" })).toBe("a T b X c {{y}}");
  });

  it("rejects invalid definitions precisely", () => {
    expect(() => parseWorkflowFile("name: x")).toThrow(/nodes/);
    expect(() => parseWorkflowFile("name: bad name\nnodes: [{id: a, agent: b}]")).toThrow(/name/);
    expect(() => parseWorkflowFile("name: x\nnodes: [{id: a}]")).toThrow(/agent/);
    expect(() => parseWorkflowFile("name: x\nnodes: [{id: a, agent: b, deps: c}]")).toThrow(/deps/);
    expect(() => parseWorkflowFile("name: x\nnodes: [{id: a, agent: b, when: {node: z, contains: q}}]")).toThrow(/when.node/);
    expect(() => parseWorkflowFile("name: x\nnodes: [{id: a, agent: b, deps: [c], when: {node: c}}]")).toThrow(/exactly one/);
    expect(() => parseWorkflowFile(": : :")).toThrow(/YAML|mapping/);
    // Each field's own message, so a typo is found without guessing.
    const bad: [string, RegExp][] = [
      ["- just a list", /must be a mapping/],
      ["name: x\nnodes: [5]", /nodes\[0\] must be a mapping/],
      ["name: x\nnodes: [{id: 'bad id', agent: b}]", /nodes\[0\]\.id must match/],
      ["name: x\nnodes: [{id: a, agent: b, prompt: 5}]", /prompt must be a string/],
      ["name: x\nnodes: [{id: a, agent: b, retries: -1}]", /retries must be a non-negative integer/],
      ["name: x\nnodes: [{id: a, agent: b, retries: 1.5}]", /retries must be a non-negative integer/],
      ["name: x\nnodes: [{id: a, agent: b, when: yes}]", /when needs \{ node, contains \| notContains \}/],
      ["name: x\nnodes: [{id: a, agent: b}, {id: c, agent: b, deps: [a], when: {node: a, contains: 5}}]", /when values must be strings/],
      ["name: x\nconcurrency: 0\nnodes: [{id: a, agent: b}]", /concurrency/],
    ];
    for (const [text, message] of bad) expect(() => parseWorkflowFile(text), text).toThrow(message);
  });

  it("retries a failed node as many times as the file says, and reports two files with one name", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "flaky.yaml"), "name: flaky\nnodes:\n  - id: fetch\n    agent: assistant\n    retries: 2\n");
    await writeFile(join(dir, ".forge", "workflows", "z-copy.yaml"), "name: flaky\nnodes:\n  - id: other\n    agent: assistant\n");
    const loaded = await loadWorkflowFiles(join(dir, ".forge", "workflows"));
    expect(loaded.workflows.map((w) => w.name)).toEqual(["flaky"]);
    expect(loaded.errors.map((e) => e.message)).toEqual([expect.stringMatching(/duplicate workflow name "flaky"/)]);
    let calls = 0;
    const provider = new ScriptedProvider(() => {
      calls++;
      if (calls < 3) throw new Error(`upstream hiccup ${calls}`);
      return "fetched";
    });
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false });
    try {
      const def = loaded.workflows[0];
      if (!def) throw new Error("missing workflow");
      const r = await buildWorkflow(def, (n) => forge.agent(n)).run(forge.runtime, "x");
      expect(r.status).toBe("ok");
      expect(r.nodes["fetch"]).toMatchObject({ status: "ok", attempts: 3, output: "fetched" });
      // One retry fewer than needed: the node fails with the last error.
      calls = 0;
      const once = parseWorkflowFile("name: once\nnodes:\n  - id: fetch\n    agent: assistant\n    retries: 1\n");
      const failed = await buildWorkflow(once, (n) => forge.agent(n)).run(forge.runtime, "x");
      expect(failed.status).toBe("error");
      expect(failed.nodes["fetch"]).toMatchObject({ status: "error", attempts: 2, error: expect.stringContaining("upstream hiccup 2") });
    } finally {
      await forge.close();
    }
  });

  it("runs through Forge with agents from definition files, honoring when-conditions", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    for (const a of ["researcher", "critic", "writer"]) {
      await writeFile(join(dir, ".forge", "agents", `${a}.md`), `---\nname: ${a}\n---\n[${a}] You are the ${a}.`);
    }
    await writeFile(join(dir, ".forge", "workflows", "report.yaml"), YAML);
    await writeFile(join(dir, ".forge", "workflows", "broken.yaml"), "name: broken\nnodes: []");
    const loaded = await loadWorkflowFiles(join(dir, ".forge", "workflows"));
    expect(loaded.workflows.map((w) => w.name)).toEqual(["report"]);
    expect(loaded.errors).toHaveLength(1);

    const prompts: Record<string, string> = {};
    const provider = new ScriptedProvider((req: ModelRequest) => {
      const who = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "?";
      prompts[who] = textOf(req.messages[0] ?? { role: "user", content: [] });
      return who === "researcher" ? "FACTS" : who === "critic" ? "looks fine" : "FINAL REPORT";
    });
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false });
    const def = loaded.workflows[0];
    if (!def) throw new Error("missing workflow");
    const r = await buildWorkflow(def, (n) => forge.agent(n)).run(forge.runtime, "churn");
    await forge.close();
    expect(r.status).toBe("ok");
    expect(r.output).toBe("FINAL REPORT");
    expect(prompts["researcher"]).toBe("Collect facts for: churn");
    expect(prompts["critic"]).toBe("Find gaps in: FACTS");
    expect(prompts["writer"]).toBe("Write about churn using FACTS and looks fine {{unknown}}");

    const blocked = new ScriptedProvider((req: ModelRequest) => (/^\[critic\]/.test(req.system[0]?.text ?? "") ? "BLOCKER: no data" : "x"));
    const forge2 = await Forge.open({ root: dir, provider: blocked, userSkills: false, bundledSkills: false });
    const r2 = await buildWorkflow(def, (n) => forge2.agent(n)).run(forge2.runtime, "churn");
    await forge2.close();
    expect(r2.nodes["write"]?.status).toBe("skipped");
  });
});

describe("review fixes (workflow node ids)", () => {
  it("runs nodes whose ids are Object.prototype property names", async () => {
    const { AgentRuntime, defineAgent } = await import("../agents/index.js");
    const def = parseWorkflowFile("name: wf\nnodes:\n  - id: constructor\n    agent: a\n  - id: report\n    agent: a\n    deps: [constructor]\n    prompt: 'Use {{constructor}}'\n");
    const provider = new ScriptedProvider((req: ModelRequest) => `saw: ${textOf(req.messages[0]?.content ?? [])}`);
    const wf = buildWorkflow(def, (n) => defineAgent({ name: n, instructions: "x" }));
    const r = await wf.run(new AgentRuntime({ provider }), "task");
    expect(r.nodes["constructor"]?.status).toBe("ok");
    expect(r.nodes["report"]?.status).toBe("ok");
    expect(r.output).toContain("Use saw:");
    expect(provider.calls).toHaveLength(2);
  });
});

describe("review fixes (checkpoint failures)", () => {
  it("reports a failed checkpoint save instead of claiming progress was saved", async () => {
    const { AgentRuntime, defineAgent } = await import("../agents/index.js");
    const def = parseWorkflowFile("name: wf\nnodes:\n  - id: a\n    agent: a\n");
    const wf = buildWorkflow(def, (n) => defineAgent({ name: n, instructions: "x" }));
    const checkpoint = {
      load: async () => undefined,
      save: async () => {
        throw new Error("disk full");
      },
    };
    const r = await wf.run(new AgentRuntime({ provider: new ScriptedProvider(["out"]) }), "task", { checkpoint });
    expect(r.checkpointError).toBe("disk full");
    const ok = await wf.run(new AgentRuntime({ provider: new ScriptedProvider(["out"]) }), "task", { checkpoint: { load: async () => undefined, save: async () => {} } });
    expect(ok.checkpointError).toBeUndefined();
  });
});

describe("workflow.start event", () => {
  it("records the task the user gave, once, before any node runs", async () => {
    const { AgentRuntime, defineAgent } = await import("../agents/index.js");
    const { EventBus } = await import("../core/events.js");
    const bus = new EventBus();
    const types: string[] = [];
    let start: unknown;
    bus.on("*", (e) => {
      types.push(e.type);
      if (e.type === "workflow.start") start = e;
    });
    const def = parseWorkflowFile("name: wf\nnodes:\n  - id: a\n    agent: a\n    prompt: 'Step one of {{task}}'\n  - id: b\n    agent: a\n    deps: [a]\n");
    const wf = buildWorkflow(def, (n) => defineAgent({ name: n, instructions: "x" }));
    await wf.run(new AgentRuntime({ provider: new ScriptedProvider(["out"]), bus }), "Q3 churn");
    expect(start).toMatchObject({ workflow: "wf", task: "Q3 churn", nodes: ["a", "b"] });
    expect(types.indexOf("workflow.start")).toBe(0);
    expect(types.filter((t) => t === "workflow.start")).toHaveLength(1);
  });
});
