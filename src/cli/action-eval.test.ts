import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// scripts/action-eval.sh is what the GitHub Action (action.yml) runs; here it runs forge from source.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let ws: string;
beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), "forge-action-"));
  await mkdir(join(ws, ".forge", "evals"), { recursive: true });
  await writeFile(
    join(ws, ".forge", "evals", "smoke.yaml"),
    "name: smoke\ncases:\n  - id: answers\n    task: hello from CI\n    expect:\n      - contains: 'echo: hello from CI'\n  - id: picky\n    task: something else\n    expect:\n      - contains: never said\n",
  );
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

function action(inputs: Record<string, string>) {
  const out = join(ws, "github-output");
  const summary = join(ws, "step-summary");
  const r = spawnSync("bash", [join(repo, "scripts", "action-eval.sh")], {
    cwd: ws,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      FORGE_CMD: `${join(repo, "node_modules", ".bin", "tsx")} ${join(repo, "src", "cli", "main.ts")}`,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
      ...inputs,
    },
    timeout: 60_000,
  });
  return { ...r, out, summary };
}

describe.skipIf(process.platform === "win32")("GitHub Action script (scripts/action-eval.sh)", () => {
  it("runs the suite, fails the step when a case fails, and leaves a JUnit report, an output and a job summary", async () => {
    const r = action({ INPUT_SUITE: "smoke", INPUT_PROVIDER: "echo", INPUT_JUNIT: "junit.xml" });
    expect(r.status).toBe(1); // "picky" fails
    expect(r.stdout).toContain("1/2 passed");
    expect(await readFile(r.out, "utf8")).toBe(`junit=${ws}/junit.xml\n`);
    expect(await readFile(join(ws, "junit.xml"), "utf8")).toMatch(/tests="2" failures="1"/);
    const summary = await readFile(r.summary, "utf8");
    expect(summary).toMatch(/^### forge eval: smoke ❌ failed/);
    expect(summary).toContain("answers");

    const one = action({ INPUT_SUITE: "smoke", INPUT_PROVIDER: "echo", INPUT_ARGS: "--case answers" });
    expect(one.status).toBe(0);
    expect(existsSync(join(ws, "forge-eval-junit.xml"))).toBe(true);
    expect(await readFile(one.summary, "utf8")).toContain("### forge eval: smoke ✅ passed");
  }, 120_000);

  it("refuses to run without a suite, and inputs are data, not shell", async () => {
    expect(action({}).status).toBe(2);
    const r = action({ INPUT_SUITE: "smoke; touch pwned", INPUT_PROVIDER: "echo" });
    expect(r.status).not.toBe(0);
    expect(existsSync(join(ws, "pwned"))).toBe(false);
  }, 60_000);
});
