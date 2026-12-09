import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import { ModelCallError } from "../core/errors.js";
import { startDashboard, type DashboardHandle } from "../dashboard/server.js";
import type { WorkflowsResponse } from "../dashboard/api-types.js";
import { Forge } from "../forge.js";
import { listCheckpoints } from "../orchestration/checkpoint.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { transientFailure } from "./provider.js";

// Issue #1: a Claude Code step that fails with "API Error: The response stream was malformed…" is a
// temporary failure on the API's side. forge says so, and the step alone can be run again, from the
// CLI and from the dashboard, without redoing (or paying again for) the steps that finished.
const FAKE = fileURLToPath(new URL("./__fixtures__/fake-cli.mjs", import.meta.url));
const cliEnv = { PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE, ANTHROPIC_API_KEY: "sk-ant-test" };
const MALFORMED = "API Error: The response stream was malformed and no response was produced. Try again.";

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-transient-")));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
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

describe("temporary failures on the model API's side (issue #1)", () => {
  it("are told apart from other CLI failures", () => {
    expect(transientFailure(MALFORMED)).toBe("the response stream broke off");
    expect(transientFailure("API Error: 529 Overloaded")).toBe("the API was overloaded");
    expect(transientFailure('API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}')).toBe("the API had a server error");
    expect(transientFailure("API Error: Connection error. (ECONNRESET)")).toBe("the connection to the API failed");
    expect(transientFailure("API Error: Request timed out.")).toBe("the connection to the API failed");
    // Lasting until something changes: not worth an immediate retry.
    expect(transientFailure("Claude AI usage limit reached|1765180800")).toBeUndefined();
    expect(transientFailure("You've hit your 5-hour limit")).toBeUndefined();
    expect(transientFailure("Invalid API key · Please run /login")).toBeUndefined();
    expect(transientFailure("API Error: 401 authentication_error")).toBeUndefined();
    expect(transientFailure("Reached maximum number of turns (3)")).toBeUndefined();
  });

  it("a CLI run that breaks off fails with backend_transient, its spend still booked", async () => {
    await writeFile(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\nmodel: claude-code:sonnet\n---\nReview.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, cliToolBridge: false });
    try {
      const r = await forge.run("reviewer", "FAKE:stream-malformed");
      expect(r.status).toBe("error");
      expect(r.errorCode).toBe("backend_transient");
      expect(r.error).toContain(MALFORMED);
      expect(r.error).toMatch(/a temporary error on the model API's side \(the response stream broke off\); running the step again usually works/);
      expect(r.totalCostUsd).toBe(0.03);
      // Other failures keep their code.
      const other = await forge.run("reviewer", "FAKE:billed-fail");
      expect(other.errorCode).toBe("backend_failed");
    } finally {
      await forge.close();
    }
  });

  it("forge workflow run marks the step, and --resume runs only it; list shows the run that stopped", async () => {
    const marker = join(dir, "broke-off-once");
    await writeFile(join(dir, ".forge", "agents", "drafter.md"), "---\nname: drafter\nmodel: claude-code:sonnet\n---\nDraft.\n");
    await writeFile(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\nmodel: claude-code:sonnet\n---\nReview.\n");
    await writeFile(
      join(dir, ".forge", "workflows", "write.yaml"),
      ["name: write", "nodes:", "  - id: draft", "    agent: drafter", "  - id: review", "    agent: reviewer", "    deps: [draft]", `    prompt: 'FAKE:flaky-stream ${marker} Review this draft'`, ""].join("\n"),
    );
    const run = async (...extra: string[]) => {
      const io = testIo(dir, cliEnv);
      const code = await main(["workflow", "run", "write", "A note on caching", "--provider", "echo", ...extra], io);
      return { code, err: io.stderr.join("\n") };
    };
    const first = await run();
    expect(first.code).toBe(1);
    expect(first.err).toMatch(/review: a temporary error on the model API's side — running it again usually works/);
    expect(first.err).toMatch(/rerun with --resume to skip the 1 finished node\(s\) and run only the rest/);
    const list = testIo(dir, cliEnv);
    expect(await main(["workflow", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toMatch(/write {2}"A note on caching" {2}draft done · review failed \(temporary API error\)/);

    const ledger = async () => (await readFile(join(dir, ".forge", "ledger.jsonl"), "utf8")).split("\n").filter(Boolean).length;
    expect(await ledger()).toBe(2); // the draft, and the review that broke off (its tokens were spent)
    const resumed = await run("--resume");
    expect(resumed.code).toBe(0);
    expect(await ledger()).toBe(3); // only the review ran again
    expect(await listCheckpoints(join(dir, ".forge"))).toEqual([]);
  });

  it("the dashboard keeps a failed workflow run's progress and resumes only the steps that did not finish", async () => {
    await writeFile(join(dir, ".forge", "agents", "drafter.md"), "---\nname: drafter\n---\nDraft.\n");
    await writeFile(join(dir, ".forge", "agents", "reviewer.md"), "---\nname: reviewer\n---\nReview.\n");
    await writeFile(join(dir, ".forge", "workflows", "write.yaml"), "name: write\nnodes:\n  - id: draft\n    agent: drafter\n  - id: review\n    agent: reviewer\n    deps: [draft]\n");
    const calls = { drafter: 0, reviewer: 0 };
    let gate: Promise<void> | undefined;
    const provider = new ScriptedProvider(async (req) => {
      const agent = req.metadata?.["agent"] as "drafter" | "reviewer";
      calls[agent]++;
      const user = JSON.stringify(req.messages.at(-1));
      if (gate && user.includes("slow")) await gate;
      if (agent === "reviewer" && calls.reviewer === 1) {
        throw new ModelCallError("backend_transient", `Claude Code failed: ${MALFORMED} — a temporary error on the model API's side (the response stream broke off); running the step again usually works`, {
          model: "claude-code:claude-sonnet-5-5",
          usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
          latencyMs: 34_000,
        });
      }
      return agent === "drafter" ? "Draft: caching saves money." : "Review: fine.";
    });
    // Three run slots: the resumed run below gives its slot back a moment after its checkpoint is cleared, and the
    // duplicate check at the end is about one task at a time, not the run limit (that would answer 429 first).
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider, maxConcurrent: 3 } } as never);
    const token = { "content-type": "application/json", "x-forge-token": dash.token };
    const start = (body: Record<string, unknown>) => fetch(`${dash!.url}/api/workflows/write/runs`, { method: "POST", headers: token, body: JSON.stringify(body) });
    const workflows = async () => ((await (await fetch(`${dash!.url}/api/workflows`)).json()) as WorkflowsResponse).workflows[0];

    expect((await start({ task: "A note on caching" })).status).toBe(202);
    const stopped = await until("the run to stop at the review", async () => (await workflows())?.unfinished?.[0]);
    expect(stopped.task).toBe("A note on caching");
    expect(stopped.nodes).toMatchObject([
      { id: "draft", status: "ok" },
      { id: "review", status: "error", errorCode: "backend_transient" },
    ]);
    expect(stopped.nodes[1]?.error).toContain("The response stream was malformed");

    const resumed = await start({ task: "A note on caching", resume: true });
    expect(resumed.status).toBe(202);
    expect(await resumed.json()).toMatchObject({ status: "started", resumed: true });
    // Finished = its saved progress is cleared. (Not "gone from the list": a run in flight is hidden from it
    // from the moment it starts, so that would return before the resumed run is done.)
    await until("the resumed run to finish", async () => ((await listCheckpoints(join(dir, ".forge"))).length === 0 ? true : undefined));
    expect(calls).toEqual({ drafter: 1, reviewer: 2 }); // the draft was reused, not run (or paid for) again
    expect((await workflows())?.unfinished).toBeUndefined();

    // Nothing to resume: said so, nothing started.
    const nothing = await start({ task: "Never ran", resume: true });
    expect(nothing.status).toBe(400);
    expect(((await nothing.json()) as { error: string }).error).toMatch(/no saved progress for workflow write and this task/);
    // One run per (workflow, task) at a time: they would share one checkpoint.
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    expect((await start({ task: "slow one" })).status).toBe(202);
    const twice = await start({ task: "slow one" });
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { error: string }).error).toMatch(/already running this task/);
    release();
    await until("the slow run to finish", async () => (calls.drafter >= 2 && calls.reviewer >= 3 ? true : undefined));
  });
});
