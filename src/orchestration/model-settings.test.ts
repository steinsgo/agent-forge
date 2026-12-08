import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import type { EventOf, ForgeEvent } from "../core/events.js";
import type { DescribeModelResponse, StartRunResponse, TraceResponse, WorkflowsResponse } from "../dashboard/api-types.js";
import { startDashboard, type DashboardHandle } from "../dashboard/server.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { readTrace } from "../tracing/recorder.js";
import { workspacePaths } from "../storage/workspace.js";

// Issue #3: model and effort per workflow node for one run, from the dashboard (and the CLI); what was
// asked, what was sent and what the backend reports are in the trace; a resume keeps the settings.

const FAKE = fileURLToPath(new URL("../backends/__fixtures__/fake-cli.mjs", import.meta.url));

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-settings-")));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  const agent = (name: string, extra: string) => writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\n${extra}tools: []\nskills: false\nmemory: false\n---\n[${name}] Do your part.\n`);
  await agent("implementer", "model: claude-opus-5-5\neffort: high\n");
  await agent("reviewer", "model: claude-sonnet-5-5\n");
  await agent("illustrator", "model: claude-haiku-5-5\neffort: low\n");
  // implement → review, and the figure once the code is there.
  await writeFile(
    join(dir, ".forge", "workflows", "build.yaml"),
    "name: build\nnodes:\n  - { id: implement, agent: implementer }\n  - { id: review, agent: reviewer, deps: [implement] }\n  - { id: figure, agent: illustrator, deps: [implement] }\n",
  );
  // A chain: what stops at review leaves figure unfinished.
  await writeFile(
    join(dir, ".forge", "workflows", "chain.yaml"),
    "name: chain\nnodes:\n  - { id: implement, agent: implementer }\n  - { id: review, agent: reviewer, deps: [implement] }\n  - { id: figure, agent: illustrator, deps: [review] }\n",
  );
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});
function testIo(cwd: string, env: Record<string, string | undefined> = {}): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env, color: false, stdout, stderr };
}
const until = async <T>(what: string, probe: () => Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 200; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** Agents answer by their marker; every request's model and effort is kept, per agent. */
function recordingProvider(fail?: (agent: string) => boolean) {
  const calls: { agent: string; model: string; effort?: string }[] = [];
  const provider = new ScriptedProvider((req) => {
    const agent = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] ?? "?";
    calls.push({ agent, model: req.model, ...(req.effort ? { effort: req.effort } : {}) });
    if (fail?.(agent)) throw new Error("Overloaded (529)");
    return `${agent} done`;
  });
  return { provider, calls, of: (agent: string) => calls.filter((c) => c.agent === agent) };
}

async function startDash(provider: ScriptedProvider) {
  dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
  const headers = { "content-type": "application/json", "x-forge-token": dash.token };
  const post = (workflow: string, body: Record<string, unknown>) => fetch(`${dash!.url}/api/workflows/${workflow}/runs`, { method: "POST", headers, body: JSON.stringify(body) });
  const ended = (traceId: string) =>
    until("the workflow to end", async () => {
      const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
      return t.events.some((e) => e.type === "workflow.end") ? t.events : undefined;
    });
  return { post, ended };
}
const startOf = (events: ForgeEvent[]) => events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");

describe("model settings per node, from the dashboard", () => {
  it("leave every node on its agent's settings when untouched", async () => {
    const rec = recordingProvider();
    const { post, ended } = await startDash(rec.provider);
    const res = await post("build", { task: "add caching" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as StartRunResponse;
    await ended(body.traceId);
    expect(rec.of("implementer")).toEqual([{ agent: "implementer", model: "claude-opus-5-5", effort: "high" }]);
    expect(rec.of("reviewer")).toEqual([{ agent: "reviewer", model: "claude-sonnet-5-5" }]);
    expect(rec.of("illustrator")).toEqual([{ agent: "illustrator", model: "claude-haiku-5-5", effort: "low" }]);
    expect(body.settings).toEqual({
      implement: { model: "claude-opus-5-5", effort: "high" },
      review: { model: "claude-sonnet-5-5" },
      figure: { model: "claude-haiku-5-5", effort: "low" },
    });
  });

  it("override one node for one run; the others keep their defaults and the files stay as they are", async () => {
    const before = await readFile(join(dir, ".forge", "agents", "implementer.md"), "utf8");
    const rec = recordingProvider();
    const { post, ended } = await startDash(rec.provider);
    const res = await post("build", { task: "add caching", settings: { implement: { model: "claude-fable-5-2", effort: "max" } } });
    expect(res.status).toBe(202);
    const { traceId } = (await res.json()) as StartRunResponse;
    const events = await ended(traceId);
    expect(rec.of("implementer")).toEqual([{ agent: "implementer", model: "claude-fable-5-2", effort: "max" }]);
    expect(rec.of("reviewer")).toEqual([{ agent: "reviewer", model: "claude-sonnet-5-5" }]);
    expect(rec.of("illustrator")).toEqual([{ agent: "illustrator", model: "claude-haiku-5-5", effort: "low" }]);
    expect(await readFile(join(dir, ".forge", "agents", "implementer.md"), "utf8")).toBe(before);
    expect(await readFile(join(dir, ".forge", "workflows", "build.yaml"), "utf8")).toContain("{ id: implement, agent: implementer }");
    // The trace says what was asked, by whom, for which step.
    expect(startOf(events)?.settings?.["implement"]).toEqual({ model: "claude-fable-5-2", effort: "max", overridden: ["effort", "model"] });
    expect(startOf(events)?.settings?.["review"]).toEqual({ model: "claude-sonnet-5-5" });
    const implRun = events.find((e): e is EventOf<"run.start"> => e.type === "run.start" && e.agent === "implementer");
    expect(implRun).toMatchObject({ model: "claude-fable-5-2", effort: "max" });
    expect(events.find((e) => e.type === "model.request" && e.agent === "implementer")).toMatchObject({ effort: "max" });
    // The next run without settings is back to the agent's.
    const again = await post("build", { task: "add caching again" });
    await ended(((await again.json()) as StartRunResponse).traceId);
    expect(rec.of("implementer").at(-1)).toEqual({ agent: "implementer", model: "claude-opus-5-5", effort: "high" });
  });

  it("refuse settings that cannot work, and say why per node", async () => {
    const rec = recordingProvider();
    const { post } = await startDash(rec.provider);
    const refused = async (settings: unknown) => {
      const res = await post("build", { task: "x", settings });
      expect(res.status).toBe(400);
      return ((await res.json()) as { error: string }).error;
    };
    expect(await refused({ deploy: { model: "x" } })).toMatch(/workflow build has no node "deploy"/);
    expect(await refused({ implement: { effort: "extreme" } })).toMatch(/must be one of low, medium, high, xhigh, max/);
    expect(await refused({ implement: { model: "gemini:gemini-3.1-pro", effort: "max" } })).toMatch(/implement: effort max would not be sent — Gemini CLI has no effort setting/);
    // Shaped like a flag after the prefix: the Codex route refuses it before it reaches a command line.
    expect(await refused({ implement: { model: "codex:--yolo" } })).toMatch(/implement: invalid model id "--yolo" for Codex CLI/);
    expect(await refused({ implement: { model: "gpt 5" } })).toMatch(/not a model id/);
    expect(rec.calls).toEqual([]);
  });

  it("describe each node's defaults and any model's route for the form", async () => {
    const rec = recordingProvider();
    await startDash(rec.provider);
    const w = ((await (await fetch(`${dash!.url}/api/workflows`)).json()) as WorkflowsResponse);
    const build = w.workflows.find((x) => x.name === "build");
    expect(build?.nodes.find((n) => n.id === "implement")?.settings).toMatchObject({ model: "claude-opus-5-5", effort: "high", route: { offline: true, known: true } });
    expect(w.models).toContain("codex:gpt-5.5");
    const describe = async (model: string) => (await (await fetch(`${dash!.url}/api/models/describe?model=${encodeURIComponent(model)}`)).json()) as DescribeModelResponse;
    expect((await describe("codex:gpt-5.5")).route).toMatchObject({ label: "Codex CLI", model: "gpt-5.5", efforts: { max: "max", xhigh: "xhigh" } });
    expect((await describe("gemini:gemini-3.1-pro")).route?.efforts.max).toBeNull();
    expect((await describe("codex:my-model")).route?.known).toBe(false);
    const bad = await fetch(`${dash!.url}/api/models/describe?model=${encodeURIComponent("a b")}`);
    expect(bad.status).toBe(400);
    await bad.arrayBuffer();
  });

  it("resume with the settings the run started with, even after an agent file changed", async () => {
    let reviewFails = true;
    const rec = recordingProvider((agent) => agent === "reviewer" && reviewFails);
    const { post, ended } = await startDash(rec.provider);
    const first = await post("chain", { task: "ship it", settings: { review: { model: "claude-opus-5-5", effort: "medium" } } });
    await ended(((await first.json()) as StartRunResponse).traceId);
    expect(rec.of("reviewer")).toEqual([{ agent: "reviewer", model: "claude-opus-5-5", effort: "medium" }]);
    expect(rec.of("illustrator")).toEqual([]); // never reached

    // Someone edits the illustrator before the retry: the resumed run must not pick that up.
    await writeFile(join(dir, ".forge", "agents", "illustrator.md"), "---\nname: illustrator\nmodel: claude-sonnet-5\ntools: []\nskills: false\nmemory: false\n---\n[illustrator] Do your part.\n");
    reviewFails = false;
    const resumed = await post("chain", { task: "ship it", resume: true });
    expect(resumed.status).toBe(202);
    const body = (await resumed.json()) as StartRunResponse;
    expect(body.resumed).toBe(true);
    const events = await ended(body.traceId);
    expect(rec.of("implementer")).toHaveLength(1); // finished before: reused, not run again
    expect(rec.of("reviewer").at(-1)).toEqual({ agent: "reviewer", model: "claude-opus-5-5", effort: "medium" });
    expect(rec.of("illustrator")).toEqual([{ agent: "illustrator", model: "claude-haiku-5-5", effort: "low" }]);
    expect(startOf(events)?.settings).toEqual({
      implement: { model: "claude-opus-5-5", effort: "high", saved: true },
      review: { model: "claude-opus-5-5", effort: "medium", overridden: ["effort", "model"], saved: true },
      figure: { model: "claude-haiku-5-5", effort: "low", saved: true },
    });
  });
});

describe("model settings per node, from the CLI", () => {
  const env = { PATH: process.env["PATH"], FORGE_CODEX_BIN: FAKE, FORGE_GEMINI_BIN: FAKE, FORGE_CLAUDE_CODE_BIN: FAKE, ANTHROPIC_API_KEY: "sk-ant-test" };
  const traceOf = async (io: { stdout: string[] }) => readTrace(workspacePaths(dir), (JSON.parse(io.stdout.join("\n")) as { traceId: string }).traceId);

  it("a Codex step set to max is shown as max sent because the adapter passes max", async () => {
    await writeFile(join(dir, ".forge", "workflows", "code.yaml"), "name: code\nnodes:\n  - { id: implement, agent: implementer }\n");
    const io = testIo(dir, env);
    expect(await main(["workflow", "run", "code", "add caching", "--provider", "echo", "--node-model", "implement=codex:gpt-5.5", "--node-effort", "implement=max", "--json"], io)).toBe(0);
    expect(io.stderr).toContain("for this run: implement → codex:gpt-5.5 · effort max");
    const out = JSON.parse(io.stdout.join("\n")) as { output: string };
    // The fake Codex echoes its argv: the level reached it as it is.
    expect(out.output).toContain('model_reasoning_effort=\\"max\\"');
    const events = await traceOf(io);
    expect(events.find((e) => e.type === "model.request")).toMatchObject({ effort: "max" });
    expect(events.find((e) => e.type === "model.response")).toMatchObject({ effortSent: "max" });
    expect(events.find((e) => e.type === "run.start")).toMatchObject({ model: "codex:gpt-5.5", effort: "max" });
  });

  it("a Gemini step's effort is recorded as not sent; setting one for Gemini is refused", async () => {
    await writeFile(join(dir, ".forge", "workflows", "code.yaml"), "name: code\nnodes:\n  - { id: implement, agent: implementer }\n");
    const io = testIo(dir, env);
    expect(await main(["workflow", "run", "code", "add caching", "--provider", "echo", "--node-model", "implement=gemini:gemini-3.1-pro", "--json"], io)).toBe(0);
    const events = await traceOf(io);
    // The agent's own effort (high) rode along; Gemini CLI has no effort setting, so nothing was sent.
    expect(events.find((e) => e.type === "model.response")).toMatchObject({ effortSent: null });
    const refused = testIo(dir, env);
    expect(await main(["workflow", "run", "code", "x", "--provider", "echo", "--node-model", "implement=gemini:gemini-3.1-pro", "--node-effort", "implement=max"], refused)).toBe(1);
    expect(refused.stderr.join("\n")).toMatch(/effort max would not be sent — Gemini CLI has no effort setting/);
    const malformed = testIo(dir, env);
    expect(await main(["workflow", "run", "code", "x", "--provider", "echo", "--node-effort", "max"], malformed)).toBe(1);
    expect(malformed.stderr.join("\n")).toMatch(/--node-effort takes <node>=<level>/);
  });

  it("--resume goes on with the saved settings, not an agent file edited since", async () => {
    const marker = join(dir, "flaky-marker");
    await writeFile(join(dir, ".forge", "workflows", "flaky.yaml"), `name: flaky\nnodes:\n  - { id: implement, agent: implementer }\n  - { id: review, agent: reviewer, deps: [implement], prompt: "FAKE:flaky-stream ${marker} {{implement}}" }\n`);
    const first = testIo(dir, env);
    expect(await main(["workflow", "run", "flaky", "ship", "--provider", "claude-code", "--node-effort", "review=low", "--json"], first)).toBe(1);
    // The reviewer's file changes before the retry.
    await writeFile(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\nmodel: claude-sonnet-5-5\neffort: max\ntools: []\nskills: false\nmemory: false\n---\n[reviewer] Do your part.\n");
    const resumed = testIo(dir, env);
    expect(await main(["workflow", "run", "flaky", "ship", "--provider", "claude-code", "--resume", "--json"], resumed)).toBe(0);
    const out = JSON.parse(resumed.stdout.join("\n")) as { output: string };
    expect(out.output).toContain('"--effort","low"');
    const events = await traceOf(resumed);
    expect(startOf(events)?.settings?.["review"]).toEqual({ model: "claude-sonnet-5-5", effort: "low", overridden: ["effort"], saved: true });
    expect(events.find((e) => e.type === "model.response" && e.agent === "reviewer")).toMatchObject({ effortSent: "low" });
  });
});
