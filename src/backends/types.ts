import type { Effort, Usage } from "../core/types.js";

/** Vendor agent CLIs agent-forge can dispatch work to. */
export type BackendId = "claude-code" | "codex" | "gemini";

export const BACKEND_IDS: readonly BackendId[] = ["claude-code", "codex", "gemini"];

/**
 * How much a CLI agent may change. Each backend maps this onto its vendor's
 * own permission system; forge's workspace-confined tools are not involved.
 *
 * - `read-only`: read and search; edits and state-changing commands are refused.
 * - `workspace-write`: may also edit files in the working directory.
 * - `full`: no vendor approvals or sandbox at all. Only for throwaway
 *   environments (containers, CI).
 */
export type AccessMode = "read-only" | "workspace-write" | "full";

export const ACCESS_MODES: readonly AccessMode[] = ["read-only", "workspace-write", "full"];

/** The more restrictive of two access modes. */
export function minAccess(a: AccessMode, b: AccessMode): AccessMode {
  return ACCESS_MODES.indexOf(a) <= ACCESS_MODES.indexOf(b) ? a : b;
}

export function isAccessMode(v: unknown): v is AccessMode {
  return typeof v === "string" && (ACCESS_MODES as readonly string[]).includes(v);
}

/** One headless run handed to a backend. */
export interface CliRunInput {
  /** Instructions (role, skills index, memory). May be empty. */
  system: string;
  /** The task, including any flattened conversation history. */
  prompt: string;
  /** Model for the CLI's `--model` flag; omitted = the CLI's own default. */
  model?: string;
  effort?: Effort;
  access: AccessMode;
  cwd: string;
  /** forge's tool bridge for this run, when the backend supports one (see CliToolBridge). */
  mcp?: CliToolBridge;
  /** Offer none of the CLI's own tools, where the CLI can switch them off (Claude Code). */
  noNativeTools?: boolean;
  /** Keep the CLI's session on disk so a later turn can resume it (chat). */
  persistSession?: boolean;
  /** Continue this CLI session instead of starting a new one; `prompt` is then only the new message. */
  resumeSession?: string;
}

/**
 * A local MCP server (Streamable HTTP on 127.0.0.1, bearer token) that serves
 * the agent's forge tools — skills, memory, delegate, workspace MCP tools —
 * for the length of one CLI run. The adapter registers it with its CLI.
 */
export interface CliToolBridge {
  /** MCP server name the CLI shows tools under, e.g. "forge" → `mcp__forge__load_skill` in Claude Code. */
  name: string;
  url: string;
  token: string;
  /** Private per-run directory (0700) for config files the CLI needs; removed after the run. */
  configDir: string;
}

export interface CliInvocation {
  args: string[];
  /** Written to the child's stdin, then stdin is closed. */
  stdin: string;
  /** Extra environment for the child (e.g. a bridge token read via an env var). */
  env?: Record<string, string>;
  /** Files to write (mode 0600) before starting, e.g. an MCP config inside `mcp.configDir`. */
  files?: { path: string; content: string }[];
}

export interface CliActivity {
  /** Tool or action name as the CLI reports it (e.g. `Bash`, `command_execution`). */
  tool: string;
  detail?: string;
}

export interface CliParserSink {
  text(delta: string): void;
  activity(a: CliActivity): void;
}

/** Outcome of one headless run, in forge's terms. */
export interface CliRunOutput {
  ok: boolean;
  /** The agent's final answer. */
  text: string;
  usage: Usage;
  /** Model the CLI reports having used, when it says. */
  model?: string;
  /** Cost reported by the CLI itself (list-price estimate), when it reports one. */
  costUsd?: number;
  /** Agent turns inside the CLI, when reported. */
  turns?: number;
  sessionId?: string;
  toolCalls: number;
  error?: string;
}

/** Incremental parser for one run's stdout (one JSON document per line). */
export interface CliStreamParser {
  line(line: string, sink: CliParserSink): void;
  /** Called once after the process exits. `stderrTail` is the end of stderr. */
  finish(exit: { code: number | null; stderrTail: string }): CliRunOutput;
}

/**
 * Everything vendor-specific about one agent CLI: how to call it headlessly
 * and how to read what it prints. No process handling lives here, so adapters
 * are pure and testable against recorded output.
 */
export interface CliBackend {
  readonly id: BackendId;
  /** Human name, e.g. "Claude Code". */
  readonly label: string;
  /** Executable looked up on PATH. */
  readonly command: string;
  /** Environment variable that overrides `command` (user-controlled, never read from the repository). */
  readonly commandEnv: string;
  /** Environment variable with extra arguments appended to every invocation. */
  readonly argsEnv: string;
  /** Env name prefixes forwarded to the CLI (its own vendor's settings and credentials). */
  readonly envPrefixes: readonly string[];
  /** Arguments that print the version and exit. */
  readonly versionArgs: readonly string[];
  /**
   * Arguments that make the CLI report, offline, whether it is logged in, and
   * how to read its answer (no model call, nothing secret is kept: only the
   * logged-in flag and the method's name). Absent: forge cannot tell.
   */
  readonly loginStatus?: { args: readonly string[]; parse: (stdout: string) => { loggedIn: boolean; method?: string } | undefined };
  /** How to install / log in, shown when the CLI is missing or unauthenticated. */
  readonly setupHint: string;
  /** How to authenticate the CLI, shown when a run fails for lack of a login. */
  readonly loginHint: string;
  /** True when an unprefixed model id plausibly belongs to this vendor. */
  acceptsModel(model: string): boolean;
  /**
   * The value the CLI gets for a reasoning-effort level; absent when the CLI has no effort
   * setting (nothing is sent). The invocation and the settings shown before a run both use it.
   */
  effortValue?(effort: Effort): string;
  /** About effort on this CLI: what decides which levels work, or why none is sent. */
  readonly effortNote?: string;
  /** Whether `invocation()` can register a CliToolBridge with this CLI. */
  readonly supportsToolBridge: boolean;
  /** The CLI can run with none of its own tools (`noNativeTools`; Claude Code `--tools ""`). */
  readonly supportsNoNativeTools?: boolean;
  /** Whether `invocation()` honours `persistSession` / `resumeSession`. */
  readonly supportsResume: boolean;
  invocation(input: CliRunInput): CliInvocation;
  createParser(): CliStreamParser;
}
