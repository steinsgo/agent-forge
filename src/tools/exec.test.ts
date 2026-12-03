import { readFileSync } from "node:fs";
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
