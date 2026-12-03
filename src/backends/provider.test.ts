import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliAgentEnv } from "../core/env.js";
import { ForgeError } from "../core/errors.js";
import { text, textOf, type ModelRequest } from "../core/types.js";
import { EchoProvider } from "../providers/scripted.js";
import { detectBackends } from "./detect.js";
import { runProcess } from "./process.js";
import { renderCliPrompt, renderMessages } from "./prompt.js";
import { BACKENDS, CliAgentProvider, isBackendId, parseBackendModel, RouterProvider, type CliAgentActivity } from "./provider.js";
import type { BackendId } from "./types.js";

const FAKE = fileURLToPath(new URL("./__fixtures__/fake-cli.mjs", import.meta.url));

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-cli-agent-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "codex",
  system: [{ text: "You review code." }],
  messages: [{ role: "user", content: [text("List the files")] }],
  maxTokens: 1000,
  ...over,
});

interface Echo {
  args: string[];
  stdin: string;
  env: string[];
  cwd: string;
}

function provider(id: BackendId, over: Partial<ConstructorParameters<typeof CliAgentProvider>[0]> = {}): CliAgentProvider {
  return new CliAgentProvider({ backend: BACKENDS[id], cwd: dir, command: FAKE, env: { PATH: process.env["PATH"] }, ...over });
}

describe("parseBackendModel", () => {
  it("recognises backend-qualified model ids", () => {
    expect(parseBackendModel("codex")).toEqual({ backend: "codex" });
    expect(parseBackendModel("codex:gpt-5.2-codex")).toEqual({ backend: "codex", model: "gpt-5.2-codex" });
    expect(parseBackendModel("claude-code:sonnet")).toEqual({ backend: "claude-code", model: "sonnet" });
    expect(parseBackendModel("gemini: ")).toEqual({ backend: "gemini" });
    expect(parseBackendModel("claude-opus-5-5")).toBeUndefined();
    expect(parseBackendModel("gemini-3-pro")).toBeUndefined();
    expect(isBackendId("codex")).toBe(true);
    expect(isBackendId("anthropic")).toBe(false);
  });
});

describe("renderCliPrompt", () => {
  it("adds a runtime note naming the orchestrator tools the CLI cannot call", () => {
    const p = renderCliPrompt(
      { system: [{ text: "You are a researcher." }, { text: "  " }], messages: [{ role: "user", content: [text("Do it")] }], tools: [{ name: "load_skill", description: "", inputSchema: { type: "object" } }, { name: "read_file", description: "", inputSchema: { type: "object" } }] },
      { label: "Codex CLI" },
    );
    expect(p.prompt).toBe("Do it");
    expect(p.system.startsWith("You are a researcher.\n\n# Runtime")).toBe(true);
    expect(p.system).toContain("inside Codex CLI");
    expect(p.system).toContain("NOT available in this session: load_skill, read_file");
  });

  it("without native tools the note says so, and never points at built-in tools or SKILL.md files", () => {
    const tools = [{ name: "read_file", description: "", inputSchema: { type: "object" as const, properties: { path: {} }, required: ["path"] } }];
    const judge = renderCliPrompt({ system: [{ text: "Grade it. commit-message" }], messages: [] }, { label: "Claude Code", nativeTools: false, skills: [{ name: "commit-message", file: "/s/SKILL.md" }] });
    expect(judge.system).toContain("inside Claude Code without any tools: answer from what you are given.");
    expect(judge.system).not.toContain("# Skill files");
    const confined = renderCliPrompt({ system: [{ text: "Read." }], messages: [], tools: [...tools, { name: "write_file", description: "", inputSchema: { type: "object" } }] }, { label: "Claude Code", nativeTools: false, bridged: { server: "forge", tools: ["read_file"] } });
    expect(confined.system).toContain("without its built-in tools: act only through the orchestrator tools listed here.");
    expect(confined.system).toContain("read_file(path)");
    expect(confined.system).toContain("NOT available in this session: write_file.");
    expect(confined.system).not.toContain("built-in tools for reading");
  });

  it("lists SKILL.md paths only for skills the instructions mention", () => {
    const p = renderCliPrompt(
      { system: [{ text: "Skills: commit-message — write commits" }], messages: [] },
      { label: "Gemini CLI", skills: [{ name: "commit-message", file: "/s/commit-message/SKILL.md" }, { name: "pdf-forms", file: "/s/pdf-forms/SKILL.md" }] },
    );
    expect(p.system).toContain("# Skill files");
    expect(p.system).toContain("- commit-message: /s/commit-message/SKILL.md");
    expect(p.system).not.toContain("pdf-forms");
    expect(p.system).not.toContain("NOT available");
  });

  it("points at the bridged load_skill tool instead of the files when the bridge serves it", () => {
    const p = renderCliPrompt(
      { system: [{ text: "Skills: commit-message — write commits" }], messages: [], tools: [{ name: "load_skill", description: "", inputSchema: { type: "object" } }] },
      { label: "Claude Code", skills: [{ name: "commit-message", file: "/s/commit-message/SKILL.md" }], bridged: { server: "forge", tools: ["load_skill"] } },
    );
    expect(p.system).toContain('available as MCP tools from the server named "forge"');
    expect(p.system).not.toContain("# Skill files");
  });

  it("flattens multi-turn history into a labelled transcript without thinking blocks", () => {
    const out = renderMessages([
      { role: "user", content: [text("What is in README?")] },
      { role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "s" }, text("Let me look."), { type: "tool_use", id: "t1", name: "read_file", input: { path: "README.md" } }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "x".repeat(3000) }] },
      { role: "assistant", content: [text("It describes the project.")] },
      { role: "user", content: [text("Shorter please")] },
    ]);
    expect(out.startsWith("Conversation so far:\n\nUser: What is in README?")).toBe(true);
    expect(out).toContain("Assistant: Let me look.\n[called tool read_file]");
    expect(out).toContain("… [truncated]");
    expect(out).not.toContain("private");
    expect(out.endsWith("Current request:\n\nShorter please")).toBe(true);
    expect(renderMessages([])).toBe("");
  });
});

describe("cliAgentEnv", () => {
  it("passes the base allowlist plus one vendor's variables, and nothing else", () => {
    const env = { PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "sk-o", CODEX_HOME: "/c", ANTHROPIC_API_KEY: "sk-a", GITHUB_TOKEN: "ghp", DATABASE_URL: "postgres://u:p@h/db", MY_FLAG: "1", EXTRA: "x" };
    const codex = cliAgentEnv(env, BACKENDS.codex.envPrefixes, ["EXTRA"]);
    expect(Object.keys(codex).sort()).toEqual(["CODEX_HOME", "EXTRA", "HOME", "OPENAI_API_KEY", "PATH"]);
    const claude = cliAgentEnv(env, BACKENDS["claude-code"].envPrefixes);
    expect(claude["ANTHROPIC_API_KEY"]).toBe("sk-a");
    expect(claude["OPENAI_API_KEY"]).toBeUndefined();
    expect(claude["GITHUB_TOKEN"]).toBeUndefined();
  });
});

describe("runProcess", () => {
  const base = { cwd: process.cwd(), env: { PATH: process.env["PATH"] } };

  it("streams stdout lines and keeps the end of stderr", async () => {
    const lines: string[] = [];
    const r = await runProcess({ ...base, command: process.execPath, args: ["-e", "process.stdin.on('data',d=>{console.log('got '+d);console.log('two');console.error('oops');process.exit(4)})"], stdin: "in", onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["got in", "two"]);
    expect(r).toMatchObject({ code: 4, timedOut: false, aborted: false });
    expect(r.stderrTail).toContain("oops");
  });

  it("reports a missing executable without throwing", async () => {
    const r = await runProcess({ ...base, command: join(dir, "no-such-binary"), args: [] });
    expect(r.spawnError?.code).toBe("ENOENT");
  });

  it("stops the child on timeout and on abort", async () => {
    const hang = ["-e", "setInterval(()=>{},1000)"];
    const t = await runProcess({ ...base, command: process.execPath, args: hang, timeoutMs: 150 });
    expect(t.timedOut).toBe(true);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const a = await runProcess({ ...base, command: process.execPath, args: hang, signal: ac.signal });
    expect(a.aborted).toBe(true);
    const already = new AbortController();
    already.abort();
    expect((await runProcess({ ...base, command: process.execPath, args: hang, signal: already.signal })).aborted).toBe(true);
  });
});

describe("CliAgentProvider", () => {
  it("runs Codex as one model call: answer, usage, activity, filtered env, workspace cwd", async () => {
    const activity: CliAgentActivity[] = [];
    const notices: string[] = [];
    const deltas: string[] = [];
    const p = provider("codex", {
      env: { PATH: process.env["PATH"], OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-ant", GITHUB_TOKEN: "ghp_x" },
      onActivity: (a) => activity.push(a),
      onNotice: (m) => notices.push(m),
    });
    const res = await p.complete(req({ model: "codex:gpt-9-preview", effort: "medium", metadata: { runId: "r1", agent: "reviewer" } }), { onText: (d) => deltas.push(d) });
    const echo = JSON.parse(textOf(res.content)) as Echo;

    expect(res.stopReason).toBe("end_turn");
    expect(res.model).toBe("codex:gpt-9-preview");
    expect(res.id).toBe("thread-fake");
    expect(res.usage).toMatchObject({ inputTokens: 200, cacheReadTokens: 1000, outputTokens: 50 });
    expect(res.costUsd).toBeUndefined();
    expect(deltas.join("")).toBe(textOf(res.content));

    expect(echo.cwd).toBe(dir);
    expect(echo.args).toEqual(["-a", "never", "exec", "--json", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", dir, "-m", "gpt-9-preview", "-c", 'model_reasoning_effort="medium"', "-"]);
    expect(echo.stdin).toContain("<instructions>\nYou review code.");
    expect(echo.stdin.endsWith("List the files")).toBe(true);
    expect(echo.env).toContain("OPENAI_API_KEY");
    expect(echo.env).not.toContain("ANTHROPIC_API_KEY");
    expect(echo.env).not.toContain("GITHUB_TOKEN");

    expect(activity).toEqual([{ tool: "command_execution", detail: "ls -la", backend: "codex", agent: "reviewer", runId: "r1" }]);
    // No cost reported and no price: the runtime flags the call and warns (once per model), not the provider.
    expect(notices).toEqual([]);
  });

  it("runs Claude Code and keeps the cost it reports", async () => {
    const notices: string[] = [];
    const res = await provider("claude-code", { onNotice: (m) => notices.push(m) }).complete(req({ model: "claude-code:haiku" }));
    const echo = JSON.parse(textOf(res.content)) as Echo;
    expect(res.model).toBe("claude-code:claude-haiku-5-5");
    expect(res.costUsd).toBe(0.0123);
    expect(res.usage).toMatchObject({ inputTokens: 10, outputTokens: 20, cacheWriteTokens: 30, cacheReadTokens: 40 });
    expect(echo.args).toContain("--model");
    expect(echo.args[echo.args.indexOf("--model") + 1]).toBe("haiku");
    expect(echo.args[echo.args.indexOf("--append-system-prompt") + 1]).toContain("You review code.");
    expect(echo.stdin).toBe("List the files");
    expect(notices).toEqual([]);
  });

  it("runs Gemini CLI", async () => {
    const res = await provider("gemini").complete(req({ model: "gemini" }));
    const echo = JSON.parse(textOf(res.content)) as Echo;
    expect(res.model).toBe("gemini:gemini-3-pro");
    expect(res.usage).toMatchObject({ inputTokens: 200, cacheReadTokens: 100, outputTokens: 50 });
    expect(echo.args).not.toContain("-m");
    expect(echo.args).toContain("default");
  });

  it("treats the granted access as a ceiling a request can only lower", async () => {
    const sandbox = async (ceiling: "read-only" | "workspace-write" | "full" | undefined, asked?: string): Promise<string> => {
      const p = provider("codex", ceiling ? { access: ceiling } : {});
      const res = await p.complete(req({ metadata: { agent: "coder", ...(asked ? { access: asked } : {}) } }));
      const { args } = JSON.parse(textOf(res.content)) as Echo;
      return args[args.indexOf("-s") + 1] as string;
    };
    expect(await sandbox(undefined)).toBe("read-only");
    expect(await sandbox(undefined, "full")).toBe("read-only");
    expect(await sandbox("workspace-write", "full")).toBe("workspace-write");
    expect(await sandbox("workspace-write", "read-only")).toBe("read-only");
    expect(await sandbox("full")).toBe("danger-full-access");
    expect(await sandbox("full", "nonsense")).toBe("danger-full-access");
  });

  it("only forwards model ids the CLI can serve", () => {
    const codex = provider("codex");
    expect(codex.resolveModel("codex")).toBeUndefined();
    expect(codex.resolveModel("codex:gpt-5.2-codex")).toBe("gpt-5.2-codex");
    expect(codex.resolveModel("gpt-5.2-codex")).toBe("gpt-5.2-codex");
    expect(codex.resolveModel("claude-opus-5-5")).toBeUndefined();
    expect(codex.resolveModel("gemini:gemini-3-pro")).toBeUndefined();
    expect(provider("claude-code").resolveModel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(provider("claude-code").resolveModel("claude-code:claude-opus-5-5[1m]")).toBe("claude-opus-5-5[1m]");
  });

  it("refuses model ids shaped like command-line flags", async () => {
    // From an agent definition, `gemini:--yolo` would otherwise lift the access the user granted.
    expect(() => provider("gemini").resolveModel("gemini:--yolo")).toThrow(/invalid model id "--yolo"/);
    expect(() => provider("codex").resolveModel("codex:-s danger-full-access")).toThrow(/invalid model id/);
    expect(() => provider("codex").resolveModel("gpt-5 --dangerously-bypass")).toThrow(/invalid model id/);
    await expect(provider("gemini").complete(req({ model: "gemini:--yolo" }))).rejects.toThrow(/invalid model id/);
  });

  it("honours the command, extra-args and passthrough environment overrides", async () => {
    const p = new CliAgentProvider({
      backend: BACKENDS.codex,
      cwd: dir,
      env: { PATH: process.env["PATH"], FORGE_CODEX_BIN: FAKE, FORGE_CODEX_ARGS: "--oss  --profile=ci", FORGE_CLI_ENV_PASSTHROUGH: "MY_PROXY_CONF, OTHER", MY_PROXY_CONF: "1", UNLISTED: "1" },
    });
    const echo = JSON.parse(textOf((await p.complete(req())).content)) as Echo;
    expect(echo.args.slice(-2)).toEqual(["--oss", "--profile=ci"]);
    expect(echo.env).toContain("MY_PROXY_CONF");
    expect(echo.env).not.toContain("UNLISTED");
  });

  it("explains a missing CLI, a failed run, a timeout and an abort", async () => {
    await expect(provider("gemini", { command: join(dir, "nope") }).complete(req({ model: "gemini" }))).rejects.toMatchObject({
      code: "backend_missing",
      message: expect.stringContaining("npm i -g @google/gemini-cli"),
    });
    const failed = provider("codex").complete(req({ messages: [{ role: "user", content: [text("FAKE:fail")] }] }));
    await expect(failed).rejects.toBeInstanceOf(ForgeError);
    await expect(failed).rejects.toMatchObject({ code: "backend_failed", message: expect.stringMatching(/not logged in.* — run `codex login`/s) });

    const hang = req({ messages: [{ role: "user", content: [text("FAKE:hang")] }] });
    await expect(provider("codex", { timeoutMs: 300 }).complete(hang)).rejects.toMatchObject({ code: "backend_timeout" });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    await expect(provider("codex").complete({ ...hang, signal: ac.signal })).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("RouterProvider", () => {
  it("routes backend-qualified models to CLIs and everything else to the default provider", async () => {
    const made: BackendId[] = [];
    const router = new RouterProvider(new EchoProvider(), (id) => {
      made.push(id);
      return provider(id);
    });
    expect(router.name).toBe("echo");
    const plain = await router.complete(req({ model: "claude-opus-5-5" }));
    expect(textOf(plain.content)).toContain("List the files");
    expect(made).toEqual([]);

    const viaCodex = await router.complete(req({ model: "codex" }));
    expect(viaCodex.model).toBe("codex:default");
    await router.complete(req({ model: "codex:gpt-5.2-codex" }));
    const viaGemini = await router.complete(req({ model: "gemini" }));
    expect(viaGemini.model).toBe("gemini:gemini-3-pro");
    expect(made).toEqual(["codex", "gemini"]); // one provider per backend, reused
  });

  it("reuses a CLI default provider for its own prefix", () => {
    const codex = provider("codex");
    const router = new RouterProvider(codex, (id) => provider(id));
    expect(router.route("codex:gpt-5.2-codex")).toBe(codex);
    expect(router.route("anything-else")).toBe(codex);
    expect(router.route("gemini")).not.toBe(codex);
  });
});

describe("detectBackends", () => {
  it("reports installed and missing CLIs", async () => {
    const status = await detectBackends({ PATH: process.env["PATH"], FORGE_CODEX_BIN: FAKE, FORGE_CLAUDE_CODE_BIN: join(dir, "nope"), FORGE_GEMINI_BIN: join(dir, "nope") }, dir);
    expect(status.map((s) => [s.id, s.installed])).toEqual([["claude-code", false], ["codex", true], ["gemini", false]]);
    expect(status[1]?.version).toBe("fake-cli 1.2.3");
    expect(status[0]?.detail).toContain("not found");
  });

  it("asks Claude Code whether it is logged in (offline); forge doctor shows only that and the method", async () => {
    const env = (loggedIn: boolean) => ({ PATH: process.env["PATH"], FORGE_CLAUDE_CODE_BIN: FAKE, FORGE_CODEX_BIN: FAKE, FORGE_GEMINI_BIN: join(dir, "nope"), ...(loggedIn ? {} : { CLAUDE_FAKE_LOGGED_IN: "0" }) });
    const [claude, codex] = await detectBackends(env(true), dir);
    expect(claude?.login).toEqual({ loggedIn: true, method: "oauth_token" });
    expect(codex?.login).toBeUndefined(); // Codex cannot tell without a model call
    expect((await detectBackends(env(false), dir))[0]?.login).toEqual({ loggedIn: false, method: "oauth_token" });
    const { main } = await import("../cli/main.js");
    const doctor = async (loggedIn: boolean) => {
      const lines: string[] = [];
      await main(["doctor", "--root", dir], { out: (s) => lines.push(s), err: (s) => lines.push(s), cwd: dir, env: env(loggedIn), color: false });
      return lines.join("\n");
    };
    const yes = await doctor(true);
    expect(yes).toMatch(/✓ claude-code\s+fake-cli 1\.2\.3, logged in \(oauth_token\)/);
    expect(yes).toMatch(/✓ codex\s+fake-cli 1\.2\.3 \(login not checked\)/);
    const no = await doctor(false);
    expect(no).toMatch(/! claude-code\s+fake-cli 1\.2\.3, not logged in — log in by running `claude` once, or set ANTHROPIC_API_KEY/);
    expect(yes + no).not.toContain("someone@example.com");
  });
});

describe("access of calls without an agent", () => {
  it("caps internal calls (memory extraction, summaries) at read-only, whatever the ceiling", async () => {
    const p = provider("claude-code", { access: "full" });
    const asAgent = JSON.parse(textOf((await p.complete(req({ model: "claude-code", metadata: { agent: "keeper", runId: "r" } }))).content)) as Echo;
    expect(asAgent.args).toContain("--dangerously-skip-permissions");
    const internal = JSON.parse(textOf((await p.complete(req({ model: "claude-code", metadata: { purpose: "memory-extraction" } }))).content)) as Echo;
    expect(internal.args).not.toContain("--dangerously-skip-permissions");
    expect(internal.args).toContain("dontAsk");
    const bare = JSON.parse(textOf((await p.complete(req({ model: "claude-code" }))).content)) as Echo;
    expect(bare.args).toContain("dontAsk");
  });
});

describe("tool bridge calls in flight when the CLI exits", () => {
  it("are aborted and awaited before the run ends", async () => {
    const { AgentRuntime, defineAgent } = await import("../agents/index.js");
    const { defineTool } = await import("../core/tool.js");
    const { EventBus } = await import("../core/events.js");
    const seen: string[] = [];
    const slow = defineTool({ name: "slow", description: "Takes a while", inputSchema: { type: "object" } }, async (_input, ctx) => {
      seen.push("started");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 4_000);
        ctx.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          seen.push("aborted");
          resolve();
        });
      });
      return "done";
    });
    const bus = new EventBus();
    const order: string[] = [];
    bus.on("*", (e) => {
      if (e.type === "tool.result" || e.type === "run.end") order.push(e.type);
    });
    const runtime = new AgentRuntime({ provider: provider("claude-code"), bus });
    const r = await runtime.run(defineAgent({ name: "a", instructions: "x", model: "claude-code", tools: [slow] }), "FAKE:mcp-fire slow");
    expect(r.status).toBe("ok");
    expect(seen).toEqual(["started", "aborted"]);
    expect(order).toEqual(["tool.result", "run.end"]); // nothing of this run happens after it ended
  });
});

describe("session resume and concurrent turns", () => {
  it("resumes a session in one turn at a time; a concurrent fork replays", async () => {
    const p = provider("claude-code", { resumeSessions: true });
    const meta = { traceId: "t1", agent: "pal" };
    const first = await p.complete(req({ model: "claude-code", metadata: meta }));
    const history = [...req().messages, { role: "assistant" as const, content: first.content }];
    const next = (q: string) => req({ model: "claude-code", metadata: meta, messages: [...history, { role: "user", content: [text(q)] }] });
    const [a, b] = await Promise.all([p.complete(next("branch A")), p.complete(next("branch B"))]);
    const resumed = [a, b].map((r) => (JSON.parse(textOf(r.content)) as Echo).args.includes("--resume"));
    expect(resumed.filter(Boolean)).toHaveLength(1);
  });
});
