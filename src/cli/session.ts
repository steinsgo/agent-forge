import { createInterface } from "node:readline";
import type { ApprovalRequest } from "../agents/approval.js";
import { loadMcpConfig, type McpServerConfig } from "../mcp/index.js";
import { truncate } from "./format.js";

/**
 * Line-oriented input shared by the chat loop and approval prompts (one queue,
 * so prompts never race each other for the same line). `next()` resolves to
 * null at end of input.
 */
export class LineReader {
  private readonly lines: string[] = [];
  private readonly waiters: ((line: string | null) => void)[] = [];
  private closed = false;

  constructor(
    input: NodeJS.ReadableStream,
    private readonly output?: NodeJS.WritableStream,
  ) {
    const rl = createInterface({ input, terminal: false });
    rl.on("line", (line) => {
      const w = this.waiters.shift();
      if (w) w(line);
      else this.lines.push(line);
    });
    rl.on("close", () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w(null);
    });
  }

  /** Drop lines typed before a prompt was shown; returns how many were dropped. */
  discardQueued(): number {
    return this.lines.splice(0).length;
  }

  next(prompt?: string): Promise<string | null> {
    if (prompt && this.output) this.output.write(prompt);
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

export interface ApprovalCliOptions {
  yes: boolean;
  /** Interactive input (TTY or injected); without it, unapproved calls are denied. */
  reader?: LineReader;
  err: (s: string) => void;
  /** Ignore lines typed before each prompt appeared (set for a real terminal; piped answers are kept). */
  discardTypeAhead?: boolean;
}

/**
 * Approver for side-effecting tools in the CLI: --yes approves, an interactive
 * prompt asks, otherwise the call is denied (the model gets an error result).
 * Prompts are serialized (parallel tool calls ask one at a time, each prompt
 * shown only after the previous answer); on a terminal, lines typed before a
 * prompt appeared are discarded, so an answer belongs to the prompt above it.
 */
export function cliApprover(o: ApprovalCliOptions): (req: ApprovalRequest) => Promise<boolean> {
  let queue: Promise<unknown> = Promise.resolve();
  const ask = async (req: ApprovalRequest): Promise<boolean> => {
    const detail =
      req.tool === "run_command"
        ? [String(req.input["command"] ?? ""), ...(Array.isArray(req.input["args"]) ? (req.input["args"] as unknown[]).map(String) : [])].join(" ")
        : String(req.input["path"] ?? JSON.stringify(req.input));
    const what = `${req.tool}(${truncate(detail, 80)})`;
    if (o.yes) {
      o.err(`auto-approved ${what} (--yes)`);
      return true;
    }
    if (!o.reader) {
      o.err(`denied ${what}: approval needed (interactive terminal or --yes)`);
      return false;
    }
    const dropped = o.discardTypeAhead ? o.reader.discardQueued() : 0;
    if (dropped > 0) o.err(`(ignored ${dropped} line(s) typed before the approval prompt)`);
    const answer = ((await o.reader.next(`Allow ${req.agent} to run ${what}? [y/N] `)) ?? "").trim().toLowerCase();
    return answer === "y" || answer === "yes";
  };
  return (req) => {
    const answer = queue.then(() => ask(req));
    queue = answer.catch(() => undefined);
    return answer;
  };
}

/**
 * Asks before MCP servers from a config that is not trusted yet are started
 * (a repository's .mcp.json runs commands). --yes trusts it; without a
 * terminal the servers stay off. Shows `${VAR}` templates, never expanded values.
 */
export function cliMcpTruster(o: ApprovalCliOptions): (info: { file: string; servers: McpServerConfig[] }) => Promise<boolean> {
  return async ({ file, servers }) => {
    const shown = await loadMcpConfig(file, { expand: false }).then((c) => c.servers, () => servers);
    const list = shown.map((s) => `  ${s.name}: ${truncate([s.command, ...(s.args ?? [])].join(" "), 100)}`).join("\n");
    if (o.yes) {
      o.err(`trusting MCP config ${file} (--yes):\n${list}`);
      return true;
    }
    if (!o.reader) {
      o.err(`MCP servers from ${file} were not started: the config is not trusted yet (review it, then run \`forge mcp trust\`, or pass --yes)`);
      return false;
    }
    o.err(`${file} starts these MCP servers (local commands):\n${list}`);
    const answer = ((await o.reader.next("Trust this config and start them? [y/N] ")) ?? "").trim().toLowerCase();
    return answer === "y" || answer === "yes";
  };
}
