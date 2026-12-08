import { emptyUsage } from "../core/types.js";
import { num, parseJsonLine, preview, rec, stderrSummary, str } from "./json.js";
import type { AccessMode, CliBackend, CliInvocation, CliParserSink, CliRunInput, CliRunOutput, CliStreamParser } from "./types.js";

/**
 * `default` asks before edits and commands; with nobody to ask in headless
 * mode those calls do not run. `plan` is also read-only but switches the agent
 * into plan-writing behaviour, which is wrong for analysis and review tasks.
 */
const APPROVAL: Record<AccessMode, string> = {
  "read-only": "default",
  "workspace-write": "auto_edit",
  full: "yolo",
};

/** `-p` is appended to stdin, so the real prompt goes on stdin and this closes it. */
const PROMPT_FLAG_TEXT = "Complete the request above and reply with the final result.";

/**
 * Gemini CLI in headless mode: `gemini -p … -o stream-json`.
 * Flags were checked against gemini-cli 0.72.0 (`gemini --help`). The event
 * stream follows the CLI's published output types and has not been exercised
 * against a logged-in CLI yet.
 */
export const geminiBackend: CliBackend = {
  id: "gemini",
  label: "Gemini CLI",
  command: "gemini",
  commandEnv: "FORGE_GEMINI_BIN",
  argsEnv: "FORGE_GEMINI_ARGS",
  envPrefixes: ["GEMINI_", "GOOGLE_", "CLOUDSDK_"],
  versionArgs: ["--version"],
  setupHint: "install the Gemini CLI (npm i -g @google/gemini-cli) and log in with `gemini`, or set GEMINI_API_KEY",
  loginHint: "log in by running `gemini` once, or set GEMINI_API_KEY",

  acceptsModel(model) {
    return /^gemini-/.test(model);
  },
  // No effortValue: the CLI has no effort flag, so a level is never sent.
  effortNote: "Gemini CLI has no effort setting: none is sent",

  // Gemini CLI reads MCP servers from settings files only; registering one
  // per run would mean writing to the user's or the workspace's settings.
  supportsToolBridge: false,
  // Session resume is not wired up for this CLI yet: chat replays the transcript.
  supportsResume: false,

  invocation(input: CliRunInput): CliInvocation {
    // Gemini CLI has no working-directory flag (the child's cwd is used) and no
    // effort flag (ignored here).
    const args = ["-o", "stream-json", "--approval-mode", APPROVAL[input.access]];
    if (input.model) args.push("-m", input.model);
    args.push("-p", PROMPT_FLAG_TEXT);
    const stdin = input.system ? `<instructions>\n${input.system}\n</instructions>\n\n${input.prompt}` : input.prompt;
    return { args, stdin };
  },

  createParser(): CliStreamParser {
    return new GeminiParser();
  },
};

class GeminiParser implements CliStreamParser {
  private sessionId: string | undefined;
  private model: string | undefined;
  /** Assistant text since the last tool call: the final segment is the answer. */
  private segment = "";
  private allText = "";
  private toolCalls = 0;
  private result: Record<string, unknown> | undefined;
  private lastError: string | undefined;

  line(line: string, sink: CliParserSink): void {
    const o = parseJsonLine(line);
    if (!o) return;
    switch (str(o["type"])) {
      case "init":
        this.sessionId = str(o["session_id"]);
        this.model = str(o["model"]);
        break;
      case "message": {
        if (o["role"] !== "assistant") return; // the user prompt is echoed back
        const text = str(o["content"]);
        if (!text) return;
        this.segment += text;
        this.allText += text;
        sink.text(text);
        break;
      }
      case "tool_use":
        this.toolCalls++;
        if (this.segment) {
          // Keeps streamed output readable; the narration before a tool call is not the answer.
          sink.text("\n\n");
          this.allText += "\n\n";
        }
        this.segment = "";
        sink.activity({ tool: str(o["tool_name"]) ?? "tool", detail: preview(o["parameters"], 100) });
        break;
      case "error":
        this.lastError = str(o["message"]) ?? this.lastError;
        break;
      case "result":
        this.result = o;
        break;
    }
  }

  finish(exit: { code: number | null; stderrTail: string }): CliRunOutput {
    const r = this.result;
    const stats = rec(r?.["stats"]);
    const usage = emptyUsage();
    const cached = num(stats["cached"]);
    // `input` is the uncached part when present; otherwise derive it.
    usage.inputTokens = stats["input"] !== undefined ? num(stats["input"]) : Math.max(0, num(stats["input_tokens"]) - cached);
    usage.cacheReadTokens = cached;
    usage.outputTokens = num(stats["output_tokens"]);

    const out: CliRunOutput = {
      ok: r?.["status"] === "success" && exit.code === 0,
      text: (this.segment || this.allText).trim(),
      usage,
      toolCalls: this.toolCalls || num(stats["tool_calls"]),
      ...(this.model ? { model: this.model } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };
    if (!out.ok) {
      const resultError = r ? (str(rec(r["error"])["message"]) ?? str(r["error"])) : undefined;
      out.error = resultError ?? this.lastError ?? (stderrSummary(exit.stderrTail) || `gemini exited with code ${exit.code ?? "unknown"}`);
    }
    return out;
  }
}
