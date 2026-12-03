import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import { normalizeToolOutput, type ToolContext } from "../core/tool.js";
import { scrubbedEnv } from "../core/env.js";
import { execTool } from "./exec.js";

let root: string;
const ctx: ToolContext = { traceId: "t", runId: "r", agent: "a", events: new EventBus().withContext({}) };
const node = process.execPath;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "forge-exec-"));
  await mkdir(join(root, "sub"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("run_command", () => {
  it("runs a program and reports exit code and output", async () => {
    const tool = execTool({ root });
    const ok = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "console.log('hello'); console.error('warn')"] }, ctx));
    expect(ok.isError).toBe(false);
    expect(ok.content).toContain("exit code 0");
    expect(ok.content).toContain("hello");
    expect(ok.content).toContain("warn");
    const bad = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "process.exit(3)"] }, ctx));
    expect(bad).toMatchObject({ isError: true });
    expect(bad.content).toContain("exit code 3");
  });

  it("runs in the requested workspace subdirectory and refuses escapes", async () => {
    const tool = execTool({ root });
    const out = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "console.log(process.cwd())"], cwd: "sub" }, ctx));
    expect(out.content).toContain(join("sub"));
    await expect(Promise.resolve().then(() => tool.run({ command: node, cwd: "../.." }, ctx))).rejects.toThrow(/escapes/);
  });

  it("kills commands that exceed the timeout and caps output", async () => {
    const tool = execTool({ root, maxOutputChars: 200 });
    const slow = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "setTimeout(() => {}, 10000)"], timeout_ms: 1000 }, ctx));
    expect(slow.isError).toBe(true);
    expect(slow.content).toContain("killed after");
    const loud = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "console.log('x'.repeat(5000))"] }, ctx));
    expect(loud.content).toContain("chars omitted");
  });

  it("enforces the allowlist and rejects shell syntax", async () => {
    const tool = execTool({ root, allow: ["git"] });
    expect(normalizeToolOutput(await tool.run({ command: node, args: ["-v"] }, ctx))).toMatchObject({ isError: true });
    await expect(Promise.resolve().then(() => tool.run({ command: "ls && rm -rf /" }, ctx))).rejects.toThrow(/no shell syntax/);
  });

  it("keeps credentials out of the child environment", async () => {
    process.env["FORGE_TEST_API_KEY"] = "sk-should-not-leak";
    process.env["FORGE_TEST_PLAIN"] = "visible";
    try {
      const tool = execTool({ root });
      const out = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "console.log(JSON.stringify(process.env))"] }, ctx));
      expect(out.content).not.toContain("sk-should-not-leak");
      expect(out.content).toContain("visible");
      expect(scrubbedEnv({ A_TOKEN: "x", PATH: "/bin", GH_PASSWORD: "y" })).toEqual({ PATH: "/bin" });
    } finally {
      delete process.env["FORGE_TEST_API_KEY"];
      delete process.env["FORGE_TEST_PLAIN"];
    }
  });
});

describe("run_command stops what the command started", () => {
  // A killed process nobody reaps stays a zombie (state Z in /proc on Linux): that counts as gone.
  const alive = (pid: number) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      // No /proc (macOS) or no such process.
    }
    try {
      process.kill(pid, 0);
      return process.platform !== "linux";
    } catch {
      return false;
    }
  };
  // A parent that starts a long-lived child sharing its output (npm test → node → a server) and reports its pid.
  const parentOf = (pidFile: string, parentExits: boolean) =>
    `const c = require('child_process').spawn('sleep', ['30'], { stdio: 'inherit' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${parentExits ? "c.unref();" : "setInterval(() => {}, 1000);"}`;
  const pidIn = async (file: string) => Number((await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8"))).trim());

  it.skipIf(process.platform === "win32")("on timeout, kills the whole tree and returns at the timeout, not when a grandchild ends", async () => {
    const pidFile = join(root, "child.pid");
    const t0 = Date.now();
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", parentOf(pidFile, false)], timeout_ms: 1000 }, ctx));
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/killed after 1\.\ds \(timeout 1000ms\)/);
    const pid = await pidIn(pidFile);
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("on abort, says so and stops the tree", async () => {
    const pidFile = join(root, "child.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", parentOf(pidFile, false)], timeout_ms: 60_000 }, { ...ctx, signal: controller.signal }));
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/stopped after \d+\.\ds \(the run was aborted\)/);
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(await pidIn(pidFile))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("returns soon after the command exits, even if a process it left behind holds its output", async () => {
    const pidFile = join(root, "child.pid");
    const t0 = Date.now();
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", parentOf(pidFile, true)], timeout_ms: 60_000 }, ctx));
    const pid = await pidIn(pidFile);
    try {
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(out.isError).toBe(false);
      expect(out.content).toContain("exit code 0");
      expect(out.content).toContain("a process it started is still running and holds its output: not waited for");
    } finally {
      process.kill(pid, "SIGKILL"); // left running by design (a command may start a server on purpose)
    }
  });
});

describe("run_command, twelfth review", () => {
  const alive = (pid: number) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      // No /proc (macOS) or no such process.
    }
    try {
      process.kill(pid, 0);
      return process.platform !== "linux";
    } catch {
      return false;
    }
  };
  const pidIn = async (file: string) => Number((await import("node:fs/promises").then((fs) => fs.readFile(file, "utf8"))).trim());
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("does not start a command once the run is aborted", async () => {
    const marker = join(root, "ran.txt");
    const controller = new AbortController();
    controller.abort();
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`] }, { ...ctx, signal: controller.signal }));
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/not run: the run was aborted$/);
    await wait(300);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("SIGKILLs a descendant that ignores SIGTERM, even one that holds no output, after the call returned", async () => {
    const pidFile = join(root, "stubborn.pid");
    // The child ignores SIGTERM and writes nowhere (its output is not the command's).
    const childCode = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    const parent = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`;
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", parent], timeout_ms: 1000 }, ctx));
    expect(out.content).toMatch(/killed after 1\.\ds/);
    const pid = await pidIn(pidFile);
    await wait(1800); // past the SIGKILL grace period
    expect(alive(pid)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("does not claim a kill after the command exited, and leaves a background writer running", async () => {
    const pidFile = join(root, "writer.pid");
    // Exits at once; its child keeps writing to the shared output every 200 ms (it would die of SIGPIPE on a closed pipe).
    const writer = "setInterval(() => process.stdout.write('tick\\n'), 200)";
    const parent = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { stdio: 'inherit' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`;
    const t0 = Date.now();
    const out = normalizeToolOutput(await execTool({ root }).run({ command: node, args: ["-e", parent], timeout_ms: 1000 }, ctx));
    const pid = await pidIn(pidFile);
    try {
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(out.isError).toBe(false);
      expect(out.content).toMatch(/exit code 0 in 0\.\ds \(a process it started is still running/);
      await wait(1000); // several writes after the call returned
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  it("keeps the true end of long output and decodes characters cut between reads", async () => {
    const tool = execTool({ root, maxOutputChars: 1000 });
    const long = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "for (let i = 1; i <= 200000; i++) process.stdout.write(i + '\\n')"] }, ctx));
    expect(long.content).toMatch(/chars omitted/);
    expect(long.content.trimEnd().endsWith("199999\n200000")).toBe(true);
    const euros = normalizeToolOutput(await execTool({ root, maxOutputChars: 200_000 }).run({ command: node, args: ["-e", "process.stdout.write('€'.repeat(30000))"] }, ctx));
    expect(euros.content).not.toContain("�");
    const body = euros.content.split("\n").slice(2).join("\n"); // after the command line and the status
    expect((body.match(/€/g) ?? []).length).toBe(30000);
  });

  it("never cuts an emoji in half when clipping, and a cap of 0 keeps nothing", async () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const script = "for (let i = 0; i < 300; i++) process.stdout.write('\u{1F4E6} added package-' + i + '@1.0.0\\n')";
    for (let cap = 41; cap <= 60; cap++) {
      const r = normalizeToolOutput(await execTool({ root, maxOutputChars: cap }).run({ command: node, args: ["-e", script] }, ctx));
      expect(r.content).toMatch(/chars omitted/);
      expect(lone.test(r.content), `cap ${cap}: ${JSON.stringify(r.content)}`).toBe(false);
    }
    const none = normalizeToolOutput(await execTool({ root, maxOutputChars: 0 }).run({ command: node, args: ["-e", "process.stdout.write('x'.repeat(1_000_000))"] }, ctx));
    expect(none.content.length).toBeLessThan(200);
    expect(none.content).toMatch(/1000000 chars omitted/);
  });

  it("a long run of blank lines at the end does not hide the real end of the output", async () => {
    const tool = execTool({ root, maxOutputChars: 1000 });
    const script = "for (let i = 1; i <= 3000; i++) process.stdout.write('test ' + i + '\\n'); process.stdout.write('SUMMARY: 2 failed, 2998 passed'); process.stdout.write('\\n'.repeat(30000))";
    const r = normalizeToolOutput(await tool.run({ command: node, args: ["-e", script] }, ctx));
    expect(r.content.endsWith("SUMMARY: 2 failed, 2998 passed")).toBe(true);
    expect(r.content).toMatch(/test 2999\ntest 3000\nSUMMARY/);
    // Whitespace in the middle is kept in order (and counted when omitted).
    const mid = normalizeToolOutput(await tool.run({ command: node, args: ["-e", "process.stdout.write('a' + ' '.repeat(50000) + 'b\\n' + ' '.repeat(10) + 'c')"] }, ctx));
    const body = mid.content.split("\n").slice(2).join("\n");
    expect(body.startsWith("a     ")).toBe(true);
    expect(body.endsWith("b\n          c")).toBe(true);
    const omitted = Number(/…\[(\d+) chars omitted\]…/.exec(body)?.[1]);
    const kept = body.length - `\n…[${omitted} chars omitted]…\n`.length;
    expect(kept + omitted).toBe(1 + 50000 + 2 + 10 + 1);
  });

  it.skipIf(process.platform !== "linux")("a command that exits by itself while forge is busy at the deadline is not reported as killed", async () => {
    const tool = execTool({ root, timeoutMs: 1000 });
    const pending = tool.run({ command: node, args: ["-e", "setTimeout(() => { console.log('all tests passed'); process.exit(0) }, 100)"] }, ctx);
    // Block forge's event loop across the deadline: the command exits meanwhile, the timer runs first.
    await wait(100);
    await new Promise((r) => setImmediate(r)); // busy in the check phase: the next timers phase comes before the exit is seen
    const until = Date.now() + 1400;
    while (Date.now() < until) {
      // busy
    }
    const r = normalizeToolOutput(await pending);
    expect(r.content).toMatch(/exit code 0/);
    expect(r.content).toMatch(/all tests passed/);
    expect(r.isError).toBeFalsy();
  });
});
