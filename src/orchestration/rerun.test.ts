import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import type { EventOf, ForgeEvent } from "../core/events.js";
import type { StartRunResponse, TraceResponse } from "../dashboard/api-types.js";
import { startDashboard, type DashboardHandle } from "../dashboard/server.js";
import { Forge } from "../forge.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { forgeMcpTools } from "../serve/forge-tools.js";
import { workspacePaths } from "../storage/workspace.js";
import { readTrace } from "../tracing/recorder.js";
import { checkEditsRestorable, checkSettingsRun, EDIT_MAX, givenAgain, givenStillFits, parseGiven, parseStepNotes, planEdits, progressWorthKeeping, recordedWorkflowRun, stepsRunning, stepsToRerun, type RecordedWorkflowRun } from "./rerun.js";

// Running steps of a finished workflow run again (ROADMAP 149): the chosen steps and the ones after
// them run; every other step's result — its text and its images — comes from the run's trace.

const PROMOTE = `name: promote
nodes:
  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }
  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }
  - { id: hashtags, agent: assistant, deps: [draft], prompt: "Hashtags for: {{draft}}" }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}", kicker: Launch } }
outputs:
  - { node: review, label: Final post }
  - { node: cover, type: image, label: Cover }
`;

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-rerun-")));
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), PROMOTE);
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});
function testIo(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false, stdout, stderr };
}
interface RunJson {
  status: string;
  output: string;
  traceId: string;
  modelCalls: number;
  nodes: Record<string, { status: string; restored?: boolean; artifacts?: { path: string }[]; output?: string; byHand?: string }>;
}
const run = async (...args: string[]): Promise<RunJson> => {
  const io = testIo();
  const code = await main(["workflow", "run", "promote", ...args, "--provider", "echo", "--json"], io);
  if (code !== 0) throw new Error(io.stderr.join("\n"));
  return JSON.parse(io.stdout.join("\n")) as RunJson;
};
const fails = async (...args: string[]): Promise<string> => {
  const io = testIo();
  expect(await main(["workflow", "run", "promote", ...args, "--provider", "echo"], io)).toBe(1);
  return io.stderr.join("\n");
};
const start = (events: ForgeEvent[]) => events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");

describe("forge workflow run --rerun", () => {
  it("runs the step and the ones after it; the rest, images included, comes from the last run", async () => {
    const first = await run("Spring launch");
    expect(first.modelCalls).toBe(3);
    const again = await run("Spring launch", "--rerun", "review", "--note", "review=shorter please");
    expect(again.modelCalls).toBe(1);
    expect(Object.entries(again.nodes).map(([id, n]) => [id, n.status, n.restored === true])).toEqual([
      ["draft", "ok", true],
      ["hashtags", "ok", true],
      ["cover", "ok", true],
      ["review", "ok", false],
    ]);
    expect(again.output).toBe("echo: Edit: echo: Write a post about: Spring launch\n\nNote for this run: shorter please");
    // The cover was copied into the new trace, so pruning the first run does not take it away.
    expect(again.nodes["cover"]?.artifacts?.[0]?.path).toBe(`${again.traceId}/cover.svg`);
    expect(await readdir(join(dir, ".forge", "artifacts", again.traceId))).toEqual(["cover.svg"]);
    const events = await readTrace(workspacePaths(dir), again.traceId);
    expect(start(events)).toMatchObject({ rerunOf: { traceId: first.traceId, steps: ["review"] }, notes: { review: "shorter please" } });

    // A re-run of the re-run: its restored steps carry their outputs, so nothing runs that need not.
    const third = await run("Spring launch", "--rerun", "hashtags");
    expect(third.modelCalls).toBe(1);
    expect(third.output).toContain("Note for this run: shorter please"); // review was reused, note and all
    // A step's dependents run again with it.
    const fromDraft = await run("Spring launch", "--rerun", "draft");
    expect(fromDraft.modelCalls).toBe(3);
    expect(Object.values(fromDraft.nodes).every((n) => !n.restored)).toBe(true);
  });

  it("--trace picks the run (the task may be left out); mistakes are explained", async () => {
    const first = await run("Spring launch");
    await run("Spring launch", "--rerun", "review");
    const picked = await run("--rerun", "hashtags", "--trace", first.traceId);
    expect(picked.modelCalls).toBe(1);
    expect(start(await readTrace(workspacePaths(dir), picked.traceId))?.rerunOf).toEqual({ traceId: first.traceId, steps: ["hashtags"] });

    expect(await fails("Spring launch", "--rerun", "nope")).toContain('no step "nope" in this workflow (its steps: draft, review, hashtags, cover)');
    expect(await fails("Other task", "--rerun", "review")).toContain("no finished run of promote with this task (run it first, or pick one with --trace <id>)");
    expect(await fails("Other task", "--rerun", "review", "--trace", first.traceId)).toContain("ran another task: leave the task out to use its own");
    expect(await fails("Spring launch", "--rerun", "review", "--resume")).toContain("--rerun / --edit and --resume exclude each other");
    expect(await fails("Spring launch", "--rerun", "review", "--note", "cover=darker")).toContain("cover is not an agent step of this workflow: it has no prompt to add a note to");
    expect(await fails("Spring launch", "--rerun", "review", "--note", "hashtags=more")).toContain("hashtags does not run in this run (reused, edited or given)");
    expect(await fails("Spring launch", "--trace", first.traceId)).toContain("--trace picks the run --rerun or --edit starts from");
  });

  it("a note works on a plain run too; an unfinished run and steps the trace has no output for are handled", async () => {
    const noted = await run("Spring launch", "--note", "draft=mention the date");
    expect(noted.output).toContain("Note for this run: mention the date");

    // A trace without workflow.end: still going, or its process died — that is what --resume is for.
    const file = join(dir, ".forge", "traces", `${noted.traceId}.jsonl`);
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    await writeFile(file, `${lines.filter((l) => !l.includes('"workflow.end"')).join("\n")}\n`);
    expect(await fails("Spring launch", "--rerun", "review", "--trace", noted.traceId)).toContain("has not finished");

    // An older trace whose step events carry no output, and whose runs are not in it: those steps run again.
    const plain = await run("Autumn launch");
    const old = join(dir, ".forge", "traces", `${plain.traceId}.jsonl`);
    const stripped = (await readFile(old, "utf8"))
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e["type"] !== "run.end")
      .map((e) => (e["type"] === "workflow.node" ? { ...e, output: undefined } : e));
    await writeFile(old, `${stripped.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const recorded = recordedWorkflowRun(await readTrace(workspacePaths(dir), plain.traceId));
    expect(Object.keys(recorded?.nodes ?? {})).toEqual([]);
    expect((await run("--rerun", "hashtags", "--trace", plain.traceId)).modelCalls).toBe(3);
  });
});

describe("forge mcp serve: run_workflow with rerun_steps", () => {
  it("redoes the steps asked for with their notes, reusing the rest of the last run", async () => {
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });
    try {
      const served = await forgeMcpTools(forge);
      const none = await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"] });
      expect(none).toEqual({ content: 'No finished run of workflow "promote" with this task: run it first.', isError: true });
      const first = await served.call("run_workflow", { workflow: "promote", task: "Spring launch" });
      expect(first.content).toContain("· 3 model calls ·");
      const again = await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"], notes: { review: "shorter" } });
      expect(again.isError).toBe(false);
      expect(again.content).toContain("## Final post (review)\necho: Edit: echo: Write a post about: Spring launch\n\nNote for this run: shorter");
      expect(again.content).toMatch(/ran again: review; reused from trace trace_\w+: draft, hashtags, cover\n\[forge: ok · 1 model call ·/);
      expect(await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: "review" })).toEqual({ content: 'Invalid input: "rerun_steps" must be a list of step ids', isError: true });
      // compare_runs: the re-run against the run it re-ran — the changed lines, the reused cover.
      const id = (text: string) => /trace (trace_\w+)\]$/.exec(text)?.[1] ?? "";
      const cmp = await served.call("compare_runs", { a: id(again.content) });
      expect(cmp.isError).toBe(false);
      const c = JSON.parse(cmp.content) as { a: { traceId: string }; b: { traceId: string; rerunOf: string }; outputs: { label: string; same: boolean; reused?: string; changes?: string[] }[] };
      expect([c.a.traceId, c.b.traceId, c.b.rerunOf]).toEqual([id(first.content), id(again.content), id(first.content)]);
      expect(c.outputs.find((o) => o.label === "Final post")?.changes).toContain("+Note for this run: shorter");
      expect(c.outputs.find((o) => o.label === "Cover")).toMatchObject({ same: true, reused: "B reused A's" });
      expect(await served.call("compare_runs", { a: id(first.content) })).toEqual({ content: `Invalid input: trace ${id(first.content)} is not a re-run: give "b", the other run's trace id`, isError: true });
      expect((await served.call("compare_runs", { a: "../etc/passwd" })).isError).toBe(true);
      // Another effort for one step, this run only: the trace records it, and compare_runs names it.
      const tried = await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"], settings: { review: { effort: "low" } } });
      expect(tried.isError).toBe(false);
      const triedCmp = JSON.parse((await served.call("compare_runs", { a: id(tried.content) })).content) as { settingsDiffer?: string[] };
      expect(triedCmp.settingsDiffer?.some((d) => d.startsWith("review: ") && d.endsWith("· effort low"))).toBe(true);
      expect((await served.call("run_workflow", { workflow: "promote", task: "Spring launch", settings: { cover: { model: "x" } } })).content).toContain("cover is not an agent step");
      // A setting for a step that does not run (reused here) is refused, as a note for it is.
      expect((await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"], settings: { draft: { effort: "low" } } })).content).toContain(
        "draft does not run in this run (reused, edited or given): a model or effort set for it would not be used",
      );
      const cliIo = testIo();
      expect(await main(["workflow", "run", "promote", "Spring launch", "--rerun", "review", "--node-effort", "draft=low", "--provider", "echo"], cliIo)).toBe(1);
      expect(cliIo.stderr.join("\n")).toContain("draft does not run in this run");
      // The effort set for the tried run carries on into re-runs of it; starting from the first run leaves it behind.
      const carried = await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["hashtags"] });
      const settingsOf = async (text: string) => ((await readTrace(forge.paths, id(text))).find((e) => e.type === "workflow.start") as { settings?: Record<string, { effort?: string }> }).settings;
      expect((await settingsOf(carried.content))?.["review"]?.effort).toBe("low");
      const fresh = await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"], trace: id(first.content) });
      expect(fresh.isError).toBe(false);
      expect(fresh.content).toContain(`reused from trace ${id(first.content)}`);
      expect((await settingsOf(fresh.content))?.["review"]?.effort).toBeUndefined();
      expect(await served.call("run_workflow", { workflow: "promote", task: "Spring launch", trace: id(first.content) })).toEqual({ content: 'Invalid input: "trace" picks the run rerun_steps or edits start from', isError: true });
      expect(await served.call("run_workflow", { workflow: "promote", task: "Autumn", rerun_steps: ["review"], trace: id(first.content) })).toEqual({ content: `Invalid input: trace ${id(first.content)} ran another task: give its own task`, isError: true });
      expect((await served.call("run_workflow", { workflow: "promote", task: "Spring launch", rerun_steps: ["review"], trace: "../x" })).content).toContain("is not a trace id");
    } finally {
      await forge.close();
    }
  });
});

describe("re-runs after the review (R17)", () => {
  it("reuses render steps that are no declared output, and says exactly what runs again", async () => {
    await writeFile(
      join(dir, ".forge", "workflows", "plain.yaml"),
      'name: plain\nnodes:\n  - { id: spec, agent: assistant, prompt: "Spec: {{task}}" }\n  - id: cover\n    deps: [spec]\n    render: { template: cover, fields: { title: "{{task}}" } }\n  - { id: caption, agent: assistant, deps: [cover], prompt: "Caption for {{cover}}" }\n  - { id: tags, agent: assistant, prompt: "Tags: {{task}}" }\n',
    );
    const run = async (...args: string[]) => {
      const io = testIo();
      expect(await main(["workflow", "run", "plain", ...args, "--provider", "echo", "--json"], io)).toBe(0);
      return { out: JSON.parse(io.stdout.join("\n")) as RunJson, err: io.stderr };
    };
    const first = await run("Spring");
    expect(first.out.modelCalls).toBe(3);
    const again = await run("Spring", "--rerun", "tags");
    expect(again.out.modelCalls).toBe(1);
    expect(again.err).toContain(`running again: tags (reusing spec, cover, caption from ${first.out.traceId})`);
  });

  it("keeps outputs of any length across re-runs of re-runs, and takes the newest run that finished", async () => {
    const long = `Launch ${"x".repeat(210_000)}`;
    expect((await run(long)).modelCalls).toBe(3);
    expect((await run(long, "--rerun", "hashtags")).modelCalls).toBe(1);
    // The draft and review are restored from the re-run's own trace (their runs are in the first one).
    const third = await run(long, "--rerun", "hashtags");
    expect(third.modelCalls).toBe(1);

    // A newer run of the task whose trace never ended (still going, or its process died) is passed over.
    const unfinished = await run(long);
    const file = join(dir, ".forge", "traces", `${unfinished.traceId}.jsonl`);
    await writeFile(file, (await readFile(file, "utf8")).split("\n").filter((l) => !l.includes('"workflow.end"')).join("\n"));
    const picked = await run(long, "--rerun", "review");
    expect(start(await readTrace(workspacePaths(dir), picked.traceId))?.rerunOf?.traceId).toBe(third.traceId);
  });

  it("does not replace the saved progress of another run of the task that stopped part-way", async () => {
    const earlier = await run("Spring launch");
    // The promo template's cover step fails offline: that later run ends, and its progress is saved for a resume.
    const io = testIo();
    expect(await main(["init", "--template", "promo", "--force"], io)).toBe(0);
    expect(await main(["workflow", "run", "promote", "Spring launch", "--provider", "echo"], testIo())).toBe(1);
    expect(await fails("--trace", earlier.traceId, "--rerun", "review")).toContain("a run of promote with this task stopped part-way and its progress is saved: finish it first (--resume), then re-run steps");
    // From the run that owns that progress, a re-run replaces it (R20): the refusal is not given.
    expect(await fails("Spring launch", "--rerun", "review")).not.toContain("stopped part-way");
  });
});

describe("a note through a failed re-run and its retry (R17)", () => {
  it("the retry adds the note again: it is saved with the run's progress", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    for (const name of ["writer", "editor"]) {
      await writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\ntools: []\nskills: false\nmemory: false\n---\n[${name}] Do your part.\n`);
    }
    await writeFile(join(dir, ".forge", "workflows", "post.yaml"), "name: post\nnodes:\n  - { id: draft, agent: writer }\n  - { id: review, agent: editor, deps: [draft] }\noutputs:\n  - review\n");
    const editorPrompts: string[] = [];
    const provider = new ScriptedProvider(async (req) => {
      const agent = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "?";
      if (agent !== "editor") return `${agent}: done`;
      const last = req.messages.at(-1);
      editorPrompts.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
      if (editorPrompts.length === 2) throw new Error("the model is overloaded");
      return "editor: done";
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const post = async (body: unknown) => (await (await fetch(`${dash!.url}/api/workflows/post/runs`, { method: "POST", headers, body: JSON.stringify(body) })).json()) as StartRunResponse & { error?: string };
    const finished = async (traceId: string) => {
      for (let i = 0; i < 300; i++) {
        const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
        if (t.events.some((e) => e.type === "workflow.end") && !t.stoppable) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("the run did not finish");
    };
    const first = await post({ task: "Launch day" });
    await finished(first.traceId);
    const rerun = await post({ rerun: { trace: first.traceId, steps: ["review"] }, notes: { review: "warmer" } });
    await finished(rerun.traceId); // the review fails this time: its progress (and the note) are saved
    const retry = await post({ task: "Launch day", resume: true });
    expect(retry.resumed).toBe(true);
    const t = await finished(retry.traceId);
    expect(editorPrompts).toHaveLength(3);
    expect(editorPrompts[2]).toContain("Note for this run: warmer");
    expect(t.events.find((e) => e.type === "workflow.start")).toMatchObject({ notes: { review: "warmer" } });
    // A new note is for a new run or a re-run, not a retry.
    expect((await post({ task: "Launch day", resume: true, notes: { review: "x" } })).error).toBeDefined();
  });
});

describe("the steps that run, for notes and settings (R24)", () => {
  const nodes = [{ id: "research" }, { id: "draft", deps: ["research"] }, { id: "review", deps: ["draft"] }, { id: "cover", deps: ["draft"] }];
  const ok = { status: "ok" as const, attempts: 1, durationMs: 0, output: "x" };
  it("in a re-run, a step that failed in the recorded run runs again too; in a resume, what did not finish", () => {
    // research failed: only nothing is reused, so research runs again although only review was named.
    const failed = { workflow: "w", task: "t", nodes: {}, ended: true } as RecordedWorkflowRun;
    expect(stepsRunning(nodes, { recorded: failed, again: ["review"] }, {})).toEqual(["research", "draft", "review", "cover"]);
    expect(() => checkSettingsRun({ research: { effort: "low" } }, stepsRunning(nodes, { recorded: failed, again: ["review"] }, {}))).not.toThrow();
    // All ok: only the step named and what follows it; a given or edited step does not run.
    const done = { workflow: "w", task: "t", nodes: { research: ok, draft: ok, review: ok, cover: ok }, ended: true } as RecordedWorkflowRun;
    expect(stepsRunning(nodes, { recorded: done, again: ["review"] }, {})).toEqual(["review"]);
    expect(stepsRunning(nodes, { recorded: done, again: ["review", "cover"] }, {}, ["draft"])).toEqual(["review", "cover"]);
    expect(stepsRunning(nodes, {}, { draft: "mine" })).toEqual(["research", "review", "cover"]);
    // A resume: the steps whose saved result is not ok.
    expect(stepsRunning(nodes, { saved: { research: ok, draft: ok, review: { status: "error" } } }, {})).toEqual(["review", "cover"]);
    expect(() => checkSettingsRun({ draft: { effort: "low" } }, stepsRunning(nodes, { saved: { research: ok, draft: ok } }, {}))).toThrow("draft does not run in this run");
  });
});

describe("re-run helpers", () => {
  it("adds the steps after the chosen ones, in the workflow's order", () => {
    const nodes = [{ id: "a" }, { id: "b", deps: ["a"] }, { id: "c", deps: ["a"] }, { id: "d", deps: ["b"] }, { id: "e", deps: ["d", "c"] }];
    expect(stepsToRerun(nodes, ["b"])).toEqual(["b", "d", "e"]);
    expect(stepsToRerun(nodes, ["c", "a"])).toEqual(["a", "b", "c", "d", "e"]);
    expect(() => stepsToRerun(nodes, [])).toThrow(/at least one step/);
  });

  it("notes are plain text for agent steps that run", () => {
    const agents = new Set(["a", "b"]);
    expect(parseStepNotes({ a: "  shorter  ", b: " " }, ["a", "b"], agents)).toEqual({ a: "shorter" });
    expect(() => parseStepNotes({ a: 3 }, ["a"], agents)).toThrow(/must be text/);
    expect(() => parseStepNotes({ a: "x".repeat(2001) }, ["a"], agents)).toThrow(/longer than 2000/);
    expect(() => parseStepNotes({ z: "x" }, ["a"], agents)).toThrow("z is not an agent step of this workflow");
    expect(() => parseStepNotes(["a"], ["a"], agents)).toThrow(/must be an object/);
  });
});

describe("re-running a step from the dashboard", () => {
  it("POST …/runs with rerun runs that step again from the trace, with its note", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    for (const name of ["writer", "editor", "tagger"]) {
      await writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\ntools: []\nskills: false\nmemory: false\n---\n[${name}] Do your part.\n`);
    }
    await writeFile(
      join(dir, ".forge", "workflows", "post.yaml"),
      "name: post\nnodes:\n  - { id: draft, agent: writer }\n  - { id: review, agent: editor, deps: [draft] }\n  - { id: tags, agent: tagger, deps: [draft] }\noutputs:\n  - review\n",
    );
    const calls: string[] = [];
    const provider = new ScriptedProvider(async (req) => {
      const agent = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "?";
      calls.push(agent);
      const last = req.messages.at(-1);
      const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
      return `${agent}: ${text.includes("Note for this run: warmer") ? "warmer version" : "first version"}`;
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const post = (body: unknown) => fetch(`${dash!.url}/api/workflows/post/runs`, { method: "POST", headers, body: JSON.stringify(body) });
    const finished = async (traceId: string) => {
      for (let i = 0; i < 300; i++) {
        const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
        if (t.events.some((e) => e.type === "workflow.end") && !t.stoppable) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("the run did not finish");
    };

    const first = (await (await post({ task: "Launch day" })).json()) as StartRunResponse;
    await finished(first.traceId);
    expect(calls.sort()).toEqual(["editor", "tagger", "writer"]);
    calls.length = 0;

    const res = await post({ rerun: { trace: first.traceId, steps: ["review"] }, notes: { review: "warmer" } });
    expect(res.status).toBe(202);
    const again = (await res.json()) as StartRunResponse;
    expect(again.rerun).toEqual(["review"]);
    const t = await finished(again.traceId);
    expect(calls).toEqual(["editor"]);
    expect(t.events.find((e) => e.type === "workflow.start")).toMatchObject({ task: "Launch day", rerunOf: { traceId: first.traceId, steps: ["review"] }, notes: { review: "warmer" } });
    expect(t.events.find((e) => e.type === "workflow.node" && e.node === "review" && e.status === "ok")).toMatchObject({ output: "editor: warmer version" });
    // The page offers "Run … again" only where the dashboard can start runs; a read-only one shows the command.
    expect(t.runsEnabled).toBe(true);
    const readOnly = await startDashboard({ root: dir, port: 0 });
    try {
      expect(((await (await fetch(`${readOnly.url}/api/traces/${again.traceId}`)).json()) as TraceResponse).runsEnabled).toBe(false);
    } finally {
      await readOnly.close();
    }

    const bad = async (body: unknown) => {
      const r = await post(body);
      return { status: r.status, error: ((await r.json()) as { error: string }).error };
    };
    expect(await bad({ rerun: { trace: first.traceId, steps: ["nope"] } })).toEqual({ status: 400, error: 'no step "nope" in this workflow (its steps: draft, review, tags)' });
    expect(await bad({ rerun: { trace: first.traceId, steps: ["review"] }, notes: { tags: "x" } })).toEqual({ status: 400, error: "tags does not run in this run (reused, edited or given): a note for it would not be read" });
    expect(await bad({ rerun: { trace: "../../etc/passwd", steps: ["review"] } })).toEqual({ status: 400, error: 'rerun must be { "trace": "<trace id>", "steps": ["<step>", …], "edits"?: { "<step>": "<text>" } }' });
    expect(await bad({ rerun: { trace: "trace_missing", steps: ["review"] } })).toEqual({ status: 400, error: "trace trace_missing is not a run of workflow post" });
    expect(await bad({ rerun: { trace: first.traceId, steps: ["review"] }, resume: true })).toEqual({ status: 400, error: "rerun and resume exclude each other" });
    // Without the control token, nothing runs.
    expect((await fetch(`${dash.url}/api/workflows/post/runs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rerun: { trace: first.traceId, steps: ["review"] } }) })).status).toBe(403);
  });
});

describe("forge mcp serve re-runs after the review (R18)", () => {
  it("run a step again on the model its run was recorded with, and refuse an empty list", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    const writer = (model: string) => `---\nname: writer\nmodel: ${model}\ntools: []\nskills: false\nmemory: false\n---\nWrite.\n`;
    await writeFile(join(dir, ".forge", "agents", "writer.md"), writer("claude-haiku-5-5"));
    await writeFile(join(dir, ".forge", "workflows", "post.yaml"), 'name: post\nnodes:\n  - { id: draft, agent: writer, prompt: "Write about: {{task}}" }\n  - { id: review, agent: writer, deps: [draft], prompt: "Edit: {{draft}}" }\noutputs: [review]\n');
    const traceOf = (content: string) => /trace (trace_\w+)\]$/.exec(content)?.[1] as string;
    const call = async (input: Record<string, unknown>) => {
      const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });
      try {
        return await (await forgeMcpTools(forge)).call("run_workflow", input);
      } finally {
        await forge.close();
      }
    };
    await call({ workflow: "post", task: "Spring" });
    await writeFile(join(dir, ".forge", "agents", "writer.md"), writer("claude-sonnet-5-5"));
    const again = await call({ workflow: "post", task: "Spring", rerun_steps: ["review"] });
    const events = await readTrace(workspacePaths(dir), traceOf(again.content));
    expect(events.filter((e) => e.type === "run.start").map((e) => (e as { model?: string }).model)).toEqual(["claude-haiku-5-5"]);
    expect((events.find((e) => e.type === "workflow.start") as { settings?: Record<string, { model: string }> }).settings?.["review"]?.model).toBe("claude-haiku-5-5");
    // An empty list is a mistake, not "run everything again" (3 more model calls).
    expect(await call({ workflow: "post", task: "Spring", rerun_steps: [] })).toEqual({ content: "Invalid input: name at least one step to run again", isError: true });
  });
});

describe("re-runs with a step's text edited by hand (ROADMAP 166)", () => {
  const nodes = [
    { id: "draft", agent: "writer" },
    { id: "review", agent: "editor", deps: ["draft"] },
    { id: "hashtags", agent: "writer", deps: ["draft"] },
    { id: "cover", deps: ["draft"] },
    { id: "cards", deps: ["review"] },
  ];

  it("keep the edited text and run again only what comes after it", () => {
    expect(planEdits({ review: "my text" }, nodes, [])).toEqual({ edits: { review: "my text" }, again: ["cards"] });
    expect(planEdits({ draft: "x" }, nodes, [])).toEqual({ edits: { draft: "x" }, again: ["review", "hashtags", "cover", "cards"] });
    expect(planEdits({ review: "x" }, nodes, ["hashtags"]).again).toEqual(["hashtags", "cards"]);
    expect(planEdits(undefined, nodes, ["cover"])).toEqual({ edits: {}, again: ["cover"] });
    const bad: [unknown, string[], RegExp][] = [
      [{ cover: "x" }, [], /cover is not an agent step: only an agent's text can be edited/],
      [{ nope: "x" }, [], /no step "nope"/],
      [{ review: "  " }, [], /the edit for review is empty/],
      [{ review: "x".repeat(EDIT_MAX + 1) }, [], /longer than 100000 characters/],
      [{ review: 3 }, [], /the edit for review must be text/],
      [["review"], [], /edits must be an object/],
      [{ review: "x" }, ["review"], /review is edited: it cannot also run again/],
      [{ review: "x" }, ["draft"], /review is edited, but draft before it runs again/],
      [undefined, [], /name at least one step to run again/],
    ];
    for (const [raw, steps, message] of bad) expect(() => planEdits(raw, nodes, steps), JSON.stringify(raw)).toThrow(message);
    // A step before the edited one that did not finish would run again, and so would the edited step (its edit lost).
    const ok = { status: "ok" as const, output: "x", attempts: 1, durationMs: 1 };
    expect(() => checkEditsRestorable({ review: "x" }, nodes, { workflow: "w", task: "t", nodes: { hashtags: ok }, ended: true })).toThrow(/review is edited, but draft before it did not finish in that run/);
    expect(() => checkEditsRestorable({ review: "x" }, nodes, { workflow: "w", task: "t", nodes: { draft: ok }, ended: true })).not.toThrow();
  });

  it("forge workflow run --edit: the final text is the edited one, and nothing is paid for again", async () => {
    const first = await run("Spring launch");
    await writeFile(join(dir, "post.md"), "My own post, typo fixed.");
    const io = testIo();
    expect(await main(["workflow", "run", "promote", "Spring launch", "--edit", "review=@post.md", "--provider", "echo", "--json"], io)).toBe(0);
    const again = JSON.parse(io.stdout.join("\n")) as RunJson;
    expect(again.output).toBe("My own post, typo fixed.");
    expect(again.modelCalls).toBe(0);
    expect(io.stderr).toContain(`nothing runs again (edited: review) (reusing draft, hashtags, cover from ${first.traceId})`);
    const start = (await readTrace(workspacePaths(dir), again.traceId)).find((e) => e.type === "workflow.start") as EventOf<"workflow.start">;
    expect(start.rerunOf).toEqual({ traceId: first.traceId, steps: [], edited: ["review"] });
    const node = (await readTrace(workspacePaths(dir), again.traceId)).find((e) => e.type === "workflow.node" && e.node === "review") as EventOf<"workflow.node">;
    expect(node).toMatchObject({ status: "ok", detail: "edited by hand", output: "My own post, typo fixed." });
    // Inline text works too, and an edit of the edited run keeps going from it.
    const io2 = testIo();
    expect(await main(["workflow", "run", "promote", "--trace", again.traceId, "--edit", "draft=A new draft", "--provider", "echo", "--json"], io2)).toBe(0);
    expect((JSON.parse(io2.stdout.join("\n")) as RunJson).modelCalls).toBe(2); // review and hashtags run on the new draft
    const bad = testIo();
    expect(await main(["workflow", "run", "promote", "Spring launch", "--edit", "review", "--provider", "echo"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toMatch(/--edit takes <step>=<text> or <step>=@<file>/);
  });

  it("the dashboard and forge mcp serve take edits the same way", async () => {
    const provider = new ScriptedProvider(() => "the model's answer");
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const post = async (body: unknown) => (await (await fetch(`${dash!.url}/api/workflows/promote/runs`, { method: "POST", headers, body: JSON.stringify(body) })).json()) as StartRunResponse & { error?: string };
    const finished = async (traceId: string) => {
      for (let i = 0; i < 300; i++) {
        const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
        if (t.events.some((e) => e.type === "workflow.end") && !t.stoppable) return t;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("the run did not finish");
    };
    const first = await post({ task: "Launch day" });
    await finished(first.traceId);
    const edited = await post({ rerun: { trace: first.traceId, steps: [], edits: { review: "Hand-written final post" } } });
    expect(edited).toMatchObject({ status: "started", rerun: [], edited: ["review"] });
    const t = await finished(edited.traceId);
    expect(t.events.find((e) => e.type === "workflow.node" && e.node === "review" && e.status === "ok")).toMatchObject({ detail: "edited by hand", output: "Hand-written final post" });
    expect((await post({ rerun: { trace: first.traceId, steps: [], edits: { cover: "x" } } })).error).toMatch(/cover is not an agent step/);
    expect((await post({ rerun: { trace: first.traceId, steps: [] } })).error).toBe("name at least one step to run again");

    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });
    try {
      const served = await forgeMcpTools(forge);
      await served.call("run_workflow", { workflow: "promote", task: "Autumn" });
      const out = await served.call("run_workflow", { workflow: "promote", task: "Autumn", edits: { review: "Autumn, by hand" } });
      expect(out.isError).toBe(false);
      expect(out.content).toContain("## Final post (review)\nAutumn, by hand");
      expect(out.content).toMatch(/ran again: \(nothing\); edited: review; reused from trace trace_\w+: draft, hashtags, cover\n\[forge: ok · 0 model calls/);
    } finally {
      await forge.close();
    }
  });
});

describe("a new run from your own text (ROADMAP 168)", () => {
  it("the given step does not run; the steps after it work from the text, and the trace keeps it", async () => {
    await writeFile(join(dir, "mine.md"), "My own draft.");
    const io = testIo();
    expect(await main(["workflow", "run", "promote", "Spring launch", "--given", "draft=@mine.md", "--provider", "echo", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n")) as RunJson;
    expect(r.output).toBe("echo: Edit: My own draft.");
    expect(r.modelCalls).toBe(2); // review and hashtags; the draft was given
    expect(io.stderr).toContain("given by hand: draft (it does not run)");
    const events = await readTrace(workspacePaths(dir), r.traceId);
    expect((events.find((e) => e.type === "workflow.start") as EventOf<"workflow.start">).given).toEqual(["draft"]);
    expect(events.find((e) => e.type === "workflow.node" && e.node === "draft")).toMatchObject({ status: "ok", detail: "given by hand", output: "My own draft." });
    // A later re-run reuses the given text like any step's result.
    const again = testIo();
    expect(await main(["workflow", "run", "promote", "Spring launch", "--rerun", "review", "--provider", "echo", "--json"], again)).toBe(0);
    expect((JSON.parse(again.stdout.join("\n")) as RunJson).output).toBe("echo: Edit: My own draft.");
    const fails = async (...args: string[]) => {
      const x = testIo();
      expect(await main(["workflow", "run", "promote", ...args, "--provider", "echo"], x)).toBe(1);
      return x.stderr.join("\n");
    };
    expect(await fails("Spring launch", "--given", "draft=x", "--rerun", "review")).toMatch(/--given is for a new run/);
    expect(await fails("Spring launch", "--given", "cover=x")).toMatch(/cover is not an agent step: only an agent's text can be given/);
    expect(await fails("Autumn", "--given", "draft=x", "--note", "draft=shorter")).toMatch(/draft does not run in this run \(reused, edited or given\): a note for it would not be read/);
    expect(() => parseGiven({ draft: " " }, [{ id: "draft", agent: "a" }])).toThrow(/the text given for draft is empty/);
  });

  it("the dashboard's run form and forge mcp serve take it too", async () => {
    const provider = new ScriptedProvider(() => "the model's answer");
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const post = async (body: unknown) => (await (await fetch(`${dash!.url}/api/workflows/promote/runs`, { method: "POST", headers, body: JSON.stringify(body) })).json()) as StartRunResponse & { error?: string };
    const started = await post({ task: "Launch day", given: { draft: "A draft I wrote" } });
    for (let i = 0; i < 300; i++) {
      const t = (await (await fetch(`${dash.url}/api/traces/${started.traceId}`)).json()) as TraceResponse;
      if (t.events.some((e) => e.type === "workflow.end")) {
        expect(t.events.find((e) => e.type === "workflow.node" && e.node === "draft" && e.status === "ok")).toMatchObject({ detail: "given by hand", output: "A draft I wrote" });
        expect(t.runs.map((r) => r.task)).toEqual(expect.arrayContaining(["Edit: A draft I wrote"]));
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await post({ task: "x", given: { cover: "y" } })).error).toMatch(/cover is not an agent step/);
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });
    try {
      const out = await (await forgeMcpTools(forge)).call("run_workflow", { workflow: "promote", task: "Autumn", given: { draft: "Autumn, my words" } });
      expect(out.content).toContain("## Final post (review)\necho: Edit: Autumn, my words");
    } finally {
      await forge.close();
    }
  });
});

describe("hand-written text after the review (R20)", () => {
  const finishedIn = async (traceId: string) => {
    for (let i = 0; i < 300; i++) {
      const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
      if (t.events.some((e) => e.type === "workflow.end") && !t.stoppable) return t;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the run did not finish");
  };

  it("given text survives a failed step and the dashboard's Retry (it used to be replaced by the model's)", async () => {
    let calls = 0;
    const provider = new ScriptedProvider(() => {
      calls++;
      if (calls === 1) throw new Error("the model is overloaded");
      return "the model's answer";
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };
    const post = async (body: unknown) => (await (await fetch(`${dash!.url}/api/workflows/promote/runs`, { method: "POST", headers, body: JSON.stringify(body) })).json()) as StartRunResponse & { error?: string };
    const first = await finishedIn((await post({ task: "Launch day", given: { review: "MY FINAL POST" } })).traceId);
    // The draft failed; the given review does not depend on it: it is the final post already.
    expect(first.events.find((e) => e.type === "workflow.node" && e.node === "review" && e.status === "ok")).toMatchObject({ detail: "given by hand", output: "MY FINAL POST" });
    const retry = await finishedIn((await post({ task: "Launch day", resume: true })).traceId);
    expect((retry.events.find((e) => e.type === "workflow.start") as EventOf<"workflow.start">).given).toEqual(["review"]);
    const review = retry.events.filter((e) => e.type === "workflow.node" && e.node === "review" && e.status === "ok").at(-1);
    expect(review).toMatchObject({ output: "MY FINAL POST" });
    expect(retry.runs.map((r) => r.task).some((t) => t.startsWith("Edit:"))).toBe(false); // the review never ran
  });

  it("given text is applied even when the step's condition is false", async () => {
    await writeFile(join(dir, ".forge", "workflows", "gate.yaml"), 'name: gate\nnodes:\n  - { id: check, agent: assistant }\n  - { id: write, agent: assistant, deps: [check], when: { node: check, contains: "NEVER" } }\noutputs: [write]\n');
    const io = testIo();
    expect(await main(["workflow", "run", "gate", "x", "--given", "write=Written by hand", "--provider", "echo", "--json"], io)).toBe(0);
    expect((JSON.parse(io.stdout.join("\n")) as RunJson).output).toBe("Written by hand");
  });

  it("a check that fails before the run starts saves its progress, so --resume reuses what a re-run restored", async () => {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await writeFile(join(dir, ".forge", "workflows", "logo.yaml"), 'name: logo\nnodes:\n  - { id: draft, agent: assistant }\n  - { id: review, agent: assistant, deps: [draft] }\n  - id: cards\n    deps: [review]\n    render: { template: cards, from: review, fields: { logo: assets/logo.svg } }\noutputs: [review, { node: cards, type: image }]\n');
    const go = async (...args: string[]) => {
      const io = testIo();
      const code = await main(["workflow", "run", "logo", ...args, "--provider", "echo", "--json"], io);
      return { code, out: io.stdout.length ? (JSON.parse(io.stdout.join("\n")) as RunJson) : undefined, err: io.stderr.join("\n") };
    };
    expect((await go("Spring")).code).toBe(0);
    await rm(join(dir, "assets", "logo.svg"));
    const edited = await go("Spring", "--edit", "review=- my point\n- another");
    expect(edited.code).toBe(1);
    expect(edited.out?.modelCalls).toBe(0);
    expect(edited.err).toContain("progress saved — rerun with --resume to skip the 2 finished node(s)");
    await writeFile(join(dir, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    const resumed = await go("Spring", "--resume");
    expect(resumed.code).toBe(0);
    expect(resumed.out?.modelCalls).toBe(0); // draft restored, review keeps the edit, cards drawn
    expect(resumed.out?.output).toBe("- my point\n- another");
  });

  it("a failed run can be fixed by an edit from that run (its saved progress is replaced), and the edit stays marked later", async () => {
    await writeFile(join(dir, ".forge", "workflows", "spec.yaml"), "name: spec\nnodes:\n  - { id: spec, agent: assistant }\n  - { id: cover, deps: [spec], render: { template: cover, from: spec } }\n  - { id: tags, agent: assistant }\noutputs: [{ node: cover, type: image }]\n");
    const failed = testIo();
    expect(await main(["workflow", "run", "spec", "Spring", "--provider", "echo", "--json"], failed)).toBe(1); // the echo is no cover JSON
    const failedTrace = (JSON.parse(failed.stdout.join("\n")) as RunJson).traceId;
    const fixed = testIo();
    expect(await main(["workflow", "run", "spec", "--trace", failedTrace, "--edit", 'spec={"title": "Spring"}', "--provider", "echo", "--json"], fixed)).toBe(0);
    const fixedRun = JSON.parse(fixed.stdout.join("\n")) as RunJson;
    expect(fixedRun.status).toBe("ok");
    expect(await readdir(join(dir, ".forge", "checkpoints")).catch(() => [])).toEqual([]);
    // A re-run of another step keeps the edited text marked as written by hand.
    const later = testIo();
    expect(await main(["workflow", "run", "spec", "--trace", fixedRun.traceId, "--rerun", "tags", "--provider", "echo", "--json"], later)).toBe(0);
    const events = await readTrace(workspacePaths(dir), (JSON.parse(later.stdout.join("\n")) as RunJson).traceId);
    expect(events.find((e) => e.type === "workflow.node" && e.node === "spec")).toMatchObject({ status: "ok", detail: "edited by hand" });
  });
});

describe("hand-written text after the review (R21)", () => {
  const go = async (wf: string, ...args: string[]) => {
    const io = testIo();
    const code = await main(["workflow", "run", wf, ...args, "--provider", "echo", "--json"], io);
    return { code, out: io.stdout.length ? (JSON.parse(io.stdout.join("\n")) as RunJson) : undefined, err: io.stderr.join("\n") };
  };

  it("helpers: given text carried into a re-run, saved text that still fits, progress worth keeping", () => {
    const nodes = [{ id: "research", agent: "a" }, { id: "draft", agent: "a", deps: ["research"] }, { id: "review", agent: "a", deps: ["draft"] }, { id: "cover", deps: ["draft"] }];
    const recorded: RecordedWorkflowRun = {
      workflow: "w",
      task: "t",
      ended: true,
      nodes: { draft: { status: "ok", output: "MINE", byHand: "given", attempts: 0, durationMs: 0 }, review: { status: "ok", output: "R", attempts: 1, durationMs: 1 } },
    };
    // A step after one that runs again keeps its given text; a step named to run again is the model's to write.
    expect({ ...givenAgain(recorded, ["research"]) }).toEqual({ draft: "MINE" });
    expect({ ...givenAgain(recorded, ["review"]) }).toEqual({ draft: "MINE" }); // runs again if research failed there
    expect({ ...givenAgain(recorded, ["draft"]) }).toEqual({});
    const fits = givenStillFits({ draft: "MINE", cover: "x", gone: "y" }, nodes);
    expect({ ...fits.given }).toEqual({ draft: "MINE" });
    expect(fits.dropped).toEqual(["cover", "gone"]);
    const ok = { status: "ok" as const, attempts: 1, durationMs: 1 };
    const failed = { status: "error" as const, attempts: 1, durationMs: 1, error: "x" };
    expect(progressWorthKeeping({ cards: failed }, undefined)).toBe(false); // a check failed before anything ran
    expect(progressWorthKeeping({ cards: failed }, { draft: "MINE" })).toBe(true);
    expect(progressWorthKeeping({ cards: failed }, undefined, { draft: "a darker one" })).toBe(true); // --resume adds the note again
    expect(progressWorthKeeping({ draft: ok, cards: failed }, undefined)).toBe(true);
    expect(progressWorthKeeping({ draft: ok }, undefined)).toBe(false); // finished: nothing left to resume
    expect(progressWorthKeeping(undefined, { draft: "MINE" })).toBe(false);
  });

  it("re-running a failed step before a given one keeps the given text (the edit refusal's advice)", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "first.md"), "---\nname: first\ndescription: d\n---\nResearch.\n");
    await writeFile(join(dir, ".forge", "workflows", "chain.yaml"), "name: chain\nnodes:\n  - { id: research, agent: first }\n  - { id: draft, agent: assistant, deps: [research] }\n  - { id: review, agent: assistant, deps: [draft], prompt: 'review: {{draft}}' }\n");
    expect(await main(["budget", "set", "--scope", "agent", "--agent", "first", "--max-tokens", "1", "--id", "cap"], testIo())).toBe(0);
    const b = await go("chain", "spring", "--given", "draft=MY OWN DRAFT");
    expect(b.out?.nodes["research"]?.status).toBe("error");
    expect(b.out?.nodes["draft"]).toMatchObject({ status: "ok", byHand: "given" });
    expect(await main(["budget", "rm", "cap"], testIo())).toBe(0);
    const edit = await go("chain", "--edit", "review=FIXED", "--trace", b.out?.traceId ?? "");
    expect(edit.err).toContain("run those again first (--rerun), then edit");
    const again = await go("chain", "--rerun", "research", "--trace", b.out?.traceId ?? "");
    expect(again.code).toBe(0);
    expect(again.err).toContain("running again: research, review");
    expect(again.err).toContain("given by hand: draft (it does not run)");
    expect(again.out?.nodes["draft"]).toMatchObject({ output: "MY OWN DRAFT", byHand: "given" });
    // Named to run again, the step is the model's to write.
    const named = await go("chain", "--rerun", "draft", "--trace", again.out?.traceId ?? "");
    expect(named.out?.nodes["draft"]?.output).toMatch(/^echo:/);
    // A later step re-run from the failed run: the given step cannot be reused (research failed there), and keeps its text.
    expect(await main(["budget", "set", "--scope", "agent", "--agent", "first", "--max-tokens", "1", "--id", "cap"], testIo())).toBe(0);
    const c = await go("chain", "autumn", "--given", "draft=MY AUTUMN DRAFT");
    expect(await main(["budget", "rm", "cap"], testIo())).toBe(0);
    const later = await go("chain", "--rerun", "review", "--trace", c.out?.traceId ?? "");
    expect(later.out?.nodes["draft"]).toMatchObject({ output: "MY AUTUMN DRAFT", byHand: "given" });
    // Given, then edited: still the writer's own text, kept when what comes before runs again.
    const edited = await go("chain", "--edit", "draft=MY EDITED DRAFT", "--trace", later.out?.traceId ?? "");
    expect(edited.out?.nodes["draft"]).toMatchObject({ output: "MY EDITED DRAFT", byHand: "given" });
    const upstream = await go("chain", "--rerun", "research", "--trace", edited.out?.traceId ?? "");
    expect(upstream.out?.nodes["draft"]).toMatchObject({ output: "MY EDITED DRAFT", byHand: "given" });
  });

  it("a check that fails before anything runs blocks no re-run, and --resume gives again only text that still fits", async () => {
    await mkdir(join(dir, "assets"), { recursive: true });
    const logo = () => writeFile(join(dir, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await logo();
    const wf = (final: string) => `name: logo\nnodes:\n  - { id: draft, agent: assistant }\n  - { id: ${final}, agent: assistant, deps: [draft] }\n  - id: cards\n    deps: [${final}]\n    render: { template: cards, from: ${final}, fields: { logo: assets/logo.svg } }\noutputs: [${final}, { node: cards, type: image }]\n`;
    await writeFile(join(dir, ".forge", "workflows", "logo.yaml"), wf("review"));
    const a = await go("logo", "Spring");
    expect(a.code).toBe(0);
    await rm(join(dir, "assets", "logo.svg"));
    // Nothing ran and nothing was given: the re-run of the finished run is not blocked.
    expect((await go("logo", "Spring")).code).toBe(1);
    await logo();
    expect((await go("logo", "--rerun", "review", "--trace", a.out?.traceId ?? "")).code).toBe(0);
    // Text given by hand is worth resuming for: the CLI says so, and a re-run of another run waits for it.
    await rm(join(dir, "assets", "logo.svg"));
    const given = await go("logo", "Spring", "--given", "review=- mine\n- also mine");
    expect(given.code).toBe(1);
    expect(given.err).toContain("progress saved — --resume starts it again with the text given for review");
    expect((await go("logo", "--rerun", "review", "--trace", a.out?.traceId ?? "")).err).toContain("stopped part-way and its progress is saved");
    // The step was renamed since: its saved text is not given to another step, and the run says so.
    await logo();
    await writeFile(join(dir, ".forge", "workflows", "logo.yaml"), wf("final"));
    const resumed = await go("logo", "Spring", "--resume");
    expect(resumed.code).toBe(0);
    expect(resumed.err).toContain("warning: the text saved for review is not given again: that step is no longer an agent step of logo");
    expect(resumed.out?.nodes["final"]?.output).toMatch(/^echo:/);
  });
});

describe("a workflow's runs, for Compare with… (R22)", () => {
  it("GET /api/workflows/<name>/runs lists them from their traces, a render-only re-run included", async () => {
    const first = await run("Spring launch");
    const cover = await run("--trace", first.traceId, "--rerun", "cover");
    expect(cover.modelCalls).toBe(0); // no agent run at all
    dash = await startDashboard({ root: dir, port: 0, userSkills: false } as never);
    const listed = (await (await fetch(`${dash.url}/api/workflows/promote/runs`)).json()) as { runs: { traceId: string; task: string; startedAt: string }[] };
    expect(listed.runs.map((r) => r.traceId)).toEqual([cover.traceId, first.traceId]);
    expect(listed.runs[0]).toMatchObject({ task: "Spring launch" });
    expect(((await (await fetch(`${dash.url}/api/workflows/nope/runs`)).json()) as { runs: unknown[] }).runs).toEqual([]);
  });
});
