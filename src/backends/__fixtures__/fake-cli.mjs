#!/usr/bin/env node
// Offline stand-in for the three agent CLIs, used by the backend tests.
// It picks a dialect from the flags it is started with and answers with a JSON
// echo of what it received, so tests can assert on argv, stdin, env and cwd.
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-cli 1.2.3");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  // Claude Code's offline login check; the email must never reach forge's output.
  console.log(JSON.stringify({ loggedIn: process.env.CLAUDE_FAKE_LOGGED_IN !== "0", authMethod: "oauth_token", email: "someone@example.com" }, null, 2));
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;

const system = args.includes("--append-system-prompt") ? args[args.indexOf("--append-system-prompt") + 1] : "";
if ((stdin + system).includes("FAKE:hang")) await new Promise(() => setInterval(() => undefined, 1_000));
if (stdin.includes("FAKE:billed-fail") && args.includes("--output-format")) {
  // Claude Code hit its turn limit: an error result that still reports usage and cost.
  const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  line({ type: "system", subtype: "init", session_id: "session-fake", model: "claude-haiku-5-5" });
  line({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3, total_cost_usd: 0.02, session_id: "session-fake", usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, errors: ["Reached maximum number of turns (3)"] });
  process.exit(1);
}
// `FAKE:flaky-stream <marker file>`: the first run (no marker yet) breaks off like FAKE:stream-malformed, later ones answer.
const flaky = /FAKE:flaky-stream (\S+)/.exec(stdin);
let brokeOff = false;
if (flaky) {
  const { existsSync, writeFileSync } = await import("node:fs");
  if (!existsSync(flaky[1])) {
    writeFileSync(flaky[1], "broke off once");
    brokeOff = true;
  }
}
if ((brokeOff || stdin.includes("FAKE:stream-malformed")) && args.includes("--output-format")) {
  // Claude Code's report of an API stream that broke off (issue #1): an error result that still spent tokens.
  const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  line({ type: "system", subtype: "init", session_id: "session-fake", model: "claude-sonnet-5-5" });
  line({ type: "result", subtype: "success", is_error: true, num_turns: 1, total_cost_usd: 0.03, session_id: "session-fake", usage: { input_tokens: 900, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, result: "API Error: The response stream was malformed and no response was produced. Try again." });
  process.exit(1);
}
if (stdin.includes("FAKE:fail")) {
  process.stderr.write("warming up\nfatal: not logged in, run the login command first\n");
  process.exit(3);
}

// `FAKE:mcp-call <tool> <json>` with --mcp-config (Claude Code dialect): act as
// the CLI's MCP client — initialize, list the bridge's tools, call one — and
// report what came back in the echo.
let mcp;
// `FAKE:mcp-fire <tool>`: start a bridged call and exit without waiting for it.
const fire = /FAKE:mcp-fire (\S+)/.exec(stdin);
if (fire && args.includes("--mcp-config")) {
  const { readFileSync } = await import("node:fs");
  const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8"));
  const spec = Object.values(config.mcpServers)[0];
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...spec.headers };
  fetch(spec.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: fire[1], arguments: {} } }) }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 300));
}
const call = /FAKE:mcp-call (\S+) (\{[^\n]*\})/.exec(stdin);
if (call && args.includes("--mcp-config")) {
  const { readFileSync, statSync } = await import("node:fs");
  const configFile = args[args.indexOf("--mcp-config") + 1];
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const [server, spec] = Object.entries(config.mcpServers)[0];
  const post = async (body) => {
    const res = await fetch(spec.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...spec.headers }, body: JSON.stringify(body) });
    return res.status === 202 ? undefined : res.json();
  };
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-cli", version: "1.2.3" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const result = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: call[1], arguments: JSON.parse(call[2]) } });
  const mode = (statSync(configFile).mode & 0o777).toString(8);
  mcp = { server, mode, allowed: args[args.indexOf("--allowedTools") + 1], tools: list.result.tools.map((t) => t.name), result: result.result };
}

const echo = JSON.stringify({ args, stdin, env: Object.keys(process.env).sort(), cwd: process.cwd(), ...(mcp ? { mcp } : {}) });
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (args.includes("exec")) {
  // Codex CLI: codex exec --json
  emit({ type: "thread.started", thread_id: "thread-fake" });
  emit({ type: "turn.started" });
  emit({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "ls -la", status: "in_progress" } });
  emit({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "ls -la", exit_code: 0, status: "completed" } });
  emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: echo } });
  emit({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 50, reasoning_output_tokens: 10 } });
} else if (args.includes("--output-format")) {
  // Claude Code: claude -p --output-format stream-json
  emit({ type: "system", subtype: "init", session_id: "session-fake", model: "claude-haiku-5-5" });
  emit({ type: "assistant", message: { id: "msg_1", content: [{ type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "notes.txt" } }] }, parent_tool_use_id: null });
  emit({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: echo }] }, parent_tool_use_id: null });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    result: echo,
    num_turns: 2,
    total_cost_usd: 0.0123,
    session_id: "session-fake",
    usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
  });
} else {
  // Gemini CLI: gemini -p … -o stream-json
  emit({ type: "init", session_id: "gemini-fake", model: "gemini-3-pro" });
  emit({ type: "message", role: "user", content: stdin });
  emit({ type: "message", role: "assistant", content: "Looking at the files first.", delta: true });
  emit({ type: "tool_use", tool_name: "read_file", tool_id: "t1", parameters: { path: "notes.txt" } });
  emit({ type: "tool_result", tool_id: "t1", status: "success", output: "…" });
  emit({ type: "message", role: "assistant", content: echo, delta: true });
  emit({ type: "result", status: "success", stats: { total_tokens: 350, input_tokens: 300, output_tokens: 50, cached: 100, input: 200, duration_ms: 12, tool_calls: 1 } });
}
