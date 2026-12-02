import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import { defineAgent, AgentRuntime } from "../agents/index.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { workspacePaths } from "../storage/workspace.js";
import { TraceRecorder } from "../tracing/recorder.js";
import { formatDuration, formatTokens, table, truncate, type Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("format", () => {
  it("formats numbers and tables", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(1_234)).toBe("1.2k");
    expect(formatTokens(2_500_000)).toBe("2.5M");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(truncate("a  b\nc", 10)).toBe("a b c");
    expect(truncate("abcdefghijk", 5)).toBe("abcd…");
    const t = table(["name", "cost"], [["a", "$1.00"], ["long-name", "$12.00"]]);
    expect(t.split("\n")[2]).toBe("a           $1.00");
  });
});

describe("cli", () => {
  it("prints help and rejects unknown commands", async () => {
    const io = testIo(dir);
    expect(await main([], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("Usage: forge <command>");
    expect(await main(["nope"], io)).toBe(2);
    expect(await main(["runs", "--bogus"], io)).toBe(2);
  });

  it("init creates the workspace and agents lists the default agent", async () => {
    const io = testIo(dir);
    expect(await main(["init"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("created .forge/agents/assistant.md");
    const io2 = testIo(dir);
    expect(await main(["agents"], io2)).toBe(0);
    expect(io2.stdout.join("\n")).toContain("assistant");
    const io3 = testIo(dir);
    expect(await main(["agents", "--json"], io3)).toBe(0);
    expect(JSON.parse(io3.stdout.join("\n")).agents[0].name).toBe("assistant");
  });

  it("lists runs and shows traces recorded by the runtime", async () => {
    await main(["init"], testIo(dir));
    const bus = new EventBus();
    new TraceRecorder(workspacePaths(dir)).attach(bus);
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["All good."]), bus });
    const r = await runtime.run(defineAgent({ name: "assistant", instructions: "i" }), "check status");

    const io = testIo(dir);
    expect(await main(["runs"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("check status");
    const io2 = testIo(dir);
    expect(await main(["trace", "latest"], io2)).toBe(0);
    const out = io2.stdout.join("\n");
    expect(out).toContain(`trace ${r.traceId}`);
    expect(out).toContain("run.end     assistant ok");
    const io3 = testIo(dir);
    expect(await main(["models", "--json"], io3)).toBe(0);
    expect(JSON.parse(io3.stdout.join("\n")).some((m: { id: string }) => m.id === "claude-opus-5-5")).toBe(true);
  });
});

describe("cost commands", () => {
  it("summarizes the ledger and manages budgets", async () => {
    const { CostLedger } = await import("../budget/index.js");
    await main(["init"], testIo(dir));
    const bus = new EventBus();
    const paths = workspacePaths(dir);
    new CostLedger(paths.ledgerFile).attach(bus);
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["one", "two"]), bus });
    await runtime.run(defineAgent({ name: "alpha", instructions: "i" }), "a");
    await runtime.run(defineAgent({ name: "beta", instructions: "i" }), "b");

    const io = testIo(dir);
    expect(await main(["ledger", "--by", "agent"], io)).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
    expect(out).toContain("TOTAL");
    const ioJson = testIo(dir);
    await main(["ledger", "--by", "model", "--json"], ioJson);
    expect(JSON.parse(ioJson.stdout.join("\n")).totals.calls).toBe(2);
    expect(await main(["ledger", "--by", "nope"], testIo(dir))).toBe(1);

    const io2 = testIo(dir);
    expect(await main(["budget", "set", "--scope", "agent", "--agent", "alpha", "--window", "day", "--max-usd", "0.5"], io2)).toBe(0);
    const io3 = testIo(dir);
    expect(await main(["budget"], io3)).toBe(0);
    expect(io3.stdout.join("\n")).toContain("agent-alpha-day");
    expect(io3.stdout.join("\n")).toMatch(/agent:alpha:\d{4}-\d{2}-\d{2}/);
    expect(await main(["budget", "rm", "agent-alpha-day"], testIo(dir))).toBe(0);
    expect(await main(["budget", "rm", "agent-alpha-day"], testIo(dir))).toBe(1);
  });
});
