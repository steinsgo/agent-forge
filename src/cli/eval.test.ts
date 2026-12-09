import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalRunRecord } from "../evals/runner.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

const FAKE = fileURLToPath(new URL("../backends/__fixtures__/fake-cli.mjs", import.meta.url));

let dir: string;
function testIo(env: NodeJS.ProcessEnv = {}): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env, color: false, stdout, stderr };
}

const SUITE = [
  "name: smoke",
  "description: echo checks",
  "cases:",
  "  - id: greets",
  "    task: say hello",
  "    expect: [{ contains: hello }, { maxTurns: 1 }]",
  "  - id: counts",
  "    task: count to 3",
  "    expect: [{ regex: '\\b3\\b' }, { notContains: '4' }]",
  "",
].join("\n");

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-eval-cli-")));
  await mkdir(join(dir, ".forge", "evals"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge eval", () => {
  it("lists suites, runs them, saves the result and compares with the previous run", async () => {
    const empty = testIo();
    expect(await main(["eval", "list"], empty)).toBe(0);
    expect(empty.stdout.join("\n")).toContain("No eval suites");

    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const first = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--label", "first"], first)).toBe(0);
    const out = first.stdout.join("\n");
    expect(out).toMatch(/greets\s+pass/);
    expect(out).toMatch(/counts\s+pass/);
    expect(out).toContain("2/2 passed (100%)");
    expect(out).toMatch(/\$[0-9.]+ simulated \(offline provider, not spent\)/); // echo spends nothing
    expect(out).toMatch(/saved \.forge\/eval-runs\/smoke\/eval_\w+\.json · details: forge eval show smoke eval_\w+/);
    expect(first.stderr.join("\n")).toMatch(/smoke: 2 case run\(s\)…\n✓ greets {2}\$[\d.]+ · [\d.k]+ tok · \d+ms/);
    const saved = await readdir(join(dir, ".forge", "eval-runs", "smoke"));
    expect(saved).toHaveLength(1);
    const rec = JSON.parse(await readFile(join(dir, ".forge", "eval-runs", "smoke", saved[0] as string), "utf8")) as EvalRunRecord;
    expect(rec).toMatchObject({ suite: "smoke", label: "first", settings: { agent: "assistant", context: "balanced", provider: "echo", repeat: 1 }, totals: { attempts: 2, passed: 2 } });
    expect(rec.cases[0]?.output).toBe("echo: say hello");

    const second = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--context", "aggressive", "--repeat", "2", "--concurrency", "2"], second)).toBe(0);
    expect(second.stdout.join("\n")).toMatch(/greets\s+2\/2/);
    expect(second.stdout.join("\n")).toMatch(/vs eval_\w+ \(first\): pass 100% → 100% · cost \$[\d.]+ → \$[\d.]+ [−+±][\d.]+% · tokens/);
    expect(second.stdout.join("\n")).toContain("note: the runs differ in context balanced → aggressive");
    expect(second.stderr.join("\n")).toContain("greets #2");

    const list = testIo();
    expect(await main(["eval", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toMatch(/smoke\s+2\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+100%\s+\$[0-9.]+ sim /);
    expect(list.stdout.join("\n")).toContain("sim: cost simulated by an offline provider (--provider echo), not spent");
    const historyText = testIo();
    expect(await main(["eval", "history", "smoke"], historyText)).toBe(0);
    expect(historyText.stdout.join("\n")).toMatch(/\$[0-9.]+ sim .*\n.*\$[0-9.]+ sim [\s\S]*sim: cost simulated/);

    const history = testIo();
    expect(await main(["eval", "history", "smoke", "--json"], history)).toBe(0);
    const runs = JSON.parse(history.stdout.join("\n")) as { id: string; label?: string; settings: Record<string, unknown> }[];
    expect(runs.map((r) => [r.label ?? "", r.settings["context"]])).toEqual([["", "aggressive"], ["first", "balanced"]]);

    const show = testIo();
    expect(await main(["eval", "show", "smoke", runs[1]?.id as string], show)).toBe(0);
    expect(show.stdout.join("\n")).toMatch(/smoke · eval_\w+ \(first\)/);
    expect(show.stdout.join("\n")).toContain("✓ greets");

    const cmp = testIo();
    expect(await main(["eval", "compare", "smoke"], cmp)).toBe(0);
    const cmpOut = cmp.stdout.join("\n");
    expect(cmpOut).toMatch(/smoke: eval_\w+ \(first\) → eval_\w+/);
    expect(cmpOut).toMatch(/greets\s+pass\s+2\/2\s+pass/);
  });

  it("exits 1 when a case fails and shows which check failed", async () => {
    await writeFile(join(dir, ".forge", "evals", "strict.yaml"), "name: strict\ncases:\n  - id: wants-30\n    task: what is the window?\n    expect: [{ contains: 30 days }]\n");
    const io = testIo();
    expect(await main(["eval", "run", "strict", "--provider", "echo"], io)).toBe(1);
    expect(io.stderr.join("\n")).toContain('✗ wants-30');
    expect(io.stderr.join("\n")).toContain('contains "30 days": missing "30 days"');
    expect(io.stdout.join("\n")).toMatch(/wants-30\s+FAIL/);
    expect(io.stdout.join("\n")).toContain("0/1 passed (0%)");
    // A regression against the previous run makes compare exit 1 as well.
    await writeFile(join(dir, ".forge", "evals", "strict.yaml"), "name: strict\ncases:\n  - id: wants-30\n    task: 30 days?\n    expect: [{ contains: 30 days }]\n");
    expect(await main(["eval", "run", "strict", "--provider", "echo"], testIo())).toBe(0);
    expect(await main(["eval", "compare", "strict"], testIo())).toBe(0);
    const runs = JSON.parse(await (async () => {
      const h = testIo();
      await main(["eval", "history", "strict", "--json"], h);
      return h.stdout.join("\n");
    })()) as { id: string }[];
    const back = testIo();
    expect(await main(["eval", "compare", "strict", runs[0]?.id as string, runs[1]?.id as string], back)).toBe(1);
    expect(back.stdout.join("\n")).toMatch(/wants-30\s+pass\s+FAIL\s+regressed/);
    // The same exit code with --json, so CI can gate on it.
    const backJson = testIo();
    expect(await main(["eval", "compare", "strict", runs[0]?.id as string, runs[1]?.id as string, "--json"], backJson)).toBe(1);
    expect((JSON.parse(backJson.stdout.join("\n")) as { regressed: number }).regressed).toBe(1);
  });

  it("validates flags and names before running anything", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const cases: [string[], RegExp][] = [
      [["eval", "run"], /needs a suite name \(suites: smoke\)/],
      [["eval", "run", "nope"], /unknown eval suite "nope" \(suites: smoke\)/],
      [["eval", "run", "smoke", "--repeat", "0"], /--repeat must be a positive integer/],
      [["eval", "run", "smoke", "--max-cost", "free"], /--max-cost must be a positive number/],
      [["eval", "run", "smoke", "--context", "huge"], /--context must be one of/],
      [["eval", "run", "smoke", "--provider", "echo", "--case", "nope"], /has no case nope/],
      [["eval", "run", "smoke", "extra"], /unexpected argument "extra"/],
      [["eval", "show", "smoke"], /no saved run of "smoke" saved/],
      [["eval", "show", "smoke", "eval_zzz"], /no saved run "eval_zzz"/],
      [["eval", "frobnicate"], /unknown eval action "frobnicate"/],
    ];
    for (const [argv, msg] of cases) {
      const io = testIo();
      expect(await main(argv, io), argv.join(" ")).toBe(1);
      expect(io.stderr.join("\n"), argv.join(" ")).toMatch(msg);
    }
    expect(await readdir(join(dir, ".forge"))).not.toContain("eval-runs");
  });

  it("warns about broken suite files but still lists the good ones", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    await writeFile(join(dir, ".forge", "evals", "bad.yaml"), "name: bad\ncases: [{id: a}]\n");
    const io = testIo();
    expect(await main(["eval", "list"], io)).toBe(1);
    expect(io.stderr.join("\n")).toMatch(/warning: \.forge\/evals\/bad\.yaml: .*task must be a non-empty string/);
    expect(io.stdout.join("\n")).toContain("smoke");
  });

  it("runs only the chosen cases and prints JSON", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--case", "counts", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n")) as EvalRunRecord & { file: string };
    expect(r.cases.map((c) => c.id)).toEqual(["counts"]);
    expect(r.file).toMatch(/eval-runs\/smoke\/eval_\w+\.json$/);
    expect(io.stderr).toEqual([]);
  });

  it("counts the tools a CLI agent used natively (Claude Code Read) for toolCalled", async () => {
    await writeFile(
      join(dir, ".forge", "evals", "cli.yaml"),
      "name: cli\ncases:\n  - id: reads\n    task: read notes.txt\n    expect: [{ toolCalled: Read }, { toolNotCalled: Bash }, { maxCostUsd: 0.05 }]\n",
    );
    const env = { PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE };
    const io = testIo(env);
    expect(await main(["eval", "run", "cli", "--provider", "claude-code", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n")) as EvalRunRecord;
    expect(r.cases[0]).toMatchObject({ pass: true, tools: { Read: 1 }, costUsd: 0.0123 });
    expect(r.settings).toMatchObject({ provider: "claude-code" });
  });

  it("calls only what an offline provider made up simulated: --provider echo still runs a CLI model for real", async () => {
    await writeFile(join(dir, ".forge", "evals", "mix.yaml"), "name: mix\ncases:\n  - {id: hello, task: say hello, expect: [{judge: says hello}]}\n");
    const env = { PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE };
    const text = async (argv: string[]) => {
      const io = testIo(env);
      await main(["eval", "run", "mix", "--provider", "echo", ...argv], io);
      return io.stdout.join("\n");
    };
    const json = async (argv: string[]) => {
      const io = testIo(env);
      await main(["eval", "run", "mix", "--provider", "echo", "--json", ...argv], io);
      return JSON.parse(io.stdout.join("\n")) as EvalRunRecord;
    };
    // Agent and judge on Claude Code: real spend, nothing simulated.
    expect(await text(["--model", "claude-code", "--judge-model", "claude-code"])).not.toContain("simulated");
    expect((await json(["--model", "claude-code", "--judge-model", "claude-code"])).totals.simulatedCostUsd).toBeUndefined();
    // Echo agent, Claude Code judge: only the agent's part is simulated.
    const mixed = await json(["--judge-model", "claude-code"]);
    expect(mixed.totals.judgeCostUsd).toBe(0.0123);
    expect(mixed.totals.simulatedCostUsd).toBeCloseTo(mixed.totals.costUsd, 10);
    expect(await text(["--judge-model", "claude-code"])).toMatch(/ \+ judge \$0\.012 \(incl\. \$[0-9.]+ simulated, not spent\)/);
    // All echo: all simulated.
    expect(await text([])).toMatch(/\$[0-9.]+ \+ judge \$[0-9.]+ simulated \(offline provider, not spent\)/);
    // A real run compared with a simulated one: said so.
    const cmp = testIo(env);
    await main(["eval", "run", "mix", "--provider", "echo", "--model", "claude-code", "--judge-model", "claude-code"], cmp);
    expect(cmp.stdout.join("\n")).toContain("note: the earlier run's cost is (partly) simulated by an offline provider: the cost comparison is not spend against spend");
  });

  it("runs one variant per model and context preset and names the cheapest at the best pass rate", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--model", "claude-haiku-4-5,claude-opus-5-5", "--context", "off,aggressive", "--label", "sweep"], io)).toBe(0);
    const out = io.stdout.join("\n");
    for (const v of ["claude-haiku-4-5 · context off", "claude-haiku-4-5 · context aggressive", "claude-opus-5-5 · context off", "claude-opus-5-5 · context aggressive"]) expect(out).toMatch(new RegExp(`${v}\\s+2/2\\s+\\$`));
    // Echo runs: the compared costs are simulated list prices, and say so.
    expect(out).toMatch(/best: claude-haiku-4-5 · context (off|aggressive) — 100% passed at \$[\d.]+ simulated \(offline provider, not spent\) \(−\d+% cost vs claude-opus-5-5 · context (off|aggressive)\)/);
    expect(out).toContain("sim: cost simulated by an offline provider (--provider echo), not spent"); // legend under the variant table
    expect(io.stderr.join("\n")).toContain("smoke · claude-opus-5-5 · context aggressive: 2 case run(s)…");
    const history = testIo();
    await main(["eval", "history", "smoke", "--json"], history);
    const runs = JSON.parse(history.stdout.join("\n")) as { label: string; settings: Record<string, unknown> }[];
    expect(runs.map((r) => r.label).sort()).toEqual(["sweep · claude-haiku-4-5 · context aggressive", "sweep · claude-haiku-4-5 · context off", "sweep · claude-opus-5-5 · context aggressive", "sweep · claude-opus-5-5 · context off"]);
    expect(runs.find((r) => r.label === "sweep · claude-opus-5-5 · context off")?.settings).toMatchObject({ model: "claude-opus-5-5", context: "off" });

    // One JUnit report with a testsuite per variant; JSON lists every run.
    const j = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--context", "light,balanced", "--json", "--junit", "out/r.xml"], j)).toBe(0);
    const parsed = JSON.parse(j.stdout.join("\n")) as { runs: { variant: string; file: string }[]; junit: string };
    expect(parsed.runs.map((r) => r.variant)).toEqual(["context light", "context balanced"]);
    const xml = await readFile(join(dir, "out", "r.xml"), "utf8");
    expect(xml).toContain('<testsuites name="forge eval" tests="4" failures="0" errors="0" skipped="0"');
    expect(xml).toContain('<testsuite name="smoke (context light)"');
    expect(xml).toContain('<testsuite name="smoke (context balanced)"');
  });

  it("--skills on,off measures what the skills add (the index leaves the prompt)", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--skills", "on,off", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n")) as { runs: { variant: string; settings: Record<string, unknown>; totals: { tokens: number } }[] };
    expect(r.runs.map((x) => x.variant)).toEqual(["skills on", "skills off"]);
    expect(r.runs[1]?.settings).toMatchObject({ skills: "off" });
    expect(r.runs[0]?.settings).not.toHaveProperty("skills");
    expect(r.runs[1]?.totals.tokens).toBeLessThan(r.runs[0]?.totals.tokens ?? 0);
    const bad = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--skills", "maybe"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain('--skills takes on, off and/or preload, e.g. on,off (got "maybe")');
  });

  it("--skills preload saves the mode with the run", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--skills", "on,preload", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n")) as { runs: { variant: string; settings: Record<string, unknown> }[] };
    expect(r.runs.map((x) => x.variant)).toEqual(["skills on", "skills preload"]);
    expect(r.runs[1]?.settings).toMatchObject({ skills: "preload" });
  });

  it("counts earlier variants against --max-cost and rejects empty list entries", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--model", "claude-haiku-4-5,claude-opus-5-5", "--max-cost", "0.000001"], io)).toBe(1);
    expect(io.stdout.join("\n")).toMatch(/claude-opus-5-5\s+0\/0 \(\+2 skipped\)/);
    expect(io.stderr.join("\n")).toContain("skipped: cost cap of $0.000001 reached");
    const bad = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--context", "off,"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain('--context: empty entry in "off,"');
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--context", "off,huge"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain('(got "huge")');
  });

  it("runs the judge through a CLI without the CLI's own tools", async () => {
    await writeFile(join(dir, ".forge", "evals", "cli.yaml"), "name: cli\ncases:\n  - id: graded\n    task: say something\n    expect: [{ judge: Says something }]\n");
    const env = { PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE };
    const io = testIo(env);
    expect(await main(["eval", "run", "cli", "--provider", "claude-code", "--json"], io)).toBe(1);
    const r = JSON.parse(io.stdout.join("\n")) as EvalRunRecord;
    const judgeTrace = r.cases[0]?.judge?.traceIds[0] as string;
    const { readTrace } = await import("../tracing/recorder.js");
    const { workspacePaths } = await import("../storage/workspace.js");
    const events = await readTrace(workspacePaths(dir), judgeTrace);
    // The fake CLI echoes its argv: the judge's call carried --tools "".
    // (The trace keeps the first 2,000 characters of a reply; argv comes first.)
    const text = (evs: typeof events) => {
      const reply = evs.find((e) => e.type === "model.response");
      return reply && "text" in reply ? String(reply.text) : "";
    };
    expect(text(events)).toContain('"--tools",""');
    // The agent under test keeps Claude Code's tools.
    const agentEvents = await readTrace(workspacePaths(dir), r.cases[0]?.traceId as string);
    expect(text(agentEvents)).toContain('{"args":["-p"');
    expect(text(agentEvents)).not.toContain('"--tools"');
  });

  it("an agent definition with nativeTools: false runs its CLI without the CLI's own tools", async () => {
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "confined.md"), "---\nname: confined\ntools: [read_file, search_text, write_file]\nnativeTools: false\n---\nAnswer from the files.\n");
    const io = testIo({ PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE });
    expect(await main(["run", "--agent", "confined", "--provider", "claude-code", "--json", "hi"], io)).toBe(0);
    const out = (JSON.parse(io.stdout.join("\n")) as { output: string }).output;
    // The fake CLI echoes its argv: no built-in tools; forge's read-only file tools are bridged over MCP
    // instead (writes are not: they would bypass the CLI's access mode).
    expect(out).toContain('"--tools",""');
    expect(out).toContain('"--mcp-config"');
    expect(out).toContain("without its built-in tools: act only through the orchestrator tools listed here");
    expect(out).toMatch(/\(in Claude Code: mcp__forge__<name>\): read_file\(path, [^)]*\), search_text\(/);
    expect(out).toContain("NOT available in this session: write_file.");
    expect(out).not.toContain("Use your built-in tools");
  });

  it("Ctrl-C aborts the running case, skips the rest and still saves the run (exit 130)", async () => {
    await writeFile(join(dir, ".forge", "evals", "hang.yaml"), "name: hang\ncases:\n  - {id: stuck, task: 'FAKE:hang'}\n  - {id: later, task: never runs}\n");
    const io = testIo({ PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE });
    // Only the command's own handler may see the synthetic signal.
    const saved = process.listeners("SIGINT");
    process.removeAllListeners("SIGINT");
    const timer = setInterval(() => {
      if (process.listenerCount("SIGINT") > 0) (process.emit as (event: string) => boolean)("SIGINT");
    }, 300);
    let code: number;
    try {
      code = await main(["eval", "run", "hang", "--provider", "claude-code"], io);
    } finally {
      clearInterval(timer);
      process.removeAllListeners("SIGINT");
      for (const l of saved) process.on("SIGINT", l as (s: NodeJS.Signals) => void);
    }
    expect(code).toBe(130);
    expect(io.stderr.join("\n")).toContain("interrupted: stopping the running cases");
    const files = await readdir(join(dir, ".forge", "eval-runs", "hang"));
    const rec = JSON.parse(await readFile(join(dir, ".forge", "eval-runs", "hang", files[0] as string), "utf8")) as EvalRunRecord;
    expect(rec.cases.map((c) => [c.id, c.status])).toEqual([["stuck", "aborted"], ["later", "skipped"]]);
    expect(rec.stopped).toBe("aborted");
  });

  it("gates a run of workflow cases on an earlier run with the same settings (no agent of its own)", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "post.yaml"), 'name: post\nnodes:\n  - { id: draft, agent: assistant, prompt: "Write about {{task}}" }\noutputs: [draft]\n');
    await writeFile(join(dir, ".forge", "evals", "wf.yaml"), "name: wf\nworkflow: post\ncases:\n  - { id: c, task: Spring }\n");
    expect(await main(["eval", "run", "wf", "--provider", "echo"], testIo())).toBe(0);
    const gated = testIo();
    expect(await main(["eval", "run", "wf", "--provider", "echo", "--max-cost-increase", "50"], gated)).toBe(0);
    expect(gated.stdout.join("\n")).toMatch(/gate cost .*: ok/);

    // On another model, the workflow's steps run on it too: no earlier run vouches for that, so nothing runs.
    const other = testIo();
    expect(await main(["eval", "run", "wf", "--provider", "echo", "--model", "claude-haiku-5-5", "--max-cost-increase", "50"], other)).toBe(1);
    expect(other.stderr.join("\n")).toContain('no earlier run of "wf" has the same settings');
    expect(await readdir(join(dir, ".forge", "eval-runs", "wf"))).toHaveLength(2);

    // A suite with an agent case and a workflow case: one workflow case is gated on the full run.
    await writeFile(join(dir, ".forge", "evals", "mixed.yaml"), "name: mixed\ncases:\n  - { id: plain, task: Hello }\n  - { id: wf, workflow: post, task: Spring }\n");
    expect(await main(["eval", "run", "mixed", "--provider", "echo"], testIo())).toBe(0);
    // (Tokens: the offline provider's simulated cache made the full run's workflow case cheaper.)
    const one = testIo();
    expect(await main(["eval", "run", "mixed", "--case", "wf", "--provider", "echo", "--max-token-increase", "50"], one)).toBe(0);
    expect(one.stdout.join("\n")).toMatch(/gate tokens .*: ok/);
  });

  it("gates cost and tokens against a committed baseline file in run and compare", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    // Gates need something to compare with: refused before anything runs.
    const early = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--max-cost-increase", "10"], early)).toBe(1);
    expect(early.stderr.join("\n")).toContain("the cost/token gates need a baseline");
    expect(await readdir(join(dir, ".forge"))).not.toContain("eval-runs");

    const first = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--json"], first)).toBe(0);
    const saved = JSON.parse(first.stdout.join("\n")) as EvalRunRecord & { file: string };
    await mkdir(join(dir, "baselines"));
    const base = JSON.parse(await readFile(saved.file, "utf8")) as EvalRunRecord;
    await writeFile(join(dir, "baselines", "smoke.json"), JSON.stringify(base));
    // A cheaper baseline: the same run now costs twice as much per case.
    await writeFile(join(dir, "baselines", "cheap.json"), JSON.stringify({ ...base, cases: base.cases.map((c) => ({ ...c, costUsd: c.costUsd / 2 })) }));

    const same = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--baseline", "baselines/smoke.json", "--max-cost-increase", "0", "--max-token-increase", "0"], same)).toBe(0);
    expect(same.stdout.join("\n")).toMatch(/vs eval_\w+ \(baseline\): pass 100% → 100%/);
    expect(same.stdout.join("\n")).toMatch(/gate cost \$[\d.]+ → \$[\d.]+ \(±0(\.0)?%, at most \+0%\): ok/);
    expect(same.stdout.join("\n")).toMatch(/gate tokens [\d.k]+ → [\d.k]+ \(±0(\.0)?%, at most \+0%\): ok/);

    const dearer = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--baseline", "baselines/cheap.json", "--max-cost-increase", "10%", "--json"], dearer)).toBe(1);
    const r = JSON.parse(dearer.stdout.join("\n")) as { gates: { metric: string; ok: boolean; changePct: number }[] };
    expect(r.gates).toEqual([expect.objectContaining({ metric: "cost", ok: false })]);
    expect(r.gates[0]?.changePct).toBeCloseTo(100, 5);

    const cmp = testIo();
    expect(await main(["eval", "compare", "smoke", "baselines/cheap.json", saved.id, "--max-cost-increase", "150"], cmp)).toBe(0);
    expect(cmp.stdout.join("\n")).toMatch(/gate cost .*\(\+100%, at most \+150%\): ok/);
    const cmp2 = testIo();
    expect(await main(["eval", "compare", "smoke", "baselines/cheap.json", saved.id, "--max-cost-increase", "50"], cmp2)).toBe(1);
    expect(cmp2.stdout.join("\n")).toMatch(/gate cost .*\(\+100%, at most \+50%\): FAIL/);

    // Wrong baselines are refused before running.
    await writeFile(join(dir, ".forge", "evals", "other.yaml"), "name: other\ncases: [{id: a, task: b}]\n");
    for (const [argv, msg] of [
      [["eval", "run", "other", "--provider", "echo", "--baseline", "baselines/smoke.json"], /baselines\/smoke\.json is a run of suite "smoke", not "other"/],
      [["eval", "run", "smoke", "--provider", "echo", "--baseline", "baselines/none.json"], /baselines\/none\.json is not a saved eval run/],
      [["eval", "run", "smoke", "--provider", "echo", "--baseline", "baselines/smoke.json", "--context", "off,light"], /take a single variant/],
      [["eval", "compare", "smoke", "baselines/smoke.json", "--max-token-increase", "lots"], /--max-token-increase must be a percentage/],
    ] as [string[], RegExp][]) {
      const io = testIo();
      expect(await main(argv, io), argv.join(" ")).toBe(1);
      expect(io.stderr.join("\n"), argv.join(" ")).toMatch(msg);
    }
  });

  it("compares with the newest run with the same settings that ran every case, and says what it did not compare", async () => {
    const suiteWith = (bTask: string, extra = "") =>
      writeFile(join(dir, ".forge", "evals", "s.yaml"), `name: s\ncases:\n  - id: a\n    task: short question\n  - id: b\n    task: ${JSON.stringify(bTask)}\n${extra}`);
    const run = async (...argv: string[]) => {
      const io = testIo();
      const code = await main(["eval", "run", "s", "--provider", "echo", ...argv], io);
      return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
    };
    await suiteWith("another short question");
    const full = await run("--json");
    const fullId = (JSON.parse(full.out) as EvalRunRecord).id;
    expect((await run("--context", "light")).code).toBe(0); // another preset: not comparable
    expect((await run("--case", "a")).code).toBe(0); // then a quick partial run
    // Case b's prompt grows ~50x: the gates must see it, not hide behind the partial run.
    await suiteWith(`another short question ${"with a lot more context ".repeat(2000)}`);
    const gated = await run("--max-cost-increase", "10", "--max-token-increase", "10");
    expect(gated.code).toBe(1);
    expect(gated.out).toContain(`vs ${fullId}: `);
    expect(gated.out).toMatch(/gate cost .*: FAIL/);
    expect(gated.out).toMatch(/gate tokens .*: FAIL/);

    // A new case no earlier run has: compared over the others, and named.
    await suiteWith("another short question", "  - id: c\n    task: brand new\n");
    const added = await run("--max-token-increase", "1000");
    expect(added.out).toContain("not compared (not run there): c");
    expect(added.out).toMatch(/gate tokens .*at most \+1000%, over 2 of 3 cases\): ok/);

    // Settings no earlier run had: refused before running; an explicit baseline is compared but flagged.
    const other = await run("--context", "aggressive", "--max-cost-increase", "10");
    expect(other.code).toBe(1);
    expect(other.err).toContain('no earlier run of "s" has the same settings');
    const named = await run("--context", "aggressive", "--baseline", fullId);
    expect(named.out).toContain("note: the runs differ in context balanced → aggressive");
  });

  it("an unpriced model fails maxCostUsd checks and the cost gate instead of passing at $0", async () => {
    await writeFile(join(dir, ".forge", "evals", "p.yaml"), "name: p\ncases:\n  - id: a\n    task: hi\n    expect: [{ maxCostUsd: 0.01 }]\n");
    // A typo in pricing.json is reported, not silently ignored.
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "mystery-model-m1", inputPerMtok: 1, outputPerMTok: 2 }] }));
    const first = testIo();
    expect(await main(["eval", "run", "p", "--provider", "echo", "--model", "mystery-model-m1"], first)).toBe(1);
    expect(first.stderr.join("\n")).toMatch(/warning: .*pricing\.json: models\[0\] \(mystery-model-m1\): unknown field\(s\) inputPerMtok/);
    expect(first.stderr.join("\n")).toContain("maxCostUsd 0.01: cost unknown: no price for mystery-model-m1 (add it to .forge/pricing.json)");
    expect(first.stdout.join("\n")).toContain("no price for mystery-model-m1: costs incomplete");
    const gated = testIo();
    expect(await main(["eval", "run", "p", "--provider", "echo", "--model", "mystery-model-m1", "--max-cost-increase", "10", "--json"], gated)).toBe(1);
    const r = JSON.parse(gated.stdout.join("\n")) as EvalRunRecord & { gates: { metric: string; ok: boolean; unpriced?: string[] }[] };
    expect(r.unpriced).toEqual(["mystery-model-m1"]);
    expect(r.cases[0]?.unpriced).toEqual(["mystery-model-m1"]);
    expect(r.gates).toEqual([expect.objectContaining({ metric: "cost", ok: false, unpriced: ["mystery-model-m1"] })]);
    const text = testIo();
    expect(await main(["eval", "compare", "p", "--max-cost-increase", "10"], text)).toBe(1);
    expect(text.stdout.join("\n")).toContain("gate cost unknown (no price for mystery-model-m1: add it to .forge/pricing.json): FAIL");
  });

  it("stops at the first case that fails for a reason every case shares (the agent CLI is missing)", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo({ PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: join(dir, "no-such-claude") });
    expect(await main(["eval", "run", "smoke", "--provider", "claude-code", "--json"], io)).toBe(1);
    const r = JSON.parse(io.stdout.join("\n")) as EvalRunRecord;
    expect(r.cases.map((c) => c.status)).toEqual(["error", "skipped"]);
    expect(r.cases[0]?.error).toContain("Claude Code is not installed or not on PATH");
    expect(r.stopped).toMatch(/not installed or not on PATH.*\(the remaining cases would fail the same way\)$/);
  });

  it("a run in which every case failed before the model answered (an outage) is never the baseline", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const good = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--json"], good)).toBe(0);
    const goodRun = JSON.parse(good.stdout.join("\n")) as EvalRunRecord & { file: string };
    // As a CLI at its usage limit leaves it: every case an error, no tokens, $0.
    const outage: EvalRunRecord = {
      ...goodRun,
      id: "eval_outage",
      startedAt: new Date(Date.parse(goodRun.startedAt) + 60_000).toISOString(),
      cases: goodRun.cases.map((c) => ({ ...c, status: "error", pass: false, error: "Claude Code failed: You've hit your limit", costUsd: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } })),
    };
    const { file: _f, ...record } = outage as EvalRunRecord & { file?: string };
    await writeFile(join(dir, ".forge", "eval-runs", "smoke", "eval_outage.json"), JSON.stringify(record));
    const gated = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--max-cost-increase", "50"], gated)).toBe(0);
    expect(gated.stdout.join("\n")).toContain(`vs ${goodRun.id}`);
    expect(gated.stdout.join("\n")).toMatch(/gate cost .*: ok/);
  });

  it("a variant whose model has no price is never 'the cheapest', and its cost shows as unknown", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    const io = testIo();
    await main(["eval", "run", "smoke", "--provider", "echo", "--model", "claude-haiku-4-5,mystery-model-z"], io);
    const out = io.stdout.join("\n");
    expect(out).toMatch(/mystery-model-z\s+2\/2\s+unknown \(no price: mystery-model-z\)/);
    expect(out).toMatch(/best: claude-haiku-4-5 — 100% passed at \$/);
    const only = testIo();
    await main(["eval", "run", "smoke", "--provider", "echo", "--model", "mystery-model-z,other-mystery-y"], only);
    expect(only.stdout.join("\n")).toMatch(/best: mystery-model-z — 100% passed \(cost unknown: no price for mystery-model-z; add it to \.forge\/pricing\.json\)/);
  });

  it("records the model the agent actually ran on: a run on another model is not the gates' baseline", async () => {
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), SUITE);
    await mkdir(join(dir, ".forge", "agents"), { recursive: true });
    const agent = (model: string) => writeFile(join(dir, ".forge", "agents", "assistant.md"), `---\nname: assistant\nmodel: ${model}\n---\nYou help.\n`);
    await agent("claude-haiku-4-5");
    const first = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--json"], first)).toBe(0);
    expect((JSON.parse(first.stdout.join("\n")) as EvalRunRecord).settings).toMatchObject({ model: "claude-haiku-4-5" });
    // The definition now names another model: the haiku run cannot vouch for its cost, so nothing runs.
    await agent("claude-opus-5-5");
    const gated = testIo();
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--max-cost-increase", "10"], gated)).toBe(1);
    expect(gated.stderr.join("\n")).toContain('no earlier run of "smoke" has the same settings');
    expect(await readdir(join(dir, ".forge", "eval-runs", "smoke"))).toHaveLength(1);
  });

  it("init --template team adds the example eval suite", async () => {
    const io = testIo();
    expect(await main(["init", "--template", "team"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("created .forge/evals/team-smoke.yaml");
    const list = testIo();
    expect(await main(["eval", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toMatch(/team-smoke\s+\d+/);
  });
});
