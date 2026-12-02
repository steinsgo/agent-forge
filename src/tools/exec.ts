import { spawn } from "node:child_process";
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

const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

/** Child environment without credentials: the model must not be able to print or exfiltrate them. */
export function scrubbedEnv(env: NodeJS.ProcessEnv, extra: string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV.test(k) || extra.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  return `${text.slice(0, head)}\n…[${text.length - max} chars omitted]…\n${text.slice(text.length - (max - head))}`;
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

      return await new Promise((resolve) => {
        const started = Date.now();
        let output = "";
        let killed = false;
        const child = spawn(command, args, { cwd, env: scrubbedEnv(process.env, opts.scrubEnv), shell: false, stdio: ["ignore", "pipe", "pipe"] });
        const onData = (chunk: Buffer) => {
          if (output.length < maxOutput * 4) output += chunk.toString("utf8");
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        const timer = setTimeout(() => {
          killed = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        }, timeout);
        const abort = () => {
          killed = true;
          child.kill("SIGTERM");
        };
        ctx.signal?.addEventListener("abort", abort, { once: true });
        child.on("error", (err) => {
          clearTimeout(timer);
          resolve({ content: `failed to start ${command}: ${err.message}`, isError: true });
        });
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", abort);
          const secs = ((Date.now() - started) / 1000).toFixed(1);
          const status = killed ? `killed after ${secs}s (timeout ${timeout}ms)` : `exit code ${code ?? signal} in ${secs}s`;
          const body = clip(output.trimEnd(), maxOutput) || "(no output)";
          resolve({ content: `$ ${[command, ...args].join(" ")}\n${status}\n${body}`, isError: killed || code !== 0 });
        });
      });
    },
  );
}
