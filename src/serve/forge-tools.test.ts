import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Forge } from "../forge.js";
import { forgeMcpTools } from "./forge-tools.js";

let dir: string;
let forge: Forge | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-serve-"));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  await mkdir(join(dir, ".forge", "skills", "release-notes"), { recursive: true });
  await writeFile(join(dir, ".forge", "agents", "helper.md"), "---\nname: helper\ndescription: Answers questions about the project\n---\nYou help.\n");
  await writeFile(
    join(dir, ".forge", "workflows", "pair.yaml"),
    "name: pair\ndescription: draft then polish\nnodes:\n  - id: draft\n    agent: helper\n  - id: polish\n    agent: assistant\n    deps: [draft]\n    prompt: 'Polish: {{draft}}'\n",
  );
  await writeFile(
    join(dir, ".forge", "skills", "release-notes", "SKILL.md"),
    "---\nname: release-notes\ndescription: Write release notes from a list of merged changes\n---\nGroup changes by feature, fix and breaking change.\n",
  );
});
afterEach(async () => {
  await forge?.close();
  forge = undefined;
  await rm(dir, { recursive: true, force: true });
});

const open = async () => (forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false }));

describe("forge as MCP tools", () => {
  it("runs agents and workflows through the workspace (traced, metered, marked simulated offline)", async () => {
    const f = await open();
    const served = await forgeMcpTools(f);
    expect(served.tools.map((t) => t.name)).toEqual([
      "run_agent", "list_agents", "run_workflow", "list_workflows", "compare_runs", "search_memory", "remember", "list_skills", "load_skill", "read_skill_resource", "cost_report",
    ]);
    const runSpec = served.tools.find((t) => t.name === "run_agent");
    expect(runSpec?.description).toContain("helper — Answers questions about the project");
    expect((runSpec?.inputSchema as unknown as { properties: { agent: { enum: string[] } } }).properties.agent.enum).toEqual(["assistant", "helper"]);

    const r = await served.call("run_agent", { task: "what is this project?", agent: "helper" });
    expect(r.isError).toBe(false);
    expect(r.content).toMatch(/^echo: /);
    expect(r.content).toMatch(/\[forge: ok · 1 turn · 1 model call · \$[\d.]+ \(simulated: offline provider\) · trace trace_/);

    const wf = await served.call("run_workflow", { workflow: "pair", task: "the README" });
    expect(wf.isError).toBe(false);
    expect(wf.content).toContain("nodes: draft: ok; polish: ok");

    const workflows = JSON.parse((await served.call("list_workflows", {})).content) as { workflows: { name: string; steps: { id: string }[] }[] };
    expect(workflows.workflows[0]?.steps.map((s) => s.id)).toEqual(["draft", "polish"]);

    const report = JSON.parse((await served.call("cost_report", {})).content) as Record<string, number>;
    expect(report["realCalls"]).toBe(0);
    expect(report["simulatedCalls"]).toBe(3);
  });

  it("keeps callers to the offered tools and agents, and rejects bad input without throwing", async () => {
    const f = await open();
    const served = await forgeMcpTools(f, { tools: ["run_agent", "list_agents"], agents: ["helper"] });
    expect(served.tools.map((t) => t.name)).toEqual(["run_agent", "list_agents"]);
    expect((await served.call("run_agent", { task: "hi", agent: "assistant" })).content).toContain('Unknown agent "assistant"');
    expect((await served.call("run_agent", { task: "hi" })).content).toMatch(/^echo: hi/); // default: the first offered agent
    expect((await served.call("run_agent", { task: 42 })).content).toBe('Invalid input: "task" must be a string');
    expect((await served.call("remember", { text: "x" })).isError).toBe(true);
    const agents = JSON.parse((await served.call("list_agents", {})).content) as { name: string }[];
    expect(agents.map((a) => a.name)).toEqual(["helper"]);
    await expect(forgeMcpTools(f, { tools: ["run_everything"] })).rejects.toThrow(/unknown forge MCP tool "run_everything"/);
    await expect(forgeMcpTools(f, { agents: ["ghost"] })).rejects.toThrow(/unknown agent "ghost"/);
  });

  it("shares memory and skills with forge agents", async () => {
    const f = await open();
    const served = await forgeMcpTools(f);
    const added = await served.call("remember", { text: "Deploys happen on Tuesdays", kind: "fact", tags: ["ops"] });
    expect(added.content).toMatch(/^Remembered mem_/);
    const hits = await served.call("search_memory", { query: "when do deploys happen" });
    expect(hits.content).toContain("(fact, global, #ops) Deploys happen on Tuesdays");
    // What the client stored is what forge agents recall.
    expect((await f.memory.search({ query: "deploys Tuesday" }))[0]?.record.source).toEqual({ agent: "mcp-client" });

    const skills = JSON.parse((await served.call("list_skills", {})).content) as { name: string }[];
    expect(skills.map((s) => s.name)).toEqual(["release-notes"]);
    expect((await served.call("load_skill", { name: "release-notes" })).content).toContain("Group changes by feature");
    expect((await served.call("load_skill", { name: "nope" })).isError).toBe(true);
  });

  it("stops a run when the client cancels it", async () => {
    const f = await open();
    const served = await forgeMcpTools(f);
    const controller = new AbortController();
    controller.abort(new Error("client cancelled"));
    const r = await served.call("run_agent", { task: "long job" }, controller.signal);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('status "aborted"');
  });

  it("gives the skill on every load_skill call, and --agents must cover the agents' delegates", async () => {
    await writeFile(join(dir, ".forge", "agents", "lead.md"), "---\nname: lead\ndelegates: [helper]\n---\nLead.\n");
    const f = await open();
    const served = await forgeMcpTools(f);
    expect((await served.call("load_skill", { name: "release-notes" })).content).toContain("Group changes by feature");
    expect((await served.call("load_skill", { name: "release-notes" })).content).toContain("Group changes by feature");
    await expect(forgeMcpTools(f, { agents: ["lead"] })).rejects.toThrow(/agent "lead" delegates to helper, which --agents does not include/);
    expect((await forgeMcpTools(f, { agents: ["lead", "helper"] })).tools.length).toBeGreaterThan(0);
  });

  it("offers the workspace's skills as prompts (slash commands in MCP clients)", async () => {
    const f = await open();
    const served = await forgeMcpTools(f);
    expect(served.prompts?.list()).toEqual([
      { name: "release-notes", description: "Write release notes from a list of merged changes", arguments: [{ name: "task", description: "What to do with this skill (optional)", required: false }] },
    ]);
    const got = await served.prompts?.get("release-notes", { task: "v2.3" });
    expect(got?.messages[0]?.content.text).toMatch(/^Follow the "release-notes" skill below for this task: v2\.3\.\n\n<skill name="release-notes">\nGroup changes by feature/);
    await expect(served.prompts?.get("ghost", {})).rejects.toThrow(/unknown prompt "ghost"/);
    expect((await forgeMcpTools(f, { prompts: false })).prompts).toBeUndefined();
  });
});

