import { emptyUsage, type Effort } from "../core/types.js";
import { arr, isRecord, num, parseJsonLine, preview, rec, stderrSummary, str } from "./json.js";
import type { AccessMode, CliBackend, CliInvocation, CliParserSink, CliRunInput, CliRunOutput, CliStreamParser } from "./types.js";

const SANDBOX: Record<AccessMode, string> = {
  "read-only": "read-only",
  "workspace-write": "workspace-write",
  full: "danger-full-access",
};


/**
 * OpenAI Codex CLI in non-interactive mode: `codex exec --json`.
 * Flags were checked against codex-cli 0.173.0 (`codex exec --help`); the
 * failure stream is a recorded run (__fixtures__/codex-unauthorized.jsonl).
 * The success stream follows the documented event schema and has not been
 * exercised against a logged-in CLI yet.
 */
export const codexBackend: CliBackend = {
  id: "codex",
  label: "Codex CLI",
  command: "codex",
  commandEnv: "FORGE_CODEX_BIN",
  argsEnv: "FORGE_CODEX_ARGS",
  envPrefixes: ["OPENAI_", "CODEX_", "AZURE_OPENAI_"],
  versionArgs: ["--version"],
  setupHint: "install the Codex CLI (npm i -g @openai/codex) and run `codex login`, or set CODEX_API_KEY",
  loginHint: "run `codex login`, or set CODEX_API_KEY",

  acceptsModel(model) {
    return /^(gpt-|o\d|codex)/.test(model);
  },

  // Codex documents model_reasoning_effort as "reasoning effort advertised by the selected model,
  // such as low, medium, high, xhigh, max, or ultra. Available levels depend on the model and
  // client" (developers.openai.com → learn.chatgpt.com config reference, read 2026-12-08). So the
  // level goes as it is, and a model that does not offer it fails the step with Codex's error,
  // instead of quietly running at another level.
  effortValue: (effort: Effort) => effort,
  effortNote: "sent as model_reasoning_effort as it is; which levels a model offers is up to Codex (a level the model lacks fails the step with Codex's error)",

  // Registered through config overrides (streamable HTTP + bearer token from
  // an env var). Not yet exercised against a logged-in Codex CLI.
  supportsToolBridge: true,
  // Session resume is not wired up for this CLI yet: chat replays the transcript.
  supportsResume: false,

  invocation(input: CliRunInput): CliInvocation {
    // `-a never` is a top-level flag (it is rejected after `exec`): there is
    // nobody to answer an approval prompt, so anything the sandbox does not
    // allow simply fails. `--ephemeral` keeps the run out of the user's
    // session history; forge keeps its own traces.
    const args = ["-a", "never", "exec", "--json", "--skip-git-repo-check", "--ephemeral", "-s", SANDBOX[input.access], "-C", input.cwd];
    if (input.model) args.push("-m", input.model);
    if (input.effort) args.push("-c", `model_reasoning_effort="${codexBackend.effortValue?.(input.effort) ?? input.effort}"`);
    let env: Record<string, string> | undefined;
    if (input.mcp) {
      // forge's tools as an HTTP MCP server; the token is read from an env var
      // so it never appears on the command line.
      const key = `mcp_servers.${input.mcp.name}`;
      args.push("-c", `${key}.url=${JSON.stringify(input.mcp.url)}`, "-c", `${key}.bearer_token_env_var="FORGE_MCP_BRIDGE_TOKEN"`);
      env = { FORGE_MCP_BRIDGE_TOKEN: input.mcp.token };
    }
    args.push("-"); // prompt from stdin: no argv size limit, no quoting problems
    // codex exec has no system-prompt flag; instructions lead the prompt instead.
    const stdin = input.system ? `<instructions>\n${input.system}\n</instructions>\n\n${input.prompt}` : input.prompt;
    return { args, stdin, ...(env ? { env } : {}) };
  },

  createParser(): CliStreamParser {
    return new CodexParser();
  },
};

class CodexParser implements CliStreamParser {
  private readonly usage = emptyUsage();
  private sessionId: string | undefined;
  private finalText = "";
  private turns = 0;
  private toolCalls = 0;
  private failure: string | undefined;
  private lastError: string | undefined;
  private emittedText = false;
  private readonly started = new Set<string>();

  line(line: string, sink: CliParserSink): void {
    const o = parseJsonLine(line);
    if (!o) return;
    switch (str(o["type"])) {
      case "thread.started":
        this.sessionId = str(o["thread_id"]);
        break;
      case "turn.completed": {
        this.turns++;
        const u = rec(o["usage"]);
        // OpenAI convention: input_tokens includes the cached part.
        const cached = num(u["cached_input_tokens"]);
        this.usage.inputTokens += Math.max(0, num(u["input_tokens"]) - cached);
        this.usage.cacheReadTokens += cached;
        this.usage.outputTokens += num(u["output_tokens"]);
        break;
      }
      case "turn.failed":
        this.failure = str(rec(o["error"])["message"]) ?? "turn failed";
        break;
      case "error":
        // Also used for transient notices ("Reconnecting... 2/5"): not fatal by itself.
        this.lastError = str(o["message"]);
        break;
      case "item.started":
      case "item.completed":
        this.item(str(o["type"]) === "item.completed", rec(o["item"]), sink);
        break;
    }
  }

  private item(completed: boolean, item: Record<string, unknown>, sink: CliParserSink): void {
    const kind = str(item["type"]);
    const id = str(item["id"]);
    if (kind === "agent_message") {
      const text = str(item["text"]);
      if (!completed || !text) return;
      // The last agent message is the answer; earlier ones are progress notes.
      this.finalText = text;
      sink.text(this.emittedText ? `\n\n${text}` : text);
      this.emittedText = true;
      return;
    }
    if (kind === "error") {
      if (completed) this.lastError = str(item["message"]) ?? this.lastError;
      return;
    }
    if (kind !== "command_execution" && kind !== "file_change" && kind !== "mcp_tool_call" && kind !== "web_search") return;
    // Report each action once, when first seen (started, or completed without a start).
    if (id) {
      if (this.started.has(id)) return;
      this.started.add(id);
    } else if (!completed) return;
    this.toolCalls++;
    let detail: string | undefined;
    if (kind === "command_execution") detail = str(item["command"]);
    else if (kind === "file_change")
      detail = arr(item["changes"])
        .filter(isRecord)
        .map((c) => `${str(c["kind"]) ?? "change"} ${str(c["path"]) ?? ""}`.trim())
        .join(", ");
    else if (kind === "mcp_tool_call") detail = [str(item["server"]), str(item["tool"])].filter(Boolean).join(".");
    else detail = str(item["query"]);
    sink.activity({ tool: kind, ...(detail ? { detail: preview(detail) } : {}) });
  }

  finish(exit: { code: number | null; stderrTail: string }): CliRunOutput {
    const out: CliRunOutput = {
      ok: !this.failure && exit.code === 0,
      text: this.finalText,
      usage: this.usage,
      toolCalls: this.toolCalls,
      ...(this.turns ? { turns: this.turns } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };
    if (!out.ok) {
      out.error = this.failure ?? this.lastError ?? (stderrSummary(exit.stderrTail) || `codex exited with code ${exit.code ?? "unknown"}`);
    }
    return out;
  }
}
