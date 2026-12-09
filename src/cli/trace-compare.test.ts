import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "./format.js";
import { main } from "./main.js";
import type { ForgeEvent } from "../core/events.js";
import { compareRuns, diffHunks, lineDiff, type DiffLine } from "../orchestration/compare.js";

// forge trace <id> --compare <id|rerun>: two runs of a workflow side by side, in the terminal.

const rebuild = (diff: readonly DiffLine[], side: "a" | "b") => diff.filter((d) => d.op === " " || d.op === (side === "a" ? "-" : "+")).map((d) => d.line).join("\n");

describe("lineDiff", () => {
  it("marks the lines only in A or only in B, and both texts can be read back from it", () => {
    const a = "🔥 跑 agent 最怕什么？\n\n✅ 每个 agent 花了多少\n✅ 预算超了自动停\n\n#AI工具 #开源";
    const b = "🔥 做 AI agent 的朋友看过来！\n\n✅ 每个 agent 花了多少\n✅ 预算超了自动停，不再半夜烧钱\n\n#AI工具 #开源\n";
    const d = lineDiff(a, b);
    expect(d.filter((x) => x.op !== " ")).toEqual([
      { op: "-", line: "🔥 跑 agent 最怕什么？" },
      { op: "+", line: "🔥 做 AI agent 的朋友看过来！" },
      { op: "-", line: "✅ 预算超了自动停" },
      { op: "+", line: "✅ 预算超了自动停，不再半夜烧钱" },
      { op: "+", line: "" },
    ]);
    expect(rebuild(d, "a")).toBe(a);
    expect(rebuild(d, "b")).toBe(b);
    let seed = 3;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const words = ["a", "b", "c", "中文", "", "✅ x"];
    for (let n = 0; n < 200; n++) {
      const text = () => Array.from({ length: Math.floor(rnd() * 8) }, () => words[Math.floor(rnd() * words.length)]).join("\n");
      const [x, y] = [text(), text()];
      const dd = lineDiff(x, y);
      expect(rebuild(dd, "a")).toBe(x);
      expect(rebuild(dd, "b")).toBe(y);
    }
  });

  it("prints the changes with two lines around them, and a gap between hunks", () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const b = a.replace("line 3", "LINE 3").replace("line 16", "LINE 16");
    const hunks = diffHunks(lineDiff(a, b)).map((d) => (d ? `${d.op}${d.line}` : "…"));
    expect(hunks).toEqual([" line 1", " line 2", "-line 3", "+LINE 3", " line 4", " line 5", "…", " line 14", " line 15", "-line 16", "+LINE 16", " line 17", " line 18"]);
    expect(diffHunks(lineDiff("same", "same"))).toEqual([]);
  });
});

describe("compareRuns", () => {
  it("keeps an output on one row when a run could only stand in for its image with text", () => {
    const ts = (s: number) => new Date(Date.UTC(2026, 11, 9, 10, 0, s)).toISOString();
    const start = (t: number) => ({ type: "workflow.start", workflow: "w", task: "t", nodes: ["spec", "cover"], outputs: [{ node: "cover", type: "image", fallback: ["spec"], label: "Cover" }], ts: ts(t) });
    const a = [
      start(0),
      { type: "workflow.node", workflow: "w", node: "spec", status: "ok", output: '{"title":"T"}', ts: ts(1) },
      { type: "workflow.node", workflow: "w", node: "cover", status: "ok", artifacts: [{ path: "trace_a/cover.svg", mime: "image/svg+xml", bytes: 10 }], ts: ts(2) },
      { type: "workflow.end", workflow: "w", status: "ok", durationMs: 2, ts: ts(3) },
    ] as unknown as ForgeEvent[];
    const b = [
      start(10),
      { type: "workflow.node", workflow: "w", node: "spec", status: "ok", output: "no JSON here", ts: ts(11) },
      { type: "workflow.node", workflow: "w", node: "cover", status: "error", detail: "no title", ts: ts(12) },
      { type: "workflow.end", workflow: "w", status: "error", durationMs: 2, ts: ts(13) },
    ] as unknown as ForgeEvent[];
    const c = compareRuns({ traceId: "trace_b", events: b }, { traceId: "trace_a", events: a });
    expect([c.a.traceId, c.b.traceId]).toEqual(["trace_a", "trace_b"]); // A the earlier
    expect(c.outputs).toHaveLength(1);
    expect(c.outputs[0]).toMatchObject({ label: "Cover", same: false, a: { type: "image", status: "final", images: ["cover.svg"] }, b: { type: "text", status: "partial", text: "no JSON here" } });
    expect(c.outputs[0]?.diff).toBeUndefined();
  });
});

describe("forge trace --compare", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-compare-")));
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(
      join(dir, ".forge", "workflows", "promote.yaml"),
      [
        "name: promote",
        "nodes:",
        '  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }',
        '  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }',
        "  - id: cover",
        "    deps: [draft]",
        '    render: { template: cover, fields: { title: "{{task}}" } }',
        "outputs:",
        "  - { node: review, label: Final post }",
        "  - { node: cover, type: image, label: Cover }",
        "",
      ].join("\n"),
    );
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const cli = async (...args: string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: Io = { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false };
    const code = await main(args, io);
    return { code, out: stdout.join("\n"), err: stderr.join("\n") };
  };

  it("compares a re-run with the run it re-ran: the changed text, the reused cover", async () => {
    const first = JSON.parse((await cli("workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json")).out) as { traceId: string };
    const again = await cli("workflow", "run", "promote", "--trace", first.traceId, "--rerun", "review", "--note", "review=shorter", "--provider", "echo", "--json");
    expect(again.code).toBe(0);
    const second = JSON.parse(again.out) as { traceId: string };

    const shown = await cli("trace", "latest", "--compare", "rerun");
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("compare two runs of promote");
    expect(shown.out).toContain(`A ${first.traceId}`);
    expect(shown.out).toContain(`B ${second.traceId}`);
    expect(shown.out).toContain(`re-run of ${first.traceId}`);
    expect(shown.out).toMatch(/── Final post \(text\): \d+ lines added, \d+ removed/);
    expect(shown.out).toContain("+ Note for this run: shorter");
    expect(shown.out).toContain("── Cover (image): the same images (B reused A's: not run again)");

    // The order does not depend on which run is named first; --json has it all.
    const json = JSON.parse((await cli("trace", first.traceId, "--compare", second.traceId, "--json")).out) as {
      a: { traceId: string; simulated?: boolean };
      b: { traceId: string; rerunOf?: string };
      outputs: { label: string; same: boolean; reused?: string; diff?: { op: string; line: string }[] }[];
    };
    expect([json.a.traceId, json.b.traceId, json.b.rerunOf, json.a.simulated]).toEqual([first.traceId, second.traceId, first.traceId, true]);
    expect(json.outputs.map((o) => [o.label, o.same, o.reused ?? ""])).toEqual([
      ["Final post", false, ""],
      ["Cover", true, "B reused A's"],
    ]);
    expect(json.outputs[0]?.diff?.some((d) => d.op === "+" && d.line === "Note for this run: shorter")).toBe(true);
    // A re-run in the terminal says how to see what it changed.
    const plain = await cli("workflow", "run", "promote", "--trace", second.traceId, "--rerun", "review", "--provider", "echo");
    expect(plain.err).toMatch(/compare with the run it re-ran: forge trace trace_\S+ --compare rerun/);
  });

  it("says what it needs", async () => {
    const first = JSON.parse((await cli("workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", "rerun")).err).toContain("is not a re-run: --compare rerun needs a run made with forge workflow run --rerun / --edit");
    expect((await cli("trace", first.traceId, "--compare", first.traceId)).err).toContain("--compare needs another run than this one");
    expect((await cli("trace", first.traceId, "--compare", "trace_nope")).err).toContain("No events for trace trace_nope");
    expect((await cli("trace", first.traceId, "--compare", "x", "--outputs")).err).toContain("--compare is a view of its own");
    // A run of an agent alone has no declared outputs to compare.
    const agent = JSON.parse((await cli("run", "hello", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", agent.traceId)).err).toContain(`trace ${agent.traceId} is not a workflow run that declares outputs`);
  });
});
