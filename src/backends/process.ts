import { spawn } from "node:child_process";
import { descendants, killAfter, processRef, signalProcesses } from "../core/process-tree.js";
import { createInterface } from "node:readline";

export interface ProcessRequest {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
}

export interface ProcessResult {
  code: number | null;
  /** End of stderr (bounded), for error messages. */
  stderrTail: string;
  timedOut: boolean;
  aborted: boolean;
  /** Set when the process could not be started at all (e.g. ENOENT). */
  spawnError?: NodeJS.ErrnoException;
}

const STDERR_TAIL_BYTES = 8_192;
/** Grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 3_000;
/**
 * After the CLI exits, how long to wait for its stdout/stderr to close. A
 * process it started (an MCP server, a shell) can inherit them and keep them
 * open long after; the run is over when the CLI is.
 */
const DRAIN_MS = 2_000;

export { descendantPids } from "../core/process-tree.js";

/**
 * Run a command without a shell, feed it stdin, stream stdout line by line and
 * always resolve (never reject): callers turn the outcome into their own error.
 * On timeout or abort the child and everything it started get SIGTERM, then
 * SIGKILL after a grace period. The result settles once the child has exited
 * and its output drained (or DRAIN_MS later, if something else holds stdio).
 */
export function runProcess(req: ProcessRequest): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stderrTail = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killScheduled = false;
    let timeout: NodeJS.Timeout | undefined;

    if (req.signal?.aborted) {
      resolve({ code: null, stderrTail: "", timedOut: false, aborted: true });
      return;
    }

    const child = spawn(req.command, req.args, { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });

    const running = (): boolean => child.exitCode === null && child.signalCode === null;
    const kill = (): void => {
      if (!running()) return;
      // Descendants first (they are found through the child), then the child.
      const self = child.pid ? processRef(child.pid) : undefined;
      const tree = child.pid ? descendants(child.pid) : [];
      signalProcesses(tree, "SIGTERM");
      child.kill("SIGTERM");
      // SIGKILL for whatever ignored SIGTERM, even after the result settled, and at once if forge exits first
      // (the timer does not keep it alive); only the same processes (a reused pid is left alone) and, while
      // the CLI still runs, its new children.
      if (killScheduled) return;
      killScheduled = true;
      const known = self?.start !== undefined ? [self, ...tree] : tree;
      killAfter(known, KILL_GRACE_MS, () => (running() && child.pid ? [{ pid: child.pid }, ...descendants(child.pid)] : []));
    };
    // A CLI that already exited (its output still draining) was neither aborted nor timed out.
    const onAbort = (): void => {
      if (!running()) return;
      aborted = true;
      kill();
    };
    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      req.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    req.signal?.addEventListener("abort", onAbort, { once: true });
    if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
      timeout = setTimeout(() => {
        if (!running()) return;
        timedOut = true;
        kill();
      }, req.timeoutMs);
      timeout.unref();
    }

    child.on("error", (err: NodeJS.ErrnoException) => finish({ code: null, stderrTail, timedOut, aborted, spawnError: err }));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      try {
        req.onLine?.(line);
      } catch {
        // A parser bug must not leave the child running unobserved.
      }
    });

    // 'close' fires after stdio has drained, so every line has been delivered.
    let exitCode: number | null = null;
    let linesDone = false;
    let closed = false;
    const maybeFinish = (): void => {
      if (closed && linesDone) finish({ code: exitCode, stderrTail, timedOut, aborted });
    };
    lines.on("close", () => {
      linesDone = true;
      maybeFinish();
    });
    child.on("close", (code) => {
      exitCode = code;
      closed = true;
      maybeFinish();
    });
    // 'close' waits for every holder of the child's stdio; don't wait on processes it left behind.
    child.on("exit", (code) => {
      setTimeout(() => {
        if (settled) return;
        exitCode ??= code;
        child.stdout.destroy();
        child.stderr.destroy();
        lines.close();
        finish({ code: exitCode, stderrTail, timedOut, aborted });
      }, DRAIN_MS).unref();
    });

    // The child may exit before reading stdin (bad flag, missing login): ignore EPIPE.
    child.stdin.on("error", () => undefined);
    child.stdin.end(req.stdin ?? "");
  });
}
