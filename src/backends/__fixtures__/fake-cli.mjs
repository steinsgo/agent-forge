#!/usr/bin/env node
// Offline stand-in for the three agent CLIs, used by the backend tests.
// It picks a dialect from the flags it is started with and answers with a JSON
// echo of what it received, so tests can assert on argv, stdin, env and cwd.
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-cli 1.2.3");
  process.exit(0);
}
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;

const system = args.includes("--append-system-prompt") ? args[args.indexOf("--append-system-prompt") + 1] : "";
if ((stdin + system).includes("FAKE:hang")) await new Promise(() => setInterval(() => undefined, 1_000));
if (stdin.includes("FAKE:fail")) {
  process.stderr.write("warming up\nfatal: not logged in, run the login command first\n");
  process.exit(3);
}

const echo = JSON.stringify({ args, stdin, env: Object.keys(process.env).sort(), cwd: process.cwd() });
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
