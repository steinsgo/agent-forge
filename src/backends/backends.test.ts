import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { claudeCodeBackend } from "./claude-code.js";
import { codexBackend } from "./codex.js";
import { geminiBackend } from "./gemini.js";
import { isBridgedActivity } from "./provider.js";
import { ACCESS_MODES, isAccessMode, minAccess, type CliActivity, type CliBackend, type CliRunInput, type CliRunOutput } from "./types.js";

const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)), "utf8");

function replay(backend: CliBackend, stream: string, exit: { code: number | null; stderrTail?: string } = { code: 0 }): { out: CliRunOutput; text: string; activity: CliActivity[] } {
  const parser = backend.createParser();
  let text = "";
  const activity: CliActivity[] = [];
  const sink = { text: (d: string) => void (text += d), activity: (a: CliActivity) => void activity.push(a) };
  for (const line of stream.split("\n")) parser.line(line, sink);
  return { out: parser.finish({ code: exit.code, stderrTail: exit.stderrTail ?? "" }), text, activity };
}

const input = (over: Partial<CliRunInput> = {}): CliRunInput => ({ system: "Be brief.", prompt: "Say hi", access: "read-only", cwd: "/work", ...over });

describe("access modes", () => {
  it("orders modes and picks the more restrictive one", () => {
    expect(ACCESS_MODES).toEqual(["read-only", "workspace-write", "full"]);
    expect(minAccess("full", "read-only")).toBe("read-only");
    expect(minAccess("workspace-write", "full")).toBe("workspace-write");
    expect(minAccess("full", "full")).toBe("full");
    expect(isAccessMode("workspace-write")).toBe(true);
    expect(isAccessMode("root")).toBe(false);
    expect(isAccessMode(undefined)).toBe(false);
  });
});

describe("claude-code stream shapes", () => {
  const line = (o: unknown) => JSON.stringify(o);
  const delta = (t: string, parent: string | null = null) => line({ type: "stream_event", parent_tool_use_id: parent, event: { type: "content_block_delta", delta: { type: "text_delta", text: t } } });
  const start = (id: string, parent: string | null = null) => line({ type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { id } } });
  const assistant = (id: string, content: unknown[], parent: string | null = null) => line({ type: "assistant", parent_tool_use_id: parent, message: { id, content, usage: { input_tokens: 10, output_tokens: 5 } } });

  it("streams several messages as one answer: separated, never repeated, sub-agent text kept out", () => {
    const stream = [
      line({ type: "system", subtype: "init", model: "claude-haiku-5-5" }),
      start("m1"),
      delta("Let me check."),
      assistant("m1", [{ type: "text", text: "Let me check." }, { type: "tool_use", name: "Read", input: { file_path: "/work/src/a.ts" } }]),
      // A sub-agent (Task tool) talks on the side: activity, not answer.
      start("s1", "toolu_1"),
      delta("sub-agent musing", "toolu_1"),
      assistant("s1", [{ type: "text", text: "sub-agent musing" }, { type: "tool_use", name: "Grep", input: { pattern: "x" } }], "toolu_1"),
      start("m2"),
      delta("Done: "),
      delta("a.ts exports add()."),
      assistant("m2", [{ type: "text", text: "Done: a.ts exports add()." }]),
      // Without partial messages the text arrives only with the message.
      assistant("m3", [{ type: "text", text: "Also: no tests." }]),
      line({ type: "result", subtype: "success", is_error: false, result: "Done: a.ts exports add().\n\nAlso: no tests.", session_id: "sess-from-result", num_turns: 3, total_cost_usd: 0.002, usage: { input_tokens: 30, output_tokens: 15 } }),
      "not json at all",
    ].join("\n");
    const { out, text, activity } = replay(claudeCodeBackend, stream);
    expect(text).toBe("Let me check.\n\nDone: a.ts exports add().\n\nAlso: no tests.");
    expect(text).not.toContain("sub-agent");
    expect(activity.map((a) => a.tool)).toEqual(["Read", "Grep"]);
    expect(out).toMatchObject({ ok: true, toolCalls: 2, sessionId: "sess-from-result", turns: 3, costUsd: 0.002 });
  });

  it("names why a run failed: the CLI's errors, its result text, or the subtype", () => {
    const fail = (r: Record<string, unknown>) => replay(claudeCodeBackend, line({ type: "result", ...r })).out;
    expect(fail({ subtype: "error_during_execution", is_error: true, errors: ["API Error: 529 overloaded", 7] })).toMatchObject({ ok: false, error: "API Error: 529 overloaded" });
    expect(fail({ subtype: "success", is_error: true, result: "You've hit your 5-hour limit" })).toMatchObject({ ok: false, error: "You've hit your 5-hour limit" });
    expect(fail({ subtype: "error_max_turns" })).toMatchObject({ ok: false, error: "claude ended with error_max_turns" });
  });

  it("reads `auth status` defensively", () => {
    const parse = claudeCodeBackend.loginStatus?.parse;
    if (!parse) throw new Error("no login check");
    expect(parse('{"loggedIn": true, "authMethod": "oauth_token", "email": "x@example.com"}')).toEqual({ loggedIn: true, method: "oauth_token" });
    expect(parse('{"loggedIn": false}')).toEqual({ loggedIn: false });
    expect(parse('{"loggedIn": "yes"}')).toBeUndefined();
    expect(parse('{"loggedIn": true, "authMethod": "a b c <script>"}')).toEqual({ loggedIn: true });
    expect(parse("Usage: claude auth …")).toBeUndefined();
  });
});

describe("claude-code backend", () => {
  it("keeps the usage of messages seen before a run dies without a result (timeout, abort, crash)", () => {
    const msg = (id: string, usage: Record<string, number>, content: unknown[] = [{ type: "text", text: "…" }]) =>
      JSON.stringify({ type: "assistant", message: { id, content, usage }, parent_tool_use_id: null });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "claude-haiku-5-5" }),
      // two events of one message repeat its usage (counted once, latest wins)
      msg("m1", { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }, [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }]),
      msg("m1", { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }),
      msg("m2", { input_tokens: 3, output_tokens: 60, cache_read_input_tokens: 1300, cache_creation_input_tokens: 0 }),
    ].join("\n");
    const { out } = replay(claudeCodeBackend, stream, { code: null, stderrTail: "" });
    expect(out.ok).toBe(false);
    expect(out.usage).toEqual({ inputTokens: 13, outputTokens: 100, cacheReadTokens: 2300, cacheWriteTokens: 200 });
    expect(out.model).toBe("claude-haiku-5-5");
  });

  it("ignores the repository's Claude Code settings and MCP servers below full access", () => {
    const base = { system: "", prompt: "x", cwd: "/w" } as const;
    for (const access of ["read-only", "workspace-write"] as const) {
      const args = claudeCodeBackend.invocation({ ...base, access }).args;
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
      expect(args).toContain("--strict-mcp-config");
    }
    const full = claudeCodeBackend.invocation({ ...base, access: "full" }).args;
    expect(full).not.toContain("--setting-sources");
  });

  it("offers no built-in tools when asked (graders)", () => {
    const base = { system: "", prompt: "x", cwd: "/w", access: "read-only" } as const;
    const off = claudeCodeBackend.invocation({ ...base, noNativeTools: true }).args;
    expect(off[off.indexOf("--tools") + 1]).toBe("");
    expect(claudeCodeBackend.invocation(base).args).not.toContain("--tools");
  });

  it("builds a print-mode invocation with the prompt on stdin", () => {
    const inv = claudeCodeBackend.invocation(input({ model: "sonnet", effort: "high" }));
    expect(inv.stdin).toBe("Say hi");
    expect(inv.args.slice(0, 6)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence"]);
    expect(inv.args.join(" ")).toContain("--model sonnet --effort high --append-system-prompt Be brief.");
  });

  it("maps access modes onto permission flags", () => {
    const ro = claudeCodeBackend.invocation(input()).args;
    expect(ro.slice(-4)).toEqual(["--permission-mode", "dontAsk", "--disallowedTools", "Edit,Write,NotebookEdit"]);
    const ww = claudeCodeBackend.invocation(input({ access: "workspace-write" })).args;
    expect(ww.slice(-2)).toEqual(["--permission-mode", "acceptEdits"]);
    expect(ww).not.toContain("--dangerously-skip-permissions");
    const full = claudeCodeBackend.invocation(input({ access: "full" })).args;
    expect(full).toContain("--dangerously-skip-permissions");
    expect(ro).not.toContain("--dangerously-skip-permissions");
  });

  it("moves instructions too large for argv onto stdin", () => {
    const big = "x".repeat(150_000);
    const inv = claudeCodeBackend.invocation(input({ system: big }));
    expect(inv.args).not.toContain("--append-system-prompt");
    expect(inv.stdin.startsWith("<instructions>\n")).toBe(true);
    expect(inv.stdin.endsWith("</instructions>\n\nSay hi")).toBe(true);
    // Same for instructions that look like a flag.
    const flaggy = claudeCodeBackend.invocation(input({ system: "--dangerously-skip-permissions" }));
    expect(flaggy.args).not.toContain("--dangerously-skip-permissions");
    expect(flaggy.stdin).toContain("<instructions>\n--dangerously-skip-permissions\n</instructions>");
  });

  it("parses a recorded run: text once, usage from modelUsage, reported cost", () => {
    const { out, text, activity } = replay(claudeCodeBackend, fixture("claude-code-success.jsonl"));
    expect(out.ok).toBe(true);
    expect(out.text).toBe("ok");
    // The stream carries the text as a delta and again as a whole message: emitted once.
    expect(text).toBe("ok");
    expect(activity).toEqual([]);
    expect(out.model).toBe("claude-haiku-5-5");
    expect(out.costUsd).toBeCloseTo(0.00084329, 8);
    expect(out.turns).toBe(1);
    expect(out.usage.inputTokens).toBe(2);
    expect(out.usage.outputTokens).toBe(4);
    expect(out.usage.cacheReadTokens).toBe(649);
    expect(out.usage.cacheWriteTokens).toBe(4173);
    expect(out.usage.cacheWrite1hTokens).toBe(4173);
    expect(out.sessionId).toBeTruthy();
  });

  it("reports error results with the CLI's own reason and the tool calls seen", () => {
    const { out, activity } = replay(claudeCodeBackend, fixture("claude-code-error.jsonl"), { code: 1 });
    expect(out.ok).toBe(false);
    expect(out.error).toBe("Reached maximum number of turns (3)");
    expect(out.toolCalls).toBe(1);
    expect(activity).toEqual([{ tool: "Bash", detail: "npm test" }]);
  });

  it("falls back to stderr when the CLI dies before a result", () => {
    const { out } = replay(claudeCodeBackend, "not json\n", { code: 1, stderrTail: "Invalid API key · Please run /login\n" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("Please run /login");
  });

  it("accepts Claude model ids and aliases only", () => {
    expect(claudeCodeBackend.acceptsModel("claude-opus-5-5")).toBe(true);
    expect(claudeCodeBackend.acceptsModel("haiku")).toBe(true);
    expect(claudeCodeBackend.acceptsModel("gpt-5.2-codex")).toBe(false);
  });
});

describe("codex backend", () => {
  it("builds an exec invocation: approvals off, sandbox per access mode, prompt on stdin", () => {
    const inv = codexBackend.invocation(input({ model: "gpt-5.2-codex", effort: "max" }));
    expect(inv.args).toEqual([
      "-a", "never", "exec", "--json", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", "/work",
      "-m", "gpt-5.2-codex", "-c", 'model_reasoning_effort="max"', "-",
    ]);
    // Codex documents the levels as model-dependent (low … xhigh, max): each one goes as it is, never quietly lowered.
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      expect(codexBackend.invocation(input({ effort })).args).toContain(`model_reasoning_effort="${effort}"`);
    }
    expect(inv.stdin).toBe("<instructions>\nBe brief.\n</instructions>\n\nSay hi");
    expect(codexBackend.invocation(input({ access: "workspace-write" })).args).toContain("workspace-write");
    expect(codexBackend.invocation(input({ access: "full" })).args).toContain("danger-full-access");
    expect(codexBackend.invocation(input({ system: "" })).stdin).toBe("Say hi");
  });

  it("parses a successful run: last agent message, uncached/cached split, one activity per action", () => {
    const { out, text, activity } = replay(codexBackend, fixture("codex-success.jsonl"));
    expect(out.ok).toBe(true);
    expect(out.text).toBe("Fixed the typo in README.md.");
    expect(text).toBe("I'll fix the typo now.\n\nFixed the typo in README.md.");
    expect(out.usage).toMatchObject({ inputTokens: 315, cacheReadTokens: 24448, outputTokens: 122, cacheWriteTokens: 0 });
    expect(out.turns).toBe(1);
    expect(out.toolCalls).toBe(2);
    expect(activity).toEqual([
      { tool: "command_execution", detail: "bash -lc 'ls -la'" },
      { tool: "file_change", detail: "update README.md" },
    ]);
    expect(out.costUsd).toBeUndefined();
  });

  it("parses a recorded unauthenticated run as a failure with the API's reason", () => {
    const { out } = replay(codexBackend, fixture("codex-unauthorized.jsonl"), { code: 1 });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("401 Unauthorized");
    expect(out.error).not.toContain("Reconnecting");
    expect(out.text).toBe("");
  });

  it("treats a non-zero exit without events as a failure described by stderr", () => {
    const { out } = replay(codexBackend, "", { code: 2, stderrTail: "error: unexpected argument '--frobnicate' found\n" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("unexpected argument");
  });
});

describe("gemini backend", () => {
  it("builds a headless invocation with the prompt on stdin", () => {
    const inv = geminiBackend.invocation(input({ model: "gemini-3-pro", effort: "high" }));
    expect(inv.args.slice(0, 6)).toEqual(["-o", "stream-json", "--approval-mode", "default", "-m", "gemini-3-pro"]);
    expect(inv.args[inv.args.length - 2]).toBe("-p");
    expect(inv.stdin).toBe("<instructions>\nBe brief.\n</instructions>\n\nSay hi");
    expect(geminiBackend.invocation(input({ access: "workspace-write" })).args).toContain("auto_edit");
    expect(geminiBackend.invocation(input({ access: "full" })).args).toContain("yolo");
    // Trusting the folder stays the user's decision.
    expect(inv.args).not.toContain("--skip-trust");
  });

  it("parses a successful run: the text after the last tool call is the answer", () => {
    const { out, text, activity } = replay(geminiBackend, fixture("gemini-success.jsonl"));
    expect(out.ok).toBe(true);
    expect(out.text).toBe("It is a demo project.");
    expect(text).toBe("I'll read the file.\n\nIt is a demo project.");
    expect(out.model).toBe("gemini-3-pro");
    expect(out.usage).toMatchObject({ inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 120 });
    expect(out.toolCalls).toBe(1);
    expect(activity).toHaveLength(1);
    expect(activity[0]?.tool).toBe("read_file");
  });

  it("reports an error result", () => {
    const { out } = replay(geminiBackend, fixture("gemini-error.jsonl"), { code: 1 });
    expect(out.ok).toBe(false);
    expect(out.error).toBe("Quota exceeded for this model");
  });

  it("reports a missing login from stderr (exit 41, nothing on stdout)", () => {
    const { out } = replay(geminiBackend, "", { code: 41, stderrTail: "Please set an Auth method in your settings.json or specify one of the following environment variables before running: GEMINI_API_KEY\n" });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("Please set an Auth method");
  });
});

describe("isBridgedActivity", () => {
  it("recognizes calls to forge's tool bridge as each CLI reports them", () => {
    expect(isBridgedActivity("claude-code", { tool: "mcp__forge__remember" })).toBe(true);
    expect(isBridgedActivity("claude-code", { tool: "mcp__github__search" })).toBe(false);
    expect(isBridgedActivity("claude-code", { tool: "Read" })).toBe(false);
    expect(isBridgedActivity("codex", { tool: "mcp_tool_call", detail: "forge.remember" })).toBe(true);
    expect(isBridgedActivity("codex", { tool: "mcp_tool_call", detail: "github.search" })).toBe(false);
    expect(isBridgedActivity("codex", { tool: "command_execution", detail: "forge.sh" })).toBe(false);
    expect(isBridgedActivity("gemini", { tool: "mcp__forge__remember" })).toBe(false);
  });
});
