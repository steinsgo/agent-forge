import { createInterface } from "node:readline";
import { approvalHooks } from "../agents/approval.js";
import type { RunnerHooks } from "../core/plugin.js";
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

  next(prompt?: string): Promise<string | null> {
    if (prompt && this.output) this.output.write(prompt);
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

export interface ApprovalCliOptions {
  allowWrite: boolean;
  yes: boolean;
  /** Interactive input (TTY or injected); without it, unapproved writes are denied. */
  reader?: LineReader;
  err: (s: string) => void;
}

/** Runner hooks for CLI write approval: --yes approves, a prompt asks, otherwise deny. */
export function cliApprovalHooks(o: ApprovalCliOptions): RunnerHooks | undefined {
  if (!o.allowWrite) return undefined;
  return approvalHooks({
    tools: ["write_file"],
    ask: async (req) => {
      const what = `${req.tool}(${truncate(String(req.input["path"] ?? JSON.stringify(req.input)), 80)})`;
      if (o.yes) {
        o.err(`auto-approved ${what} (--yes)`);
        return true;
      }
      if (!o.reader) {
        o.err(`denied ${what}: approval needed (interactive terminal or --yes)`);
        return false;
      }
      const answer = ((await o.reader.next(`Allow ${req.agent} to run ${what}? [y/N] `)) ?? "").trim().toLowerCase();
      return answer === "y" || answer === "yes";
    },
  });
}
