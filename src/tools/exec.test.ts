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
