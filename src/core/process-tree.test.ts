import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { descendants, signalProcesses, type ProcessRef } from "./process-tree.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Running (a killed, unreaped process is a zombie: gone). */
const alive = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
};

describe("process tree", () => {
  it.skipIf(process.platform !== "linux")("finds descendants from /proc (no ps needed) and never signals a pid that now names another process", async () => {
    const grandchild = "setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, ["-e", `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`], { stdio: "ignore" });
    try {
      let tree: ProcessRef[] = [];
      for (let i = 0; i < 100 && tree.length === 0; i++) {
        await wait(50);
        tree = descendants(child.pid as number);
      }
      expect(tree).toHaveLength(1);
      const [g] = tree as [ProcessRef];
      expect(g.start).toMatch(/^\d+$/);
      // Without ps on the PATH: the same answer.
      const saved = process.env["PATH"];
      process.env["PATH"] = "/nonexistent";
      try {
        expect(descendants(child.pid as number).map((p) => p.pid)).toEqual([g.pid]);
      } finally {
        process.env["PATH"] = saved;
      }
      // A ref whose start time differs is another process that reused the pid: left alone.
      signalProcesses([{ pid: g.pid, start: "1" }], "SIGKILL");
      await wait(100);
      expect(alive(g.pid)).toBe(true);
      signalProcesses(tree, "SIGKILL");
      await wait(100);
      expect(alive(g.pid)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
