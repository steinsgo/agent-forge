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

  it("finds a few changes in long texts quickly (O(ND)), and still rebuilds both", () => {
    const long = Array.from({ length: 2500 }, (_, i) => `line ${i}: ${"words ".repeat(6)}`);
    const changedEnds = [...long];
    changedEnds[0] = "a new first line";
    changedEnds[2499] = "a new last line";
    let started = performance.now();
    const ends = lineDiff(long.join("\n"), changedEnds.join("\n"));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(ends.filter((d) => d.op !== " ").map((d) => d.op)).toEqual(["-", "+", "-", "+"]);
    expect(rebuild(ends, "b")).toBe(changedEnds.join("\n"));
    // Random edits all through: each found, both texts rebuilt.
    let seed = 5;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 5; round++) {
      const edited = [...long];
      for (let e = 0; e < 40; e++) {
        const at = Math.floor(rnd() * edited.length);
        if (rnd() < 0.5) edited.splice(at, 1);
        else edited.splice(at, 0, `inserted ${round}.${e}`);
      }
      started = performance.now();
      const d = lineDiff(long.join("\n"), edited.join("\n"));
      expect(performance.now() - started).toBeLessThan(2000);
      expect(rebuild(d, "a")).toBe(long.join("\n"));
      expect(rebuild(d, "b")).toBe(edited.join("\n"));
      expect(d.filter((x) => x.op !== " ").length).toBeLessThanOrEqual(40);
    }
  });

  it("prints the changes with two lines around them, and a gap between hunks", () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const b = a.replace("line 3", "LINE 3").replace("line 16", "LINE 16");
    const hunks = diffHunks(lineDiff(a, b)).map((d) => (d ? `${d.op}${d.line}` : "…"));
    expect(hunks).toEqual([" line 1", " line 2", "-line 3", "+LINE 3", " line 4", " line 5", "…", " line 14", " line 15", "-line 16", "+LINE 16", " line 17", " line 18"]);
    expect(diffHunks(lineDiff("same", "same"))).toEqual([]);
    expect(lineDiff("", "one\ntwo")).toEqual([{ op: "+", line: "one" }, { op: "+", line: "two" }]); // an empty text has no lines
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

describe("compareRuns rows", () => {
  it("keeps a step's text and its images apart, gives each stand-in a row, and says reused only for the same step", () => {
    const ts = (s: number) => new Date(Date.UTC(2026, 11, 9, 11, 0, s)).toISOString();
    const outputs = [
      { node: "pic", type: "text", fallback: [] },
      { node: "pic", type: "image", fallback: [] },
      { node: "summary", type: "text", fallback: ["research", "critique"], label: "Summary" },
      { node: "cover", type: "image", fallback: ["pic"], label: "Cover" },
    ];
    const start = (t: number, rerunOf?: string) => ({ type: "workflow.start", workflow: "w", task: "t", nodes: ["research", "critique", "summary", "pic", "cover"], outputs, ...(rerunOf ? { rerunOf: { traceId: rerunOf, steps: ["critique"] } } : {}), ts: ts(t) });
    const node = (t: number, id: string, extra: Record<string, unknown>) => ({ type: "workflow.node", workflow: "w", node: id, status: "ok", ...extra, ts: ts(t) });
    const a = [
      start(0),
      node(1, "research", { output: "facts" }),
      node(2, "critique", { output: "too long" }),
      node(3, "summary", { status: "error", detail: "timed out" }),
      node(4, "pic", { output: "a red square", artifacts: [{ path: "trace_a/pic.svg", mime: "image/svg+xml", bytes: 10 }] }),
      node(5, "cover", { artifacts: [{ path: "trace_a/cover.svg", mime: "image/svg+xml", bytes: 10 }] }),
      { type: "workflow.end", workflow: "w", status: "error", durationMs: 5, ts: ts(6) },
    ] as unknown as ForgeEvent[];
    const b = [
      start(10, "trace_a"),
      node(11, "research", { output: "facts", detail: "restored from checkpoint" }),
      node(12, "critique", { output: "fine now" }),
      node(13, "summary", { status: "error", detail: "timed out" }),
      node(14, "pic", { output: "a red square", artifacts: [{ path: "trace_b/pic.svg", mime: "image/svg+xml", bytes: 12 }], detail: "restored from checkpoint" }),
      node(15, "cover", { status: "error", detail: "no title" }),
      { type: "workflow.end", workflow: "w", status: "error", durationMs: 5, ts: ts(16) },
    ] as unknown as ForgeEvent[];
    const c = compareRuns({ traceId: "trace_a", events: a }, { traceId: "trace_b", events: b });
    expect(c.outputs.map((o) => [o.label, o.type, o.same, o.reused ?? ""])).toEqual([
      ["pic", "text", true, "B reused A's"],
      ["pic", "image", true, "B reused A's"],
      ["Summary (stand-in from research)", "text", true, "B reused A's"],
      ["Summary (stand-in from critique)", "text", false, ""],
      // B's cover failed and pic stood in: pic was reused, but A's cover came from the cover step.
      ["Cover", "image", false, ""],
    ]);
  });
});

describe("compareRuns rows after the twenty-fourth review", () => {
  const ts = (s: number) => new Date(Date.UTC(2026, 11, 9, 12, 0, s)).toISOString();
  const node = (t: number, id: string, extra: Record<string, unknown>) => ({ type: "workflow.node", workflow: "w", node: id, status: "ok", ...extra, ts: ts(t) });
  const run = (t: number, outputs: unknown[], nodes: Record<string, unknown>[]) =>
    [{ type: "workflow.start", workflow: "w", task: "t", nodes: ["research", "critique", "write", "spec", "cover"], outputs, ts: ts(t) }, ...nodes, { type: "workflow.end", workflow: "w", status: "ok", durationMs: 1, ts: ts(t + 9) }] as unknown as ForgeEvent[];

  it("pairs a final output with the other run's first stand-in on one row, not three 'not declared' ones", () => {
    const outputs = [{ node: "write", type: "text", fallback: ["research", "critique"], label: "Report" }];
    const a = run(0, outputs, [node(1, "research", { output: "facts" }), node(2, "critique", { output: "notes" }), node(3, "write", { status: "error", detail: "token cap" })]);
    const b = run(20, outputs, [node(21, "research", { output: "facts" }), node(22, "critique", { output: "notes" }), node(23, "write", { output: "the report" })]);
    const c = compareRuns({ traceId: "trace_a", events: a }, { traceId: "trace_b", events: b });
    expect(c.outputs.map((o) => [o.label, o.a?.status, o.a && "text" in o.a ? o.a.text : undefined, o.b?.status])).toEqual([["Report", "partial", "facts", "final"]]);
    expect(c.outputs[0]?.diff?.map((d) => `${d.op}${d.line}`)).toEqual(["-facts", "+the report"]);
  });

  it("tells apart two outputs that share a label by their step (R25)", () => {
    const outputs = [{ node: "research", type: "text", fallback: [], label: "Post" }, { node: "write", type: "text", fallback: [], label: "Post" }];
    const a = run(0, outputs, [node(1, "research", { output: "short" }), node(2, "write", { output: "long" })]);
    const b = run(20, outputs, [node(21, "research", { output: "short" }), node(22, "write", { output: "longer" })]);
    const c = compareRuns({ traceId: "trace_a", events: a }, { traceId: "trace_b", events: b });
    expect(c.outputs.map((o) => [o.label, o.same])).toEqual([["Post (research)", true], ["Post (write)", false]]);
  });

  it("keeps a step's text and images apart when they share a label (R26)", () => {
    const outputs = [{ node: "spec", type: "text", fallback: [], label: "Visual" }, { node: "spec", type: "image", fallback: [], label: "Visual" }];
    const a = run(0, outputs, [node(1, "spec", { output: "a red square", artifacts: [{ path: "trace_a/v.svg", mime: "image/svg+xml", bytes: 1 }] })]);
    const b = run(20, outputs, [node(21, "spec", { output: "a blue square", artifacts: [{ path: "trace_b/v.svg", mime: "image/svg+xml", bytes: 1 }] })]);
    const c = compareRuns({ traceId: "trace_a", events: a }, { traceId: "trace_b", events: b });
    expect(c.outputs.map((o) => [o.label, o.type])).toEqual([["Visual (spec)", "text"], ["Visual (spec)", "image"]]);
  });

  it("keeps an unlabelled image output on one row when a run could only stand in for it with text", () => {
    const outputs = [{ node: "cover", type: "image", fallback: ["spec"] }];
    const a = run(0, outputs, [node(1, "spec", { output: '{"title":"T"}' }), node(2, "cover", { artifacts: [{ path: "trace_a/cover.svg", mime: "image/svg+xml", bytes: 10 }] })]);
    const b = run(20, outputs, [node(21, "spec", { output: "no JSON here" }), node(22, "cover", { status: "error", detail: "no title" })]);
    const c = compareRuns({ traceId: "trace_a", events: a }, { traceId: "trace_b", events: b });
    expect(c.outputs.map((o) => [o.label, o.a?.type, o.b?.type])).toEqual([["cover", "image", "text"]]);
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

  it("counts the same files byte for byte as the same images along a chain of re-runs", async () => {
    const first = JSON.parse((await cli("workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json")).out) as { traceId: string };
    const second = JSON.parse((await cli("workflow", "run", "promote", "--trace", first.traceId, "--rerun", "review", "--provider", "echo", "--json")).out) as { traceId: string };
    const third = JSON.parse((await cli("workflow", "run", "promote", "--trace", second.traceId, "--rerun", "review", "--note", "review=again", "--provider", "echo", "--json")).out) as { traceId: string };
    // The third run re-ran the second, not the first: the cover is the same file under another name.
    const shown = await cli("trace", first.traceId, "--compare", third.traceId);
    expect(shown.out).toContain("── Cover (image): the same images");
    expect(shown.out).not.toContain("B reused A's");
    // A cover drawn again differently is not.
    const other = JSON.parse((await cli("workflow", "run", "promote", "Autumn", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", other.traceId)).out).toMatch(/── Cover \(image\): cover\.svg → cover\.svg/);
  });

  it("says what it needs", async () => {
    const first = JSON.parse((await cli("workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", "rerun")).err).toContain("is not a re-run: --compare rerun needs a run made with forge workflow run --rerun / --edit");
    expect((await cli("trace", first.traceId, "--compare", first.traceId)).err).toContain("--compare needs another run than this one");
    expect((await cli("trace", first.traceId, "--compare", "trace_nope")).err).toContain("No events for trace trace_nope");
    expect((await cli("trace", first.traceId, "--compare", "x", "--outputs")).err).toContain("--compare is a view of its own");
    expect((await cli("trace", "trace_nope", "--compare", "rerun")).err).toContain("No events for trace trace_nope");
    expect((await cli("trace", first.traceId, "--compare", "latest")).err).toContain("No other run of promote with declared outputs recorded yet.");
    const second = JSON.parse((await cli("workflow", "run", "promote", "Autumn", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", "latest")).out).toContain(`B ${second.traceId}`);
    // A run of an agent alone has no declared outputs to compare.
    const agent = JSON.parse((await cli("run", "hello", "--provider", "echo", "--json")).out) as { traceId: string };
    expect((await cli("trace", first.traceId, "--compare", agent.traceId)).err).toContain(`trace ${agent.traceId} is not a workflow run that declares outputs`);
    expect((await cli("trace", agent.traceId, "--compare", "latest")).err).toContain(`trace ${agent.traceId} is not a workflow run: --compare latest compares two runs of one workflow`);
  });
});
