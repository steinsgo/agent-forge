import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../cli/main.js";
import { Forge } from "../forge.js";
import { runEvalSuite } from "./runner.js";
import { parseEvalSuite } from "./suite.js";

// ROADMAP 154: an eval case can run a whole workflow and check what it delivered — its final text,
// and with `finalOutputs` which declared outputs came out final (not partial, not missing).

const PROMOTE = `name: promote
nodes:
  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }
  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}", kicker: Launch } }
outputs:
  - { node: review, label: Final post }
  - { node: cover, type: image, label: Cover }
`;

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-eval-wf-")));
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const open = () => Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });

describe("eval cases that run a workflow", () => {
  it("check the workflow's final text and outputs; agent cases in the same suite run as before", async () => {
    await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), PROMOTE);
    const suite = parseEvalSuite(
      [
        "name: pipeline",
        "workflow: promote",
        "cases:",
        "  - id: launch",
        "    task: Spring launch",
        "    expect:",
        '      - contains: "Edit: echo: Write a post about: Spring launch"',
        "      - finalOutputs: all",
        "      - maxCostUsd: 1",
        "  - id: named",
        "    task: Autumn",
        "    expect:",
        "      - finalOutputs: [Final post, cover]",
        "      - finalOutputs: [Teaser]",
        "  - id: plain",
        "    agent: assistant",
        "    task: hello",
        "    expect: [{ contains: hello }]",
      ].join("\n"),
    );
    const forge = await open();
    try {
      const r = await runEvalSuite(forge, suite);
      const byId = Object.fromEntries(r.cases.map((c) => [c.id, c]));
      expect(byId["launch"]).toMatchObject({ agent: "workflow:promote", workflow: "promote", status: "ok", pass: true, modelCalls: 2, turns: 2 });
      expect(byId["launch"]?.output).toBe("echo: Edit: echo: Write a post about: Spring launch");
      expect(byId["launch"]?.checks.map((c) => c.detail)).toContain("finalOutputs all: final");
      expect(byId["launch"]?.outputs).toEqual([
        { node: "review", label: "Final post", type: "text", status: "final" },
        { node: "cover", label: "Cover", type: "image", status: "final" },
      ]);
      expect(byId["named"]?.pass).toBe(false);
      expect(byId["named"]?.checks.map((c) => [c.detail, c.pass])).toEqual([
        ["status ok: ended ok", true],
        ["finalOutputs Final post, cover: final", true],
        ["finalOutputs Teaser: Teaser is not among this run's outputs", false],
      ]);
      expect(byId["plain"]).toMatchObject({ agent: "assistant", pass: true });
      expect(byId["plain"]).not.toHaveProperty("workflow");
    } finally {
      await forge.close();
    }
  });

  it("a pipeline whose step fails: the stand-in is partial, the case fails and says why", async () => {
    const io = { out: () => {}, err: () => {}, cwd: dir, env: {}, color: false };
    expect(await main(["init", "--template", "promo"], io)).toBe(0);
    await mkdir(join(dir, ".forge", "evals"), { recursive: true });
    await writeFile(join(dir, ".forge", "evals", "promo.yaml"), "name: promo\nworkflow: promote\ncases:\n  - id: spring\n    task: Spring launch\n    expect:\n      - finalOutputs: [Cover]\n");
    const forge = await open();
    try {
      const { suites } = await (await import("./suite.js")).loadEvalSuites(join(dir, ".forge", "evals"));
      const r = await runEvalSuite(forge, suites.find((s) => s.name === "promo") as never);
      const c = r.cases[0];
      expect(c?.status).toBe("error");
      expect(c?.error).toMatch(/^cover: /);
      expect(c?.checks.map((x) => x.pass)).toEqual([false, false]);
      expect(c?.checks[1]?.detail).toMatch(/^finalOutputs Cover: Cover is partial — cover failed: /);
    } finally {
      await forge.close();
    }
  });

  it("is checked up front: unknown workflows, agent and workflow together, turns, finalOutputs on an agent case", async () => {
    const forge = await open();
    try {
      await expect(runEvalSuite(forge, parseEvalSuite("name: s\nworkflow: nope\ncases:\n  - {id: a, task: x}\n"))).rejects.toThrow('suite "s": no workflow "nope" in .forge/workflows');
    } finally {
      await forge.close();
    }
    const bad = (text: string) => () => parseEvalSuite(text, "x.yaml");
    expect(bad("name: s\ncases:\n  - {id: a, task: x, agent: a, workflow: w}\n")).toThrow("give either agent or workflow, not both");
    expect(bad("name: s\nworkflow: w\ncases:\n  - {id: a, turns: [one, two]}\n")).toThrow("cases[0] runs workflow w: it takes one task, not turns");
    expect(bad("name: s\ncases:\n  - {id: a, task: x, expect: [{finalOutputs: all}]}\n")).toThrow("cases[0]: finalOutputs is for a case that runs a workflow");
    expect(bad("name: s\nworkflow: w\ncases:\n  - {id: a, task: x, expect: [{finalOutputs: []}]}\n")).toThrow(/finalOutputs must be a non-empty string or a list of them/);
    // A case that names an agent in a workflow suite runs the agent.
    expect(parseEvalSuite("name: s\nworkflow: w\ncases:\n  - {id: a, task: x, agent: helper}\n").cases[0]).toEqual({ id: "a", task: "x", agent: "helper", expect: [] });
  });
});

describe("workflow eval cases after the review (R18)", () => {
  it("check the text the run delivered, a partial stand-in's included", async () => {
    await writeFile(join(dir, ".forge", "workflows", "post.yaml"), "name: post\nnodes:\n  - { id: draft, agent: assistant }\n  - { id: review, agent: assistant, deps: [draft] }\noutputs:\n  - { node: review, label: Final post, fallback: [draft] }\n");
    const { ScriptedProvider } = await import("../providers/scripted.js");
    // The review step (its prompt holds the draft) fails; the draft stands in for the final post.
    const provider = new ScriptedProvider((req) => {
      if (JSON.stringify(req.messages).includes("DRAFT")) throw new Error("the model API is down");
      return "DRAFT: TODO add the price";
    });
    const forge = await Forge.open({ root: dir, provider, userSkills: false, bundledSkills: false });
    try {
      const suite = parseEvalSuite("name: s\nworkflow: post\ncases:\n  - id: c\n    task: Spring\n    expect: [{ notContains: TODO }]\n");
      const [c] = (await runEvalSuite(forge, suite)).cases;
      expect(c?.outputs).toEqual([{ node: "review", label: "Final post", type: "text", status: "partial" }]);
      expect(c?.output).toBe("DRAFT: TODO add the price");
      expect(c?.checks.find((k) => k.detail.startsWith("notContains"))?.pass).toBe(false);
    } finally {
      await forge.close();
    }
  });

  it("record the workflows and the models their steps ran on, so runs on other models are not compared as equal", async () => {
    await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), PROMOTE);
    const suite = parseEvalSuite("name: s\nworkflow: promote\ncases:\n  - id: c\n    task: Spring\n");
    const forge = await open();
    try {
      const a = await runEvalSuite(forge, suite);
      const b = await runEvalSuite(forge, suite, { model: "claude-haiku-5-5" });
      expect(a.settings).not.toHaveProperty("agent");
      expect(a.settings).toMatchObject({ workflows: "promote", stepModels: expect.stringMatching(/^promote: draft=[\w.-]+, review=[\w.-]+$/) });
      expect(b.settings).toMatchObject({ model: "claude-haiku-5-5", stepModels: "promote: draft=claude-haiku-5-5, review=claude-haiku-5-5" });
      const { settingsDiff } = await import("./store.js");
      expect(settingsDiff(a.settings, b.settings).some((d) => d.startsWith("stepModels "))).toBe(true);
    } finally {
      await forge.close();
    }
  });
});
