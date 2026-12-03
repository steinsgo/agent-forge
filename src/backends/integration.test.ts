import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import type { ForgeEvent } from "../core/events.js";
import { Forge } from "../forge.js";
import { readTrace } from "../tracing/recorder.js";

const FAKE = fileURLToPath(new URL("./__fixtures__/fake-cli.mjs", import.meta.url));
/** Every vendor CLI resolves to the offline stand-in; no real CLI or network is touched. */
const cliEnv = { PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE, FORGE_CODEX_BIN: FAKE, FORGE_GEMINI_BIN: FAKE, OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-ant-test" };

interface Echo {
  args: string[];
  stdin: string;
  env: string[];
  cwd: string;
}

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-xvendor-")));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  const agent = (name: string, front: string, body: string) => writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\n${front}\n---\n${body}\n`);
  await agent("planner", "description: Plans the work", "You plan.");
  await agent("coder", "model: codex:gpt-5.2-codex\naccess: workspace-write\neffort: high\nskills: [commit-message]", "You write code. Use the commit-message skill for commits.");
  await agent("reviewer", "model: gemini\naccess: read-only", "You review changes.");
  await agent("auditor", "model: claude-code:haiku", "You audit.");
  await writeFile(
    join(dir, ".forge", "workflows", "ship.yaml"),
    ["name: ship", "nodes:", "  - id: plan", "    agent: planner", "  - id: code", "    agent: coder", "    deps: [plan]", "    prompt: 'Implement: {{plan}}'", "  - id: review", "    agent: reviewer", "    deps: [code]", "    prompt: 'Review this change'", "  - id: audit", "    agent: auditor", "    deps: [code]", "    prompt: 'Audit this change'", ""].join("\n"),
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function testIo(env: NodeJS.ProcessEnv = cliEnv): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env, color: false, stdout, stderr };
}

describe("cross-vendor dispatch through Forge", () => {
  it("routes an agent to the CLI its model names, with access capped by the user", async () => {
    const events: ForgeEvent[] = [];
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, cliAccess: "workspace-write" });
    forge.bus.on("*", (e) => events.push(e));
    try {
      const r = await forge.run("coder", "Add a health check");
      expect(r.status).toBe("ok");
      expect(r.turns).toBe(1);
      const echo = JSON.parse(r.output) as Echo;
      expect(echo.cwd).toBe(dir);
      expect(echo.args).toContain("exec");
      expect(echo.args[echo.args.indexOf("-s") + 1]).toBe("workspace-write");
      expect(echo.args[echo.args.indexOf("-m") + 1]).toBe("gpt-5.2-codex");
      expect(echo.args).toContain('model_reasoning_effort="high"');
      expect(echo.stdin).toContain("You write code.");
      // forge's skill tools reach the Codex agent through the tool bridge (MCP over HTTP).
      expect(echo.stdin).toMatch(/available as MCP tools from the server named "forge".*: load_skill\(name, reload\?\), read_skill_resource\(name, path\), search_skills\(query, limit\?\)/);
      expect(echo.args.some((a) => /^mcp_servers\.forge\.url="http:\/\/127\.0\.0\.1:\d+\/mcp"$/.test(a))).toBe(true);
      expect(echo.args).toContain('mcp_servers.forge.bearer_token_env_var="FORGE_MCP_BRIDGE_TOKEN"');
      expect(echo.env).toContain("FORGE_MCP_BRIDGE_TOKEN");
      // …so the SKILL.md paths are not listed as well (that made agents load each skill twice).
      expect(echo.stdin).not.toContain("# Skill files");
      expect(echo.stdin.endsWith("Add a health check")).toBe(true);
      // A Codex agent gets OpenAI credentials, never Anthropic's.
      expect(echo.env).toContain("OPENAI_API_KEY");
      expect(echo.env).not.toContain("ANTHROPIC_API_KEY");

      const logs = events.filter((e) => e.type === "log").map((e) => (e.type === "log" ? e.message : ""));
      expect(logs).toContain("coder [codex] command_execution: ls -la");
      // gpt-5.2-codex is priced as gpt-5.2 (longest registered id it contains), so no "$0" notice.
      expect(logs.some((m) => m.includes("no price registered"))).toBe(false);

      // The CLI's tool calls are part of the run's trace.
      const traced = await readTrace(forge.paths, r.traceId);
      expect(traced.some((e) => e.type === "log" && e.message.includes("[codex] command_execution"))).toBe(true);

      // Codex reports no cost: forge prices its tokens (input 200, cached 1000, output 50 at gpt-5.2 list prices).
      const entries = await forge.ledger?.read();
      expect(entries).toHaveLength(1);
      expect(entries?.[0]).toMatchObject({ agent: "coder", model: "codex:gpt-5.2-codex", usage: { inputTokens: 200, cacheReadTokens: 1000, outputTokens: 50 } });
      expect(entries?.[0]?.costUsd).toBeCloseTo((200 * 1.75 + 1000 * 0.175 + 50 * 14) / 1e6, 9);

      // The reviewer asks for less than the ceiling and gets it; unqualified agents stay on the default provider.
      const review = JSON.parse((await forge.run("reviewer", "Check it")).output) as Echo;
      expect(review.args[review.args.indexOf("--approval-mode") + 1]).toBe("default");
      // Gemini CLI has no per-run MCP registration: its prompt still says the tools are unavailable.
      expect(review.stdin).not.toContain("available as MCP tools");
      // The fake Gemini reports "gemini-3-pro", which has no registered price: recorded as $0 with a notice.
      const notices = events.filter((e) => e.type === "log" && e.message.includes("no price registered"));
      expect(notices.map((e) => (e.type === "log" ? e.message : ""))).toEqual([expect.stringContaining('"gemini:gemini-3-pro"')]);
      expect((await forge.run("planner", "Plan it")).output).toBe("echo: Plan it");
    } finally {
      await forge.close();
    }
  });

  it("never lets an agent definition raise access above the default read-only ceiling", async () => {
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, record: false });
    try {
      const echo = JSON.parse((await forge.run("coder", "Edit files")).output) as Echo;
      expect(echo.args[echo.args.indexOf("-s") + 1]).toBe("read-only");
    } finally {
      await forge.close();
    }
  });

  it("uses a CLI as the default provider with its own default model, and records its reported cost", async () => {
    const forge = await Forge.open({ root: dir, provider: "claude-code", userSkills: false, cliEnv });
    try {
      const r = await forge.run("planner", "Plan it");
      const echo = JSON.parse(r.output) as Echo;
      expect(echo.args).not.toContain("--model"); // not forge's API default model
      expect(echo.args).toContain("dontAsk");
      expect(r.totalCostUsd).toBe(0.0123);
      const entries = await forge.ledger?.read();
      expect(entries?.[0]?.model).toBe("claude-code:claude-haiku-5-5");
    } finally {
      await forge.close();
    }
  });

  it("turns a failed CLI run into a failed agent run with the reason", async () => {
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, record: false });
    try {
      const r = await forge.run("reviewer", "FAKE:fail");
      expect(r.status).toBe("error");
      expect(r.error).toMatch(/^Gemini CLI failed: .*fatal: not logged in.* — log in by running `gemini` once/);
    } finally {
      await forge.close();
    }
  });
});

describe("cross-vendor dispatch through the CLI", () => {
  it("runs one workflow across four backends", async () => {
    const io = testIo();
    expect(await main(["workflow", "run", "ship", "add a health check", "--provider", "echo", "--access", "workspace-write", "--json"], io)).toBe(0);
    const out = JSON.parse(io.stdout.join("\n")) as { status: string; nodes: Record<string, { status: string; output: string }>; modelCalls: number };
    expect(out.status).toBe("ok");
    expect(out.modelCalls).toBe(4);
    expect(out.nodes["plan"]?.output).toBe("echo: add a health check");
    const code = JSON.parse(out.nodes["code"]?.output ?? "{}") as Echo;
    expect(code.args).toContain("exec");
    expect(code.stdin).toContain("Implement: echo: add a health check");
    expect((JSON.parse(out.nodes["review"]?.output ?? "{}") as Echo).args).toContain("stream-json");
    expect((JSON.parse(out.nodes["audit"]?.output ?? "{}") as Echo).args).toContain("--no-session-persistence");
  });

  it("init --template cross-vendor gives a workflow that runs across the three CLIs", async () => {
    const fresh = await mkdtemp(join(tmpdir(), "forge-xvendor-tpl-"));
    try {
      const init = testIo();
      expect(await main(["init", "--template", "cross-vendor", "--root", fresh], init)).toBe(0);
      expect(init.stdout.join("\n")).toContain("created .forge/workflows/second-opinion.yaml");
      const run = testIo();
      expect(await main(["workflow", "run", "second-opinion", "rename foo to bar", "--provider", "echo", "--access", "workspace-write", "--json", "--root", fresh], run)).toBe(0);
      const out = JSON.parse(run.stdout.join("\n")) as { status: string; output: string; nodes: Record<string, { status: string; output: string }> };
      expect(out.status).toBe("ok");
      const impl = JSON.parse(out.nodes["implement"]?.output ?? "{}") as Echo;
      expect(impl.args[impl.args.indexOf("-s") + 1]).toBe("workspace-write");
      // Both checkers are read-only whatever the user granted.
      const review = JSON.parse(out.nodes["review"]?.output ?? "{}") as Echo;
      expect(review.args[review.args.indexOf("--approval-mode") + 1]).toBe("default");
      expect((JSON.parse(out.nodes["verify"]?.output ?? "{}") as Echo).args).toContain("dontAsk");
      expect(out.output.startsWith("echo: Request: rename foo to bar")).toBe(true);
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  });

  it("run --provider codex --access … reaches the CLI; bad flag values are rejected", async () => {
    const io = testIo();
    expect(await main(["run", "hello there", "--provider", "codex", "--access", "full", "--json"], io)).toBe(0);
    const result = JSON.parse(io.stdout.join("\n")) as { output: string; costUsd: number };
    const echo = JSON.parse(result.output) as Echo;
    expect(echo.args[echo.args.indexOf("-s") + 1]).toBe("danger-full-access");
    expect(echo.args).not.toContain("-m");
    expect(echo.stdin.endsWith("hello there")).toBe(true);

    const bad = testIo();
    expect(await main(["run", "x", "--provider", "openai"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain("--provider must be one of anthropic, echo, claude-code, codex, gemini");
    const bad2 = testIo();
    expect(await main(["run", "x", "--provider", "echo", "--access", "root"], bad2)).toBe(1);
    expect(bad2.stderr.join("\n")).toContain("--access must be one of read-only, workspace-write, full");
  });

  it("doctor reports agent CLIs and fails when an agent needs a missing one", async () => {
    const ok = testIo();
    await main(["doctor", "--json"], ok);
    const checks = JSON.parse(ok.stdout.join("\n")) as { name: string; status: string; detail: string }[];
    const codex = checks.find((c) => c.name === "codex");
    expect(codex).toMatchObject({ status: "ok" });
    expect(codex?.detail).toContain("fake-cli 1.2.3 (login not checked); used by coder");

    const missing = testIo({ ...cliEnv, FORGE_GEMINI_BIN: join(dir, "nope"), FORGE_CLAUDE_CODE_BIN: join(dir, "nope") });
    await main(["doctor", "--json"], missing);
    const checks2 = JSON.parse(missing.stdout.join("\n")) as { name: string; status: string; detail: string }[];
    expect(checks2.find((c) => c.name === "gemini")).toMatchObject({ status: "fail" });
    expect(checks2.find((c) => c.name === "gemini")?.detail).toContain("used by reviewer");
  });
});

describe("tool bridge (forge tools inside a CLI agent)", () => {
  interface BridgeEcho extends Echo {
    mcp?: { server: string; mode: string; allowed: string; tools: string[]; result: { content: { text: string }[]; isError: boolean } };
  }

  it("serves the agent's forge tools to the CLI over MCP and records the calls in the run", async () => {
    await writeFile(join(dir, ".forge", "agents", "archivist.md"), "---\nname: archivist\nmodel: claude-code\nmemory: true\nskills: true\ntools: [read_file]\n---\nKeep notes.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv });
    try {
      const r = await forge.run("archivist", 'FAKE:mcp-call remember {"text":"Deploys happen on Fridays","kind":"fact"}');
      expect(r.status).toBe("ok");
      const echo = JSON.parse(r.output) as BridgeEcho;
      expect(echo.mcp?.server).toBe("forge");
      expect(echo.mcp?.mode).toBe("600");
      expect(echo.mcp?.allowed).toBe("mcp__forge");
      expect(echo.mcp?.tools).toEqual(expect.arrayContaining(["remember", "recall", "forget", "load_skill", "search_skills"]));
      expect(echo.mcp?.tools).not.toContain("read_file"); // the CLI has its own
      expect(echo.mcp?.result.isError).toBe(false);
      // The per-run config holds the bridge token: it is private while the run lasts and removed after.
      const { existsSync } = await import("node:fs");
      const configFile = echo.args[echo.args.indexOf("--mcp-config") + 1] as string;
      expect(configFile).toMatch(/forge-bridge-.*mcp\.json$/);
      expect(existsSync(configFile)).toBe(false);
      const instructions = echo.args[echo.args.indexOf("--append-system-prompt") + 1] ?? "";
      expect(instructions).toContain('available as MCP tools from the server named "forge"');
      expect(instructions).toContain("NOT available in this session: read_file");

      // The call really ran in forge: memory written, and it is part of the run's trace.
      expect((await forge.memory.list()).map((m) => m.text)).toContain("Deploys happen on Fridays");
      const traced = await readTrace(forge.paths, r.traceId);
      expect(traced.some((e) => e.type === "tool.call" && e.tool === "remember")).toBe(true);
      expect(traced.some((e) => e.type === "tool.result" && e.tool === "remember" && !e.isError)).toBe(true);

      // A second run reads it back through the bridge.
      const again = JSON.parse((await forge.run("archivist", 'FAKE:mcp-call recall {"query":"when are deploys"}')).output) as BridgeEcho;
      expect(again.mcp?.result.content[0]?.text).toContain("Deploys happen on Fridays");
    } finally {
      await forge.close();
    }
  });

  it("lets a CLI agent delegate to another forge agent through the bridge, in the same trace", async () => {
    await writeFile(join(dir, ".forge", "agents", "lead.md"), "---\nname: lead\nmodel: claude-code\ndelegates: [planner]\n---\nYou lead.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv });
    try {
      const r = await forge.run("lead", 'FAKE:mcp-call delegate {"agent":"planner","task":"Plan the release"}');
      const echo = JSON.parse(r.output) as BridgeEcho;
      expect(echo.mcp?.tools).toContain("delegate");
      expect(echo.mcp?.result.isError).toBe(false);
      expect(echo.mcp?.result.content[0]?.text).toContain("echo: Plan the release"); // the planner ran on the default (echo) provider
      const traced = await readTrace(forge.paths, r.traceId);
      expect(traced.some((e) => e.type === "agent.delegate" && e.to === "planner")).toBe(true);
      expect(traced.some((e) => e.type === "run.start" && e.agent === "planner")).toBe(true);
    } finally {
      await forge.close();
    }
  });

  it("can be switched off", async () => {
    await writeFile(join(dir, ".forge", "agents", "archivist.md"), "---\nname: archivist\nmodel: claude-code\nmemory: true\n---\nKeep notes.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, cliToolBridge: false, record: false });
    try {
      const echo = JSON.parse((await forge.run("archivist", "Hello")).output) as BridgeEcho;
      expect(echo.args).not.toContain("--mcp-config");
      expect(echo.args[echo.args.indexOf("--append-system-prompt") + 1]).toContain("NOT available in this session: remember");
    } finally {
      await forge.close();
    }
  });
});

describe("failed CLI runs are booked", () => {
  it("records the usage and cost a failing CLI reported, then fails the run", async () => {
    await writeFile(join(dir, ".forge", "agents", "worker.md"), "---\nname: worker\nmodel: claude-code\n---\nWork.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv });
    try {
      const r = await forge.run("worker", "FAKE:billed-fail");
      expect(r.status).toBe("error");
      expect(r.error).toContain("Reached maximum number of turns (3)");
      expect(r.totalCostUsd).toBe(0.02);
      expect(r.totalUsage).toMatchObject({ inputTokens: 100, outputTokens: 50 });
      const entries = await forge.ledger?.read();
      expect(entries).toHaveLength(1);
      expect(entries?.[0]).toMatchObject({ agent: "worker", model: "claude-code:claude-haiku-5-5", costUsd: 0.02, stopReason: "error" });
      const traced = await readTrace(forge.paths, r.traceId);
      expect(traced.some((e) => e.type === "model.response" && e.stopReason === "error" && e.costUsd === 0.02)).toBe(true);

      // A failure that reports nothing (not logged in) still records nothing.
      const before = (await forge.ledger?.read())?.length;
      expect((await forge.run("worker", "FAKE:fail")).status).toBe("error");
      expect((await forge.ledger?.read())?.length).toBe(before);
    } finally {
      await forge.close();
    }
  });
});

describe("CLI session resume (chat)", () => {
  it("continues the CLI's own session when the history is exactly the conversation it holds", async () => {
    await writeFile(join(dir, ".forge", "agents", "pal.md"), "---\nname: pal\nmodel: claude-code\n---\nYou chat.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, cliResumeSessions: true, record: false });
    try {
      const traceId = "trace_chat1";
      const first = await forge.run("pal", "Remember 42", { traceId });
      const e1 = JSON.parse(first.output) as Echo;
      expect(e1.args).not.toContain("--resume");
      expect(e1.args).not.toContain("--no-session-persistence"); // kept, so it can be resumed

      const second = await forge.run("pal", "Which number?", { traceId, history: first.messages });
      const e2 = JSON.parse(second.output) as Echo;
      expect(e2.args[e2.args.indexOf("--resume") + 1]).toBe("session-fake");
      expect(e2.stdin).toBe("Which number?"); // only the new message, no transcript

      // An edited history (e.g. compaction) is not what the session holds: replay into a new session.
      const edited = [first.messages[0]!, { role: "assistant" as const, content: [{ type: "text" as const, text: "(summary)" }] }];
      const third = JSON.parse((await forge.run("pal", "And now?", { traceId, history: edited })).output) as Echo;
      expect(third.args).not.toContain("--resume");
      expect(third.stdin).toContain("Conversation so far:");
    } finally {
      await forge.close();
    }
  });

  it("does not keep sessions for one-shot runs", async () => {
    await writeFile(join(dir, ".forge", "agents", "pal.md"), "---\nname: pal\nmodel: claude-code\n---\nYou chat.\n");
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, cliEnv, record: false });
    try {
      const first = await forge.run("pal", "Remember 42", { traceId: "trace_once" });
      const again = JSON.parse((await forge.run("pal", "Which number?", { traceId: "trace_once", history: first.messages })).output) as Echo;
      expect(again.args).toContain("--no-session-persistence");
      expect(again.args).not.toContain("--resume");
      expect(again.stdin).toContain("Conversation so far:");
    } finally {
      await forge.close();
    }
  });
});

describe("forge chat with a CLI agent", () => {
  it("resumes the CLI session by default and replays with --replay", async () => {
    const { PassThrough } = await import("node:stream");
    {
      const chat = async (extra: string[]) => {
        const input = new PassThrough();
        input.end("first question\nsecond question\n/exit\n");
        const written: string[] = [];
        const io = { out: (s: string) => written.push(s), err: () => {}, cwd: dir, env: cliEnv, color: false, input, write: (s: string) => written.push(s) } as Io & { input: NodeJS.ReadableStream; write: (s: string) => void };
        expect(await main(["chat", "--provider", "claude-code", ...extra], io)).toBe(0);
        return written.join("");
      };
      const resumed = await chat([]);
      expect(resumed).toContain('"--resume","session-fake"');
      const replayed = await chat(["--replay"]);
      expect(replayed).not.toContain('"--resume"');
      expect(replayed).toContain("Conversation so far:");
    }
  });
});

