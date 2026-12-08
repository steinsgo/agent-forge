import { join } from "node:path";
import { emptyUsage, type Usage } from "../core/types.js";
import { arr, isRecord, num, parseJsonLine, preview, rec, stderrSummary, str, type Json } from "./json.js";
import type { CliBackend, CliInvocation, CliParserSink, CliRunInput, CliRunOutput, CliStreamParser } from "./types.js";

/** argv entries are capped by the OS (128 KiB each on Linux); stay well under. */
const MAX_ARG_BYTES = 100_000;

/**
 * Claude Code in print mode: `claude -p --output-format stream-json --verbose`.
 * Flags and the stream shape were checked against Claude Code 2.1.335
 * (`claude --help` and a recorded run, see __fixtures__/claude-code-success.jsonl).
 */
export const claudeCodeBackend: CliBackend = {
  id: "claude-code",
  label: "Claude Code",
  command: "claude",
  commandEnv: "FORGE_CLAUDE_CODE_BIN",
  argsEnv: "FORGE_CLAUDE_CODE_ARGS",
  envPrefixes: ["ANTHROPIC_", "CLAUDE_"],
  versionArgs: ["--version"],
  // `claude auth status --json` (2.1.x): {"loggedIn": true, "authMethod": "oauth_token", …}; older versions fail it.
  loginStatus: {
    args: ["auth", "status", "--json"],
    parse: (stdout) => {
      try {
        const j: unknown = JSON.parse(stdout);
        if (!j || typeof j !== "object" || typeof (j as { loggedIn?: unknown }).loggedIn !== "boolean") return undefined;
        const method = (j as { authMethod?: unknown }).authMethod;
        return { loggedIn: (j as { loggedIn: boolean }).loggedIn, ...(typeof method === "string" && /^[\w-]{1,40}$/.test(method) ? { method } : {}) };
      } catch {
        return undefined;
      }
    },
  },
  setupHint: "install Claude Code (npm i -g @anthropic-ai/claude-code) and log in with `claude`, or set ANTHROPIC_API_KEY",
  loginHint: "log in by running `claude` once, or set ANTHROPIC_API_KEY",

  acceptsModel(model) {
    return /^claude-/.test(model) || ["fable", "opus", "sonnet", "haiku"].includes(model);
  },
  // `claude --effort <level>` takes low, medium, high, xhigh and max (checked against Claude Code 2.1.339's --help).
  effortValue: (effort) => effort,
  effortNote: "Claude Code's --effort takes every level as it is (low, medium, high, xhigh, max)",
  supportsToolBridge: true,
  supportsNoNativeTools: true,
  supportsResume: true,

  invocation(input: CliRunInput): CliInvocation {
    // stream-json needs --verbose in print mode. Sessions are not persisted:
    // forge keeps its own traces, and a worker run should not appear in the
    // user's `claude --resume` list.
    // --include-partial-messages: text streams token by token (stream_event
    // deltas) instead of arriving one message at a time.
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    // Chat keeps the session so the next turn can resume it; other runs leave
    // nothing behind. Session ids come from the CLI's own output, but they end
    // up on its command line: accept only a plain id.
    if (input.resumeSession && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(input.resumeSession)) args.push("--resume", input.resumeSession);
    else if (!input.persistSession) args.push("--no-session-persistence");
    if (input.model) args.push("--model", input.model);
    if (input.effort) args.push("--effort", claudeCodeBackend.effortValue?.(input.effort) ?? input.effort);
    // No built-in tools at all (a grader reading untrusted text); bridged forge tools still come via --mcp-config.
    if (input.noNativeTools) args.push("--tools", "");

    // Appended, not replaced: the agent keeps Claude Code's own tool guidance.
    let stdin = input.prompt;
    if (input.system) {
      // Instructions are repository content: text shaped like a flag goes to
      // stdin too, so it can never be parsed as one.
      if (Buffer.byteLength(input.system) <= MAX_ARG_BYTES && !input.system.startsWith("-")) args.push("--append-system-prompt", input.system);
      else stdin = `<instructions>\n${input.system}\n</instructions>\n\n${input.prompt}`;
    }

    if (input.access !== "full") {
      // Repository content must not widen what the user granted: the repo's
      // .claude/settings(.local).json could add allow rules ("Bash") or hooks
      // that run commands at session start, and its .mcp.json servers would
      // start without a trust prompt in print mode. Only the user's own
      // settings load, and only the MCP servers forge passes (the tool bridge).
      args.push("--setting-sources", "user", "--strict-mcp-config");
    }
    if (input.access === "read-only") {
      // dontAsk: anything that would need approval is refused instead of
      // prompting. Edit tools are removed outright so the user's own allow
      // rules cannot re-enable them for a read-only agent.
      args.push("--permission-mode", "dontAsk", "--disallowedTools", "Edit,Write,NotebookEdit");
    } else if (input.access === "workspace-write") {
      args.push("--permission-mode", "acceptEdits");
    } else {
      args.push("--dangerously-skip-permissions");
    }

    const files: { path: string; content: string }[] = [];
    if (input.mcp) {
      // forge's tools as an HTTP MCP server. The token lives in a 0600 file,
      // not on the command line. `mcp__<name>` pre-approves that server's
      // tools: in dontAsk mode anything not allowed would be refused.
      const file = join(input.mcp.configDir, "mcp.json");
      const server = { type: "http", url: input.mcp.url, headers: { Authorization: `Bearer ${input.mcp.token}` } };
      files.push({ path: file, content: JSON.stringify({ mcpServers: { [input.mcp.name]: server } }) });
      args.push("--mcp-config", file, "--allowedTools", `mcp__${input.mcp.name}`);
    }
    return { args, stdin, ...(files.length ? { files } : {}) };
  },

  createParser(): CliStreamParser {
    return new ClaudeCodeParser();
  },
};

class ClaudeCodeParser implements CliStreamParser {
  private result: Json | undefined;
  private initModel: string | undefined;
  private sessionId: string | undefined;
  private toolCalls = 0;
  /** Messages whose text already arrived as stream deltas. */
  private readonly streamed = new Set<string>();
  private emittedText = false;
  private lastAssistantText = "";
  /**
   * Usage per assistant message id (every event of a message repeats it; the
   * latest wins). Only the final `result` has run totals, so this is what is
   * left to book when the run dies before it (timeout, abort, crash).
   */
  private readonly messageUsage = new Map<string, Usage>();

  line(line: string, sink: CliParserSink): void {
    const o = parseJsonLine(line);
    if (!o) return;
    const type = str(o["type"]);
    if (type === "system" && o["subtype"] === "init") {
      this.initModel = str(o["model"]);
      this.sessionId = str(o["session_id"]);
    } else if (type === "stream_event") {
      // Only the top-level agent's text is the answer; subagent text is activity.
      if (o["parent_tool_use_id"]) return;
      const ev = rec(o["event"]);
      if (ev["type"] === "message_start") {
        const id = str(rec(ev["message"])["id"]);
        if (id) this.streamed.add(id);
        if (this.emittedText) sink.text("\n\n");
      } else if (ev["type"] === "content_block_delta") {
        const delta = rec(ev["delta"]);
        const t = delta["type"] === "text_delta" ? str(delta["text"]) : undefined;
        if (t) {
          sink.text(t);
          this.emittedText = true;
        }
      }
    } else if (type === "assistant") {
      const msg = rec(o["message"]);
      const id = str(msg["id"]);
      const mu = rec(msg["usage"]);
      if (id && Object.keys(mu).length > 0) {
        this.messageUsage.set(id, {
          inputTokens: num(mu["input_tokens"]),
          outputTokens: num(mu["output_tokens"]),
          cacheReadTokens: num(mu["cache_read_input_tokens"]),
          cacheWriteTokens: num(mu["cache_creation_input_tokens"]),
        });
      }
      const topLevel = !o["parent_tool_use_id"];
      let text = "";
      for (const b of arr(msg["content"])) {
        if (!isRecord(b)) continue;
        if (b["type"] === "text") text += str(b["text"]) ?? "";
        else if (b["type"] === "tool_use") {
          this.toolCalls++;
          sink.activity({ tool: str(b["name"]) ?? "tool", detail: toolDetail(rec(b["input"])) });
        }
      }
      if (topLevel && text) {
        this.lastAssistantText = text;
        // Without partial-message events the text only arrives here.
        if (!id || !this.streamed.has(id)) {
          sink.text(this.emittedText ? `\n\n${text}` : text);
          this.emittedText = true;
        }
      }
    } else if (type === "result") {
      this.result = o;
    }
  }

  finish(exit: { code: number | null; stderrTail: string }): CliRunOutput {
    const base = { toolCalls: this.toolCalls, ...(this.sessionId ? { sessionId: this.sessionId } : {}) };
    const r = this.result;
    if (!r) {
      const why = stderrSummary(exit.stderrTail) || `exited with code ${exit.code ?? "unknown"} before reporting a result`;
      const usage = emptyUsage();
      for (const u of this.messageUsage.values()) {
        usage.inputTokens += u.inputTokens;
        usage.outputTokens += u.outputTokens;
        usage.cacheReadTokens += u.cacheReadTokens;
        usage.cacheWriteTokens += u.cacheWriteTokens;
      }
      return { ok: false, text: this.lastAssistantText, usage, ...base, error: why, ...(this.initModel ? { model: this.initModel } : {}) };
    }
    const { usage, model } = usageOf(r, this.initModel);
    const out: CliRunOutput = {
      ok: r["is_error"] !== true && r["subtype"] === "success",
      text: str(r["result"]) ?? this.lastAssistantText,
      usage,
      ...base,
      ...(model ? { model } : {}),
      ...(typeof r["total_cost_usd"] === "number" ? { costUsd: num(r["total_cost_usd"]) } : {}),
      ...(num(r["num_turns"]) ? { turns: num(r["num_turns"]) } : {}),
    };
    if (!out.sessionId && str(r["session_id"])) out.sessionId = str(r["session_id"]) as string;
    if (!out.ok) {
      const errors = arr(r["errors"]).filter((e): e is string => typeof e === "string");
      out.error = errors.join("; ") || str(r["result"]) || `claude ended with ${str(r["subtype"]) ?? "an error"}`;
    }
    return out;
  }
}

/**
 * `modelUsage` covers subagents and compaction as well as the main loop, so it
 * is preferred over the top-level `usage` (main loop only).
 */
function usageOf(result: Json, initModel: string | undefined): { usage: Usage; model?: string } {
  const perModel = Object.entries(rec(result["modelUsage"])).filter((e): e is [string, Json] => isRecord(e[1]));
  if (perModel.length > 0) {
    const usage = emptyUsage();
    let write1h = 0;
    let main: { model: string; cost: number } | undefined;
    for (const [model, u] of perModel) {
      usage.inputTokens += num(u["inputTokens"]);
      usage.outputTokens += num(u["outputTokens"]);
      usage.cacheReadTokens += num(u["cacheReadInputTokens"]);
      usage.cacheWriteTokens += num(u["cacheCreationInputTokens"]);
      write1h += num(u["cacheCreationEphemeral1hInputTokens"]);
      const cost = num(u["costUSD"]);
      if (!main || cost > main.cost) main = { model, cost };
    }
    if (write1h > 0) usage.cacheWrite1hTokens = Math.min(write1h, usage.cacheWriteTokens);
    // Report the model that did most of the work; the session's model if it is among them.
    const model = initModel && perModel.some(([m]) => m === initModel) ? initModel : main?.model;
    return { usage, ...(model ? { model } : {}) };
  }
  const u = rec(result["usage"]);
  return {
    usage: {
      inputTokens: num(u["input_tokens"]),
      outputTokens: num(u["output_tokens"]),
      cacheReadTokens: num(u["cache_read_input_tokens"]),
      cacheWriteTokens: num(u["cache_creation_input_tokens"]),
    },
    ...(initModel ? { model: initModel } : {}),
  };
}

function toolDetail(input: Json): string {
  for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
    const v = str(input[key]);
    if (v) return preview(v);
  }
  return preview(input, 80);
}
