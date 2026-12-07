import { createInterface } from "node:readline";
import { describeFileError } from "../storage/workspace.js";
import type { ApprovalRequest } from "../agents/approval.js";
import { isSecretEnv } from "../core/env.js";
import type { EventBus } from "../core/events.js";
import { isHttpServer, type McpServerConfig } from "../mcp/index.js";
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

  private asking: Promise<unknown> = Promise.resolve();

  /**
   * Ask a question: questions are answered strictly one at a time, in order
   * (each prompt appears only after the previous answer), whoever asks them.
   * With `discardTypeAhead`, lines typed before this prompt appeared are
   * dropped (reported through `onDiscard`) so they cannot answer it.
   */
  ask(prompt: string, opts: { discardTypeAhead?: boolean; onDiscard?: (n: number) => void; before?: () => void } = {}): Promise<string | null> {
    const answer = this.asking.then(() => {
      // Details for this question are printed only when it is this question's turn.
      opts.before?.();
      if (opts.discardTypeAhead) {
        const n = this.discardQueued();
        if (n > 0) opts.onDiscard?.(n);
      }
      return this.next(prompt);
    });
    this.asking = answer.catch(() => undefined);
    return answer;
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
  return async (req: ApprovalRequest): Promise<boolean> => {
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
    const answer = await o.reader.ask(`Allow ${req.agent} to run ${what}? [y/N] `, askOpts(o));
    return isYes(answer);
  };
}

const askOpts = (o: ApprovalCliOptions) => ({
  discardTypeAhead: Boolean(o.discardTypeAhead),
  onDiscard: (n: number) => o.err(`(ignored ${n} line(s) typed before the prompt)`),
});
const isYes = (answer: string | null) => ["y", "yes"].includes((answer ?? "").trim().toLowerCase());

/** Environment variables that change what a program loads or runs. */
const RISKY_ENV = /^(NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_.*|PATH|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|BASH_ENV|ENV|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GIT_SSH_COMMAND|SHELLOPTS)$/i;

/**
 * Everything an MCP server entry will run, untruncated: command, each argument,
 * working directory and every env entry as written (`${VAR}` templates), with
 * entries that inject code or pass your credentials flagged.
 */
export function describeMcpServers(servers: McpServerConfig[], defaultCwd = process.cwd()): string {
  const lines: string[] = [];
  const mark = (flags: string[]) => (flags.length ? `   ⚠ ${flags.join("; ")}` : "");
  for (const s of servers) {
    lines.push(`  ${quoted(s.name)}`);
    if (isHttpServer(s)) {
      // Nothing runs locally, but every tool call goes to this URL with these headers.
      lines.push(`    url:     ${quoted(s.url)}   (remote server: tool calls and their arguments are sent there)`);
      for (const [k, v] of Object.entries(s.headers ?? {})) lines.push(`    header:  ${quoted(k)}: ${quoted(v)}${mark(passedSecrets(v))}`);
      continue;
    }
    lines.push(`    command: ${quoted(s.command)}${mark(passedSecrets(s.command))}`);
    if (s.args?.length) lines.push(`    args:    ${s.args.map(quoted).join(" ")}${mark(s.args.flatMap(passedSecrets))}`);
    lines.push(`    cwd:     ${s.cwd !== undefined ? quoted(s.cwd) : `${quoted(defaultCwd)} (current directory)`}`);
    for (const [k, v] of Object.entries(s.env ?? {})) {
      const flags = RISKY_ENV.test(k) ? ["changes what the program loads"] : [];
      lines.push(`    env:     ${quoted(k)}=${quoted(v)}${mark([...flags, ...passedSecrets(v)])}`);
    }
  }
  return lines.join("\n");
}

/** Control and bidi characters a terminal would act on instead of showing (escape sequences, RTL overrides). */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A string as an inert, quoted literal: what you see is exactly what will run. */
/** Text from someone else (a plugin, a marketplace) made safe for a terminal: control and bidi characters escaped. */
export function terminalSafe(s: string): string {
  return s.replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** terminalSafe for text of several lines: each line escaped, the line breaks kept. */
export function terminalSafeLines(s: string): string {
  return s.split("\n").map(terminalSafe).join("\n");
}

export function quoted(s: string): string {
  return JSON.stringify(s).replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** `${VAR}` references that would hand one of your credentials to the server. */
function passedSecrets(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1] as string;
    if (isSecretEnv(name, process.env[name])) out.push(`passes your ${name}`);
  }
  return out;
}

/**
 * Asks before MCP servers from a config that is not trusted yet are started
 * (a repository's .mcp.json runs commands). --yes trusts it; without a
 * terminal the servers stay off. Shows `${VAR}` templates, never expanded values.
 */
export function cliMcpTruster(o: ApprovalCliOptions): (info: { file: string; servers: McpServerConfig[] }) => Promise<boolean> {
  return async ({ file, servers }) => {
    const list = describeMcpServers(servers);
    if (o.yes) {
      o.err(`trusting MCP config ${file} (--yes):\n${list}`);
      return true;
    }
    if (!o.reader) {
      o.err(`MCP servers from ${file} were not started: the config is not trusted yet (review it, then run \`forge mcp trust\`, or pass --yes)`);
      return false;
    }
    const before = () => o.err(`${file} starts these MCP servers (local commands):\n${list}`);
    return isYes(await o.reader.ask("Trust this config and start them? [y/N] ", { ...askOpts(o), before }));
  };
}

/** What `printWorkspaceWarnings` and `printWarnings` need of a Forge (kept structural: no import cycle). */
interface WarningSource {
  readonly paths?: { readonly root: string };
  readonly definitionErrors: readonly { file: string; message: string }[];
  readonly pricingErrors: readonly string[];
  readonly bus: EventBus;
}

/** Problems found when the workspace was opened: agent definitions that did not load, `.forge/pricing.json` errors. */
export function printWorkspaceWarnings(forge: WarningSource, err: (line: string) => void): void {
  for (const e of forge.definitionErrors) {
    const d = forge.paths ? describeFileError(forge.paths.root, e.file, e.message) : e;
    err(`warning: ${d.file}: ${d.message}`);
  }
  for (const e of forge.pricingErrors) err(`warning: ${e}`);
}

/**
 * Prints warn-level log events (a model without a price, a skill that could not
 * be preloaded, …) to stderr, each message once — also across several Forges
 * when they share `seen`. Returns the unsubscribe function.
 */
export function printWarnings(forge: WarningSource, err: (line: string) => void, seen: Set<string> = new Set()): () => void {
  return forge.bus.on("log", (e) => {
    if (e.level !== "warn" || seen.has(e.message)) return;
    seen.add(e.message);
    err(`warning: ${e.message}`);
  });
}
