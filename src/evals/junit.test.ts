import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../cli/main.js";
import { emptyUsage } from "../core/types.js";
import { evalRunToJUnit } from "./junit.js";
import type { EvalCaseResult, EvalRunRecord } from "./runner.js";

const base = (o: Partial<EvalCaseResult>): EvalCaseResult => ({ id: "x", attempt: 1, agent: "assistant", status: "ok", pass: true, checks: [], output: "", costUsd: 0.001, usage: { ...emptyUsage(), inputTokens: 90, outputTokens: 10 }, turns: 1, modelCalls: 1, durationMs: 1500, tools: {}, ...o });

function record(cases: EvalCaseResult[]): EvalRunRecord {
  const ran = cases.filter((c) => c.status !== "skipped");
  return {
    version: 1,
    id: "eval_0abc",
    suite: "support",
    label: 'pr <42> & "co"',
    startedAt: "2026-12-04T00:00:00.000Z",
    finishedAt: "2026-12-04T00:00:05.000Z",
    settings: { agent: "assistant", model: "claude-haiku-4-5", repeat: 1 },
    cases,
    totals: { attempts: cases.length, passed: ran.filter((c) => c.pass).length, failed: ran.filter((c) => !c.pass).length, skipped: cases.length - ran.length, passRate: 0.25, costUsd: 0.004, judgeCostUsd: 0.001, usage: emptyUsage(), tokens: 400, durationMs: 5000 },
  };
}

describe("evalRunToJUnit", () => {
  it("maps passes, failed checks, crashed runs and skipped cases to JUnit", () => {
    const xml = evalRunToJUnit(
      record([
        base({ id: "ok-case", output: "fine", traceId: "trace_1", tools: { read_file: 2 } }),
        base({
          id: "wrong",
          pass: false,
          output: "Use <b>60</b> days & more \u0001 \ud800 'quoted'",
          checks: [
            { kind: "status", pass: true, detail: "status ok: ended ok" },
            { kind: "contains", pass: false, detail: 'contains "30 days": missing "30 days"' },
            { kind: "judge", pass: false, skipped: true, detail: "judge: not judged" },
          ],
          judge: { costUsd: 0.0005, usage: emptyUsage(), traceIds: ["trace_j"] },
        }),
        base({ id: "crashed", status: "error", pass: false, error: "provider exploded", checks: [{ kind: "status", pass: false, detail: "status ok: ended error" }] }),
        base({ id: "later", status: "skipped", pass: false, error: "skipped: cost cap of $0.01 reached", durationMs: 0 }),
      ]),
    );
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="forge eval" tests="4" failures="1" errors="1" skipped="1" time="5.000">')).toBe(true);
    expect(xml).toContain('<testsuite name="support" tests="4" failures="1" errors="1" skipped="1" time="5.000" timestamp="2026-12-04T00:00:00.000Z">');
    expect(xml).toContain('<property name="label" value="pr &lt;42&gt; &amp; &quot;co&quot;"/>');
    expect(xml).toContain('<property name="model" value="claude-haiku-4-5"/>');
    expect(xml).toContain('<property name="costUsd" value="0.005000"/>');
    expect(xml).not.toContain("simulatedCostUsd");
    // A run whose cost an offline provider made up says how much.
    const sim = record([base({ id: "ok-case" })]);
    sim.totals.simulatedCostUsd = 0.004;
    expect(evalRunToJUnit(sim)).toContain('<property name="simulatedCostUsd" value="0.004000"/>');
    expect(xml).toMatch(/<testcase classname="support" name="ok-case" time="1.500">\n {6}<system-out>agent: assistant\nstatus: ok · cost \$0.001000 · 100 tokens · 1 turns\ntrace: trace_1 \(forge trace trace_1\)\ntools: read_file×2\n\nfine<\/system-out>\n {4}<\/testcase>/);
    expect(xml).toContain('<failure message="contains &quot;30 days&quot;: missing &quot;30 days&quot;" type="contains">contains &quot;30 days&quot;: missing &quot;30 days&quot;</failure>');
    expect(xml).toContain("+ judge $0.000500");
    // Markup in the answer is escaped; characters XML cannot carry become U+FFFD.
    expect(xml).toContain("Use &lt;b&gt;60&lt;/b&gt; days &amp; more � � &apos;quoted&apos;");
    expect(xml).toContain('<error message="status ok: ended error" type="status">status ok: ended error\nerror: provider exploded</error>');
    expect(xml).toContain('<testcase classname="support" name="later" time="0.000">\n      <skipped message="skipped: cost cap of $0.01 reached"/>\n    </testcase>');
    // Nothing unescaped slips into text or attributes.
    const text = xml.replace(/<\/?[a-z-]+(?: [a-zA-Z]+="[^"<>]*")*\/?>|<\?xml[^>]*\?>/g, "");
    expect(text).not.toMatch(/[<>]/);
  });

  it("numbers attempts when cases were repeated", () => {
    const xml = evalRunToJUnit(record([base({ id: "a" }), base({ id: "a", attempt: 2 })]));
    expect(xml).toContain('name="a #1"');
    expect(xml).toContain('name="a #2"');
  });
});

describe("forge eval run --junit", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-junit-")));
    await mkdir(join(dir, ".forge", "evals"), { recursive: true });
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), "name: smoke\ncases:\n  - {id: hello, task: say hello, expect: [{contains: hello}]}\n  - {id: bye, task: say hi, expect: [{contains: bye}]}\n");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("writes the report relative to the current directory, also when cases fail", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {}, cwd: dir, env: {}, color: false };
    // Missing directories are created, like other test reporters do.
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--junit", "reports/ci/evals.xml"], io)).toBe(1);
    expect(out.join("\n")).toContain("JUnit XML: reports/ci/evals.xml");
    out.length = 0;
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--junit", "reports/evals.xml"], io)).toBe(1);
    expect(out.join("\n")).toContain("JUnit XML: reports/evals.xml");
    const xml = await readFile(join(dir, "reports", "evals.xml"), "utf8");
    expect(xml).toContain('tests="2" failures="1" errors="0" skipped="0"');
    expect(xml).toContain('<testcase classname="smoke" name="hello"');
    expect(xml).toContain('<failure message="contains &quot;bye&quot;: missing &quot;bye&quot;" type="contains">');
    const bad = { ...io, err: (s: string) => out.push(s) };
    expect(await main(["eval", "run", "smoke", "--provider", "echo", "--junit", " "], bad)).toBe(1);
    expect(out.join("\n")).toContain("--junit needs a file path");
  });
});
