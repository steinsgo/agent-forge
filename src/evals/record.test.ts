import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../cli/main.js";
import type { Io } from "../cli/format.js";
import { addRecordedCase, caseIdFor, startingChecks, type RecordedRun } from "./record.js";
import { parseEvalSuite } from "./suite.js";

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-record-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function testIo(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false, stdout, stderr };
}

const run = (o: Partial<RecordedRun> = {}): RecordedRun => ({ task: "What does this repo do?", agent: "assistant", traceId: "trace_1", startedAt: "2026-12-04T01:02:03.000Z", status: "ok", costUsd: 0.0123, turns: 3, output: "It is an agent\nplatform.", tools: ["read_file", "Read"], ...o });

describe("recording runs as eval cases", () => {
  it("derives case ids and starting limits", () => {
    expect(caseIdFor("What does this repo do?", [])).toBe("what-does-this-repo-do");
    expect(caseIdFor("What does this repo do?", ["what-does-this-repo-do", "what-does-this-repo-do-2"])).toBe("what-does-this-repo-do-3");
    expect(caseIdFor("日本語だけ", [])).toBe("case");
    expect(caseIdFor("x".repeat(80), [])).toHaveLength(48);
    expect(caseIdFor("Write a two-sentence summary using only these findings: (1) …", [])).toBe("write-a-two-sentence-summary-using-only-these");
    expect(startingChecks({ costUsd: 0.0123, turns: 3 })).toEqual([{ maxCostUsd: 0.019 }, { maxTurns: 5 }]);
    expect(startingChecks({ costUsd: 2, turns: 1 })).toEqual([{ maxCostUsd: 3 }, { maxTurns: 3 }]);
    // A simulated cost (offline provider) is no basis for a cost limit.
    expect(startingChecks({ costUsd: 0.0123, turns: 3, simulatedCostUsd: 0.0123 })).toEqual([{ maxTurns: 5 }]);
    expect(startingChecks({ costUsd: 0.00012, turns: 0 })).toEqual([{ maxCostUsd: 0.00018 }, { maxTurns: 3 }]);
    expect(startingChecks({ costUsd: 0, turns: 2 })).toEqual([{ maxTurns: 4 }]);
  });

  it("creates the suite file, then appends while keeping comments and formatting", async () => {
    const evals = join(dir, "evals");
    const first = await addRecordedCase(evals, "faq", run());
    expect(first).toMatchObject({ id: "what-does-this-repo-do", created: true, expect: [{ maxCostUsd: 0.019 }, { maxTurns: 5 }] });
    let text = await readFile(first.file, "utf8");
    expect(text).toContain("# Recorded from trace trace_1 (assistant, 2026-12-04 01:02, ok, $0.0123, 3 turns, tools: read_file, Read)");
    expect(text).toContain("# answer: It is an agent platform.");
    expect(parseEvalSuite(text).cases[0]).toEqual({ id: "what-does-this-repo-do", task: "What does this repo do?", expect: [{ kind: "maxCostUsd", value: 0.019 }, { kind: "maxTurns", value: 5 }] });

    await writeFile(first.file, text.replace("description:", "# my notes stay\ndescription:"));
    const second = await addRecordedCase(evals, "faq", run({ agent: "researcher", turns: 1, costUsd: 0, output: "" }));
    expect(second).toMatchObject({ id: "what-does-this-repo-do-2", created: false });
    text = await readFile(first.file, "utf8");
    expect(text).toContain("# my notes stay");
    const suite = parseEvalSuite(text);
    expect(suite.cases.map((c) => [c.id, c.agent ?? "(suite agent)"])).toEqual([["what-does-this-repo-do", "(suite agent)"], ["what-does-this-repo-do-2", "researcher"]]);

    await expect(addRecordedCase(evals, "faq", run(), { id: "what-does-this-repo-do" })).rejects.toThrow(/already has a case "what-does-this-repo-do"/);
    await expect(addRecordedCase(evals, "faq", run(), { id: "bad id" })).rejects.toThrow(/case id must match/);
    await writeFile(join(evals, "other.yaml"), "name: something-else\ncases: [{id: a, task: b}]\n");
    await expect(addRecordedCase(evals, "other", run())).rejects.toThrow(/defines suite "something-else", not "other"/);
  });

  it("forge eval add turns the latest run into a case that then passes", async () => {
    const io = testIo();
    expect(await main(["run", "--provider", "echo", "--json", "Summarize the README"], io)).toBe(0);
    const add = testIo();
    expect(await main(["eval", "add", "regressions", "--from-trace", "latest"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain('created .forge/evals/regressions.yaml: case "summarize-the-readme" (Summarize the README)');
    // An echo run's cost is simulated: no cost limit is derived from it (a real run would cost something else).
    expect(add.stdout.join("\n")).toMatch(/checks: maxTurns 3 — add what a correct answer must contain/);
    expect(await readFile(join(dir, ".forge", "evals", "regressions.yaml"), "utf8")).toMatch(/Recorded from trace \S+ \(assistant, [^)]*\$[\d.]+ simulated, 1 turn\)/);
    const runIt = testIo();
    expect(await main(["eval", "run", "regressions", "--provider", "echo"], runIt)).toBe(0);
    // "latest" skips the eval's own case and judge runs: the newest run a person started is used again.
    const again = testIo();
    expect(await main(["eval", "add", "regressions", "--json"], again)).toBe(0);
    const added = JSON.parse(again.stdout.join("\n")) as { id: string };
    expect(added.id).toBe("summarize-the-readme-2");
    const recorded = [...(await readFile(join(dir, ".forge", "evals", "regressions.yaml"), "utf8")).matchAll(/Recorded from trace (\S+)/g)].map((m) => m[1]);
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toBe(recorded[0]);
    expect(recorded[0]).toMatch(/^trace_/);

    const bad = testIo();
    expect(await main(["eval", "add", "regressions", "--from-trace", "trace_nope"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain('no run with trace id "trace_nope"');
    const noName = testIo();
    expect(await main(["eval", "add"], noName)).toBe(1);
    expect(noName.stderr.join("\n")).toContain("eval add needs a suite name");
  });

  it("a chat session (one trace, a run per message) becomes a multi-turn case", async () => {
    const { Forge } = await import("../forge.js");
    const { EchoProvider } = await import("../providers/scripted.js");
    const forge = await Forge.open({ root: dir, provider: new EchoProvider(), userSkills: false, bundledSkills: false });
    let history = (await forge.run("assistant", "Remember that I like tea.", { traceId: "trace_chat1" })).messages;
    history = (await forge.run("assistant", "What do I like?", { traceId: "trace_chat1", history })).messages;
    await forge.close();
    const add = testIo();
    expect(await main(["eval", "add", "chats", "--from-trace", "trace_chat1"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain('case "remember-that-i-like-tea" (2 turns: Remember that I like tea. …)');
    const suite = parseEvalSuite(await readFile(join(dir, ".forge", "evals", "chats.yaml"), "utf8"));
    expect(suite.cases[0]).toMatchObject({ id: "remember-that-i-like-tea", turns: ["Remember that I like tea.", "What do I like?"] });
    expect(await main(["eval", "run", "chats", "--provider", "echo"], testIo())).toBe(0);
  });

  it("only runs that continued each other's conversation become turns (not workflow nodes, not a chat after /new)", async () => {
    // A workflow: two root runs of the same agent in one trace, neither continuing the other.
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(
      join(dir, ".forge", "workflows", "w.yaml"),
      "name: twostep\nnodes:\n  - id: draft\n    agent: assistant\n    prompt: 'Draft an answer: {{task}}'\n  - id: polish\n    agent: assistant\n    deps: [draft]\n    prompt: 'Polish this draft: {{draft}}'\n",
    );
    expect(await main(["workflow", "run", "twostep", "What is forge?", "--provider", "echo", "--json"], testIo())).toBe(0);
    const wf = testIo();
    expect(await main(["eval", "add", "wf", "--json"], wf)).toBe(0);
    const added = JSON.parse(wf.stdout.join("\n")) as { id: string; file: string };
    const wfSuite = parseEvalSuite(await readFile(added.file, "utf8"));
    expect(wfSuite.cases[0]?.turns).toBeUndefined();
    expect(wfSuite.cases[0]?.task).toMatch(/^Polish this draft: /);

    // A chat: "My name is Ann." → /new → "What is my name?" (same trace, fresh history).
    const { Forge } = await import("../forge.js");
    const { EchoProvider } = await import("../providers/scripted.js");
    const { chatLoop } = await import("../cli/chat-command.js");
    const forge = await Forge.open({ root: dir, provider: new EchoProvider(), userSkills: false, bundledSkills: false });
    const lines = ["My name is Ann.", "/new", "What is my name?"];
    const reader = { next: async () => lines.shift() ?? null, close() {} };
    const quiet = { ...testIo(), write: () => undefined };
    const { traceId } = await chatLoop(forge, forge.agent("assistant"), reader as never, quiet as never);
    await forge.close();
    const chat = testIo();
    expect(await main(["eval", "add", "chats", "--from-trace", traceId, "--json"], chat)).toBe(0);
    const chatSuite = parseEvalSuite(await readFile(join(dir, ".forge", "evals", "chats.yaml"), "utf8"));
    expect(chatSuite.cases[0]).toMatchObject({ task: "What is my name?" });
    expect(chatSuite.cases[0]?.turns).toBeUndefined();
  });

  it("adds only the new case's lines to an existing file: long lines, flow lists, blank lines and CRLF stay as written", async () => {
    const evalsDir = join(dir, ".forge", "evals");
    await mkdir(evalsDir, { recursive: true });
    const shipped = await readFile(join(import.meta.dirname, "..", "..", "templates", "team", "evals", "team-smoke.yaml"), "utf8");
    const crlf = [
      "# hand-written",
      "name: crlf",
      "cases:",
      `  - id: long`,
      `    task: ${"a long task that goes on ".repeat(6).trim()}`,
      "    expect: [{ contains: x }, { maxTurns: 3 }]",
      "",
      "  - id: b",
      "    task: hi",
      "",
    ].join("\r\n");
    for (const [name, original] of [["team-smoke", shipped], ["crlf", crlf]] as const) {
      const file = join(evalsDir, `${name}.yaml`);
      await writeFile(file, original);
      await addRecordedCase(evalsDir, name, run(), { file });
      const text = await readFile(file, "utf8");
      const kept = original.slice(0, original.lastIndexOf("\n") + 1);
      expect(text.startsWith(kept), name).toBe(true);
      expect(parseEvalSuite(text).cases.at(-1)?.id, name).toBe("what-does-this-repo-do");
      if (name === "crlf") expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    }
  });

  it("new suite files keep names YAML would read as numbers or null as strings", async () => {
    const evalsDir = join(dir, ".forge", "evals");
    for (const [suite, agent] of [["2026", "assistant"], ["smoke", "null"], ["other", "0x10"]] as const) {
      const added = await addRecordedCase(evalsDir, suite, run({ agent }));
      const parsed = parseEvalSuite(await readFile(added.file, "utf8"));
      expect(parsed.name).toBe(suite);
      expect(parsed.agent).toBe(agent);
    }
  });

  it("a chat recorded before runs noted their history still becomes a multi-turn case", async () => {
    const { Forge } = await import("../forge.js");
    const { EchoProvider } = await import("../providers/scripted.js");
    const forge = await Forge.open({ root: dir, provider: new EchoProvider(), userSkills: false, bundledSkills: false });
    let history = (await forge.run("assistant", "I have a list of names.", { traceId: "trace_old" })).messages;
    history = (await forge.run("assistant", "Sort them.", { traceId: "trace_old", history })).messages;
    await forge.run("assistant", "What should I do with it?", { traceId: "trace_old", history });
    await forge.close();
    // As an older forge wrote the run index: no history field.
    const runsFile = join(dir, ".forge", "runs.jsonl");
    const rows = (await readFile(runsFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    await writeFile(runsFile, rows.map(({ history: _h, ...r }) => JSON.stringify(r)).join("\n") + "\n");
    const add = testIo();
    expect(await main(["eval", "add", "old", "--from-trace", "trace_old"], add)).toBe(0);
    const suite = parseEvalSuite(await readFile(join(dir, ".forge", "evals", "old.yaml"), "utf8"));
    expect(suite.cases[0]?.turns).toEqual(["I have a list of names.", "Sort them.", "What should I do with it?"]);
  });

  it("an existing suite defined in a differently named file is updated in place", async () => {
    await mkdir(join(dir, ".forge", "evals"), { recursive: true });
    await writeFile(join(dir, ".forge", "evals", "support-cases.yml"), "# hand-written\nname: support\ncases:\n  - id: existing\n    task: hello\n");
    expect(await main(["run", "--provider", "echo", "--json", "Where are the docs?"], testIo())).toBe(0);
    const add = testIo();
    expect(await main(["eval", "add", "support"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain('updated .forge/evals/support-cases.yml: case "where-are-the-docs"');
    const text = await readFile(join(dir, ".forge", "evals", "support-cases.yml"), "utf8");
    expect(text.startsWith("# hand-written\nname: support")).toBe(true);
    expect(parseEvalSuite(text).cases.map((c) => c.id)).toEqual(["existing", "where-are-the-docs"]);
  });
});
