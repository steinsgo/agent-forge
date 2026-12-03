import { spawn } from "node:child_process";
import { scrubbedEnv } from "../core/env.js";
import { descendants, exitedUnreaped, killAfter, processRef, signalProcesses } from "../core/process-tree.js";
import { defineTool, optionalNumber, optionalStringArray, requireString, ToolInputError, type Tool } from "../core/tool.js";
import { resolveInside } from "./fs.js";

export interface ExecToolOptions {
  /** Working directory and confinement root (the workspace). */
  root: string;
  /** If set, only these executables may run (matched on the command name, e.g. ["npm", "git", "pytest"]). */
  allow?: string[];
  /** Default/maximum timeout in ms (default 120 s, max 10 min). */
  timeoutMs?: number;
  /** Max characters of combined output returned to the model (default 20k; head+tail kept). */
  maxOutputChars?: number;
  /** Extra environment variable names to remove from the child environment. */
  scrubEnv?: string[];
}

/** Grace period between SIGTERM and SIGKILL when a command is stopped (shorter than DRAIN_MS: a killed holder is gone by then). */
const KILL_GRACE_MS = 1_000;
/** After the command exits, how long to wait for its output to close. */
const DRAIN_MS = 2_000;

/** The start and the true end of a command's output, at most `max` characters, with what was left out counted. */
class OutputTail {
  private head = "";
  private headDone = false;
  private tail = "";
  private dropped = 0;
  private readonly headMax: number;
  private readonly tailMax: number;
  // Whitespace at the end of the output so far: placed only when more output follows it, so a long run
  // of blank lines at the very end (trimmed anyway) does not push the real end out of the tail.
  // Kept whole while short; past that only its first headMax and last tailMax characters.
  private ws = "";
  private wsHead = "";
  private wsTail = "";
  private wsCount = 0;
  private wsLong = false;

  constructor(max: number) {
    // A cap of 0 (or a bad value) keeps nothing, rather than everything.
    const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
    this.headMax = Math.floor(cap * 0.6);
    this.tailMax = cap - this.headMax;
  }

  push(chunk: string): void {
    let end = chunk.length;
    while (end > 0 && /\s/.test(chunk[end - 1] as string)) end--;
    if (end > 0) {
      this.flushWhitespace();
      this.place(chunk.slice(0, end));
    }
    if (end < chunk.length) this.holdWhitespace(chunk.slice(end));
  }

  private holdWhitespace(run: string): void {
    this.wsCount += run.length;
    if (!this.wsLong) {
      if (this.ws.length + run.length <= this.headMax + this.tailMax * 2) {
        this.ws += run;
        return;
      }
      // Too long to keep whole: its first headMax and last tailMax characters are all that can show.
      const all = this.ws + run;
      this.wsLong = true;
      this.wsHead = all.slice(0, this.headMax);
      this.wsTail = last(all, this.tailMax);
      this.ws = "";
      return;
    }
    this.wsTail = last(this.wsTail + run, this.tailMax);
  }

  private flushWhitespace(): void {
    if (this.wsCount === 0) return;
    if (!this.wsLong) {
      this.place(this.ws);
    } else {
      const n = this.headDone ? 0 : this.headMax - this.head.length;
      this.head += this.wsHead.slice(0, n);
      // The rest is longer than the tail: everything before its last tailMax characters is omitted.
      this.headDone = true;
      this.dropped += this.tail.length + (this.wsCount - n - this.wsTail.length);
      this.tail = this.wsTail;
    }
    this.ws = this.wsHead = this.wsTail = "";
    this.wsCount = 0;
    this.wsLong = false;
  }

  private place(chunk: string): void {
    let rest = chunk;
    if (!this.headDone) {
      let n = this.headMax - this.head.length;
      if (rest.length <= n) {
        this.head += rest;
        return;
      }
      // Never end the head on half of a surrogate pair (an emoji cut in two is invalid text for the API).
      if (n > 0 && isHighSurrogate(rest.charCodeAt(n - 1))) n--;
      this.head += rest.slice(0, n);
      rest = rest.slice(n);
      this.headDone = true;
    }
    if (!rest) return;
    this.tail += rest;
    // Trimmed in batches, not on every chunk.
    if (this.tail.length > this.tailMax * 2) {
      const from = tailStart(this.tail, this.tail.length - this.tailMax);
      this.dropped += from;
      this.tail = this.tail.slice(from);
    }
  }

  /** The output without its trailing whitespace, clipped. */
  text(): string {
    const over = tailStart(this.tail, Math.max(0, this.tail.length - this.tailMax));
    const omitted = this.dropped + over;
    return omitted > 0 ? `${this.head}\n…[${omitted} chars omitted]…\n${this.tail.slice(over)}` : this.head + this.tail;
  }
}

const last = (s: string, n: number) => (n > 0 ? s.slice(-n) : "");
const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** Where the kept tail may start: never on the second half of a surrogate pair. */
function tailStart(s: string, from: number): number {
  return from > 0 && from < s.length && isLowSurrogate(s.charCodeAt(from)) ? from + 1 : from;
}

/**
 * `run_command`: run one program with arguments (no shell — pipes, globs and
 * `&&` are not interpreted) inside the workspace, with a timeout, an output
 * cap and a credential-free environment. Pair with approval hooks: the CLI
 * enables it only with --allow-exec and asks before every call.
 */
export function execTool(opts: ExecToolOptions): Tool {
  const maxTimeout = 10 * 60_000;
  const defaultTimeout = Math.min(opts.timeoutMs ?? 120_000, maxTimeout);
  const maxOutput = opts.maxOutputChars ?? 20_000;
  return defineTool(
    {
      name: "run_command",
      description:
        "Run a program in the workspace and return its exit code and output, e.g. {\"command\": \"npm\", \"args\": [\"test\"]}. " +
        "No shell: pass arguments as a list; pipes, redirects and && are not supported. Long output is truncated." +
        (opts.allow?.length ? ` Allowed commands: ${opts.allow.join(", ")}.` : ""),
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Executable name or path, e.g. npm, git, pytest" },
          args: { type: "array", items: { type: "string" }, description: "Arguments" },
          cwd: { type: "string", description: "Working directory relative to the workspace (default: root)" },
          timeout_ms: { type: "number", description: `Timeout in ms (default ${defaultTimeout}, max ${maxTimeout})` },
        },
        required: ["command"],
      },
    },
    async (input, ctx) => {
      const command = requireString(input, "command");
      const args = optionalStringArray(input, "args") ?? [];
      if (/[\s;&|`$<>]/.test(command)) throw new ToolInputError("command must be a single executable name or path (no shell syntax); put arguments in args");
      const name = command.split(/[\\/]/).pop() ?? command;
      if (opts.allow?.length && !opts.allow.includes(name)) {
        return { content: `"${name}" is not in the allowed commands (${opts.allow.join(", ")})`, isError: true };
      }
      const cwdInput = typeof input["cwd"] === "string" ? (input["cwd"] as string) : ".";
      const cwd = await resolveInside(opts.root, cwdInput);
      const timeout = Math.min(Math.max(1000, optionalNumber(input, "timeout_ms") ?? defaultTimeout), maxTimeout);

      const shown = `$ ${[command, ...args].join(" ")}`;
      // A run already stopped (a timeout while the approval prompt was open, an earlier tool aborted it): do not start.
      if (ctx.signal?.aborted) return { content: `${shown}\nnot run: the run was aborted`, isError: true };

      return await new Promise((resolve) => {
        const started = Date.now();
        let exitedAt: number | undefined;
        const out = new OutputTail(maxOutput);
        let collecting = true;
        let stopped: "timeout" | "aborted" | undefined;
        let settled = false;
        let killScheduled = false;
        const child = spawn(command, args, { cwd, env: scrubbedEnv(process.env, opts.scrubEnv), shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        const running = () => child.exitCode === null && child.signalCode === null;
        // Decoded as UTF-8 across chunk boundaries (a character cut by a read is not mangled).
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const onData = (chunk: string) => {
          if (collecting) out.push(chunk);
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        // Everything the command started goes too (`npm test` → node → a server): stopping only the
        // command would leave them running, holding its output open, and the call would not return.
        const stop = (why: "timeout" | "aborted") => {
          if (!running()) return; // it has exited already: nothing to stop, and nothing to report as stopped
          // It has exited but forge has not seen it yet (a busy event loop at the deadline): it finished by itself.
          if (child.pid && exitedUnreaped(child.pid)) return;
          stopped ??= why;
          const self = child.pid ? processRef(child.pid) : undefined;
          const tree = child.pid ? descendants(child.pid) : [];
          signalProcesses(tree, "SIGTERM");
          child.kill("SIGTERM");
          // Whatever ignored SIGTERM gets SIGKILL — after the call has returned too, and at once if forge exits
          // first (the timer does not keep it alive). Only the same processes (a reused pid is left alone), and
          // the command's new children while it still runs.
          if (killScheduled) return;
          killScheduled = true;
          const known = self?.start !== undefined ? [self, ...tree] : tree;
          killAfter(known, KILL_GRACE_MS, () => (running() && child.pid ? [{ pid: child.pid }, ...descendants(child.pid)] : []));
        };
        const timer = setTimeout(() => stop("timeout"), timeout);
        const abort = () => stop("aborted");
        ctx.signal?.addEventListener("abort", abort, { once: true });
        const finish = (content: string, isError: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", abort);
          resolve({ content, isError });
        };
        const report = (code: number | null, signal: NodeJS.Signals | null, note = "") => {
          const secs = (((exitedAt ?? Date.now()) - started) / 1000).toFixed(1);
          const status =
            stopped === "timeout" ? `killed after ${secs}s (timeout ${timeout}ms)` : stopped === "aborted" ? `stopped after ${secs}s (the run was aborted)` : `exit code ${code ?? signal} in ${secs}s`;
          const body = out.text().trimEnd() || "(no output)";
          finish(`${shown}\n${status}${note}\n${body}`, stopped !== undefined || code !== 0);
        };
        child.on("error", (err) => finish(`failed to start ${command}: ${err.message}`, true));
        child.on("close", (code, signal) => report(code, signal));
        // 'close' waits for every holder of the output; a process the command left running in the
        // background may hold it for good. The command is done when it exits.
        child.on("exit", (code, signal) => {
          exitedAt = Date.now();
          setTimeout(() => {
            if (settled) return;
            // Stop collecting but keep reading (a closed pipe would kill that process at its next write),
            // without keeping forge alive for it.
            collecting = false;
            for (const stream of [child.stdout, child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
            report(code, signal, " (a process it started is still running and holds its output: not waited for)");
          }, DRAIN_MS).unref();
        });
      });
    },
  );
}
