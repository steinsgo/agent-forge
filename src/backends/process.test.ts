import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runProcess } from "./process.js";

let dir: string;
const leftovers: number[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-proc-"));
});
afterEach(async () => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  await rm(dir, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A stand-in CLI that starts a long-lived child sharing its stdio (like an MCP server), then hangs or exits. */
function cliWithChild(pidFile: string, then: "hang" | "exit"): string {
  return [
    'const { spawn } = require("node:child_process");',
    'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });',
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
    'console.log("started");',
    then === "hang" ? "setInterval(() => {}, 1000);" : "process.exit(0);",
  ].join("\n");
}

describe.skipIf(process.platform === "win32")("runProcess and processes the CLI starts", () => {
  it("on timeout, kills the CLI and what it started, and settles promptly", async () => {
    const pidFile = join(dir, "child.pid");
    const started = Date.now();
    const r = await runProcess({ command: process.execPath, args: ["-e", cliWithChild(pidFile, "hang")], cwd: dir, env: { PATH: process.env["PATH"] }, timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(6_000);
    const grandchild = Number(await readFile(pidFile, "utf8"));
    leftovers.push(grandchild);
    for (let i = 0; i < 50 && alive(grandchild); i++) await new Promise((res) => setTimeout(res, 100));
    expect(alive(grandchild)).toBe(false);
  });

  it("settles soon after the CLI exits even if something it started still holds its output", async () => {
    const pidFile = join(dir, "child.pid");
    const lines: string[] = [];
    const started = Date.now();
    const r = await runProcess({ command: process.execPath, args: ["-e", cliWithChild(pidFile, "exit")], cwd: dir, env: { PATH: process.env["PATH"] }, onLine: (l) => lines.push(l) });
    leftovers.push(Number(await readFile(pidFile, "utf8")));
    expect(r.code).toBe(0);
    expect(lines).toEqual(["started"]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("an abort after the CLI exited (its output still held open) is not reported as aborted", async () => {
    const pidFile = join(dir, "child.pid");
    const ctl = new AbortController();
    const r = await runProcess({
      command: process.execPath,
      args: ["-e", cliWithChild(pidFile, "exit")],
      cwd: dir,
      env: { PATH: process.env["PATH"] },
      signal: ctl.signal,
      // The CLI exits right after this line; the abort comes while its output is still draining.
      onLine: () => setTimeout(() => ctl.abort(), 500),
    });
    leftovers.push(Number(await readFile(pidFile, "utf8")));
    expect(r.code).toBe(0);
    expect(r.aborted).toBe(false);
    expect(r.timedOut).toBe(false);
  });
});
