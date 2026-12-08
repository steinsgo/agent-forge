import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliAgentEnv } from "../core/env.js";
import { errorMessage, ForgeError, ModelCallError, ValidationError } from "../core/errors.js";
import { newId } from "../core/ids.js";
import { text, type Message, type ModelRequest, type ModelResponse } from "../core/types.js";
import { getPricing, resolveModelAlias } from "../pricing/models.js";
import { effortTable, NO_EFFORT, type CompleteOptions, type ModelProvider, type ModelRoute } from "../providers/provider.js";
import { claudeCodeBackend } from "./claude-code.js";
import { codexBackend } from "./codex.js";
import { geminiBackend } from "./gemini.js";
import { runProcess } from "./process.js";
import { startMcpToolServer, type McpToolServer } from "../mcp/server.js";
import { renderCliPrompt, type SkillFile } from "./prompt.js";
import { BACKEND_IDS, isAccessMode, minAccess, type AccessMode, type BackendId, type CliActivity, type CliBackend } from "./types.js";

export const BACKENDS: Readonly<Record<BackendId, CliBackend>> = {
  "claude-code": claudeCodeBackend,
  codex: codexBackend,
  gemini: geminiBackend,
};

/** Default wall-clock limit for one CLI agent run. */
export const DEFAULT_CLI_TIMEOUT_MS = 30 * 60_000;

/** User-chosen extra variable names forwarded to agent CLIs (comma separated). */
export const ENV_PASSTHROUGH_VAR = "FORGE_CLI_ENV_PASSTHROUGH";

/** MCP server name forge's tools appear under inside a CLI (`mcp__forge__load_skill` in Claude Code). */
export const TOOL_BRIDGE_NAME = "forge";

/**
 * True when a CLI reports a call to forge's own tool bridge (Claude Code
 * `mcp__forge__remember`, Codex `mcp_tool_call` on server `forge`): the call
 * is already traced as a forge tool call, so counting it again would double it.
 */
export function isBridgedActivity(backend: BackendId, a: CliActivity): boolean {
  if (backend === "claude-code") return a.tool.startsWith(`mcp__${TOOL_BRIDGE_NAME}__`);
  if (backend === "codex") return a.tool === "mcp_tool_call" && (a.detail ?? "").startsWith(`${TOOL_BRIDGE_NAME}.`);
  return false;
}

/**
 * Built-in forge tools a CLI already has its own (better integrated) version
 * of: they are not offered over the bridge. Writes and commands in particular
 * stay under the CLI's access mode instead of a second permission system.
 */
export const CLI_NATIVE_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_files", "search_text", "write_file", "run_command"]);

/**
 * forge's read-only file tools: bridged after all when the CLI runs without its
 * own tools (`nativeTools: false`), so the agent can still read the workspace —
 * size-capped and confined to it. Writes and commands stay unavailable: no
 * forge permission path around the CLI's access mode.
 */
const READ_ONLY_FILE_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_files", "search_text"]);

/** What a model id handed to a CLI may look like; in particular it cannot start with "-". */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

export function isBackendId(v: unknown): v is BackendId {
  return typeof v === "string" && (BACKEND_IDS as readonly string[]).includes(v);
}

/**
 * Parse a backend-qualified model: `codex`, `codex:gpt-5.2-codex`,
 * `claude-code:sonnet`. Returns undefined for plain model ids.
 */
export function parseBackendModel(model: string): { backend: BackendId; model?: string } | undefined {
  const colon = model.indexOf(":");
  const head = colon < 0 ? model : model.slice(0, colon);
  if (!isBackendId(head)) return undefined;
  const rest = colon < 0 ? "" : model.slice(colon + 1).trim();
  return rest ? { backend: head, model: rest } : { backend: head };
}

export interface CliAgentActivity extends CliActivity {
  backend: BackendId;
  /** From the request's metadata, so the activity can be filed under its run. */
  agent?: string;
  runId?: string;
  traceId?: string;
}

export interface CliAgentProviderOptions {
  backend: CliBackend;
  /** Working directory the CLI agent runs in (the workspace root). */
  cwd: string;
  /**
   * The most a CLI agent may do (default "read-only"). A request can lower it
   * through `metadata.access`, never raise it.
   */
  access?: AccessMode;
  /** Environment to derive the child's environment from (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Executable override; wins over the backend's command and its env override. */
  command?: string;
  /** Arguments placed before the backend's own (wrappers, tests). */
  commandArgs?: string[];
  /** Kill the CLI after this long (default 30 minutes). */
  timeoutMs?: number;
  /** Workspace skills, so instructions that mention one can point at its file. */
  skills?: () => readonly SkillFile[];
  /** Tool calls the CLI agent makes, for live progress and traces. */
  onActivity?: (a: CliAgentActivity) => void;
  /** One-off warnings worth showing the user. (A model without a price is reported by the runtime.) */
  onNotice?: (message: string) => void;
  /**
   * Offer the agent's forge tools (skills, memory, delegate, workspace MCP
   * tools…) to the CLI through a per-run local MCP server (default true, for
   * backends that support it). See docs/BACKENDS.md.
   */
  toolBridge?: boolean;
  /**
   * Continue the CLI's own session across turns of one conversation (same
   * trace and agent) instead of replaying the transcript — `forge chat` turns
   * this on. Sessions are then kept on disk by the CLI. Backends without
   * resume support replay as before.
   */
  resumeSessions?: boolean;
}

/** Fingerprint of a conversation, to tell whether a request continues the one a session holds. */
function fingerprint(messages: readonly Message[]): string {
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

/**
 * A vendor agent CLI as a ModelProvider. One "model call" is a whole headless
 * agent run: the CLI plans, uses its own tools and returns a final answer, so
 * forge's tool loop sees a single end_turn response. That keeps every
 * orchestration pattern (pipeline, parallel, delegate, workflows), the ledger,
 * budgets and traces working unchanged across vendors.
 */
export class CliAgentProvider implements ModelProvider {
  readonly name: string;
  readonly backend: CliBackend;
  private readonly opts: CliAgentProviderOptions;
  /** `traceId:agent` → the CLI session holding that conversation, and the conversation it holds. */
  private readonly sessions = new Map<string, { sessionId: string; holds: string; busy?: boolean }>();

  constructor(opts: CliAgentProviderOptions) {
    this.opts = opts;
    this.backend = opts.backend;
    this.name = opts.backend.id;
  }

  /** The `--model` value for a request model, or undefined for the CLI's default. */
  resolveModel(requested: string): string | undefined {
    const parsed = parseBackendModel(requested);
    // An unqualified id from another vendor (e.g. the workspace default
    // claude-opus-5-5 reaching Codex) must not be forced onto this CLI.
    const model = parsed ? (parsed.backend === this.backend.id ? parsed.model : undefined) : this.backend.acceptsModel(requested) ? requested : undefined;
    // Model ids come from agent definitions (repository content) and end up on
    // the CLI's command line: one shaped like a flag (`gemini:--yolo`) must
    // never be read as one and lift the access the user granted.
    if (model !== undefined && !MODEL_ID_RE.test(model)) {
      throw new ValidationError(`invalid model id "${model}" for ${this.backend.label}: use letters, digits and . _ : / @ [ ] - (not starting with "-")`);
    }
    return model;
  }

  /** How this CLI would run `model`: the `--model` it gets (or its default) and each effort level's value. */
  describeModel(model: string): ModelRoute {
    const { backend } = this;
    let cliModel: string | undefined;
    let rejects: string | undefined;
    try {
      cliModel = this.resolveModel(model);
    } catch (err) {
      rejects = errorMessage(err);
    }
    const parsed = parseBackendModel(model);
    // A plain id of another vendor (claude-opus-5-5 reaching Codex) is not passed on: the CLI would run its own default.
    if (!rejects && cliModel === undefined && !parsed) rejects = `${backend.label} does not take ${model}: it would run its own default model instead`;
    // Written for this CLI on purpose (codex:claude-…): passed on, but probably a mistake.
    const warning = !rejects && parsed?.model && !backend.acceptsModel(parsed.model) ? `${backend.label} usually runs other models: check that it can run ${parsed.model}` : undefined;
    const effortValue = backend.effortValue;
    return {
      backend: backend.id,
      label: backend.label,
      ...(cliModel !== undefined ? { model: cliModel } : {}),
      known: cliModel !== undefined && getPricing(resolveModelAlias(cliModel)) !== undefined,
      ...(rejects ? { rejects } : {}),
      ...(warning ? { warning } : {}),
      efforts: effortValue ? effortTable((e) => effortValue(e)) : NO_EFFORT,
      ...(backend.effortNote ? { effortNote: backend.effortNote } : {}),
    };
  }

  async complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    const { backend } = this;
    const model = this.resolveModel(req.model);
    const ceiling = this.opts.access ?? "read-only";
    const requested = req.metadata?.["access"];
    // Calls not made on behalf of an agent (memory extraction, context
    // summaries) only need to read: their prompt is a transcript, which can
    // carry injected text, so they never run at the user's full ceiling.
    const base = req.metadata?.["agent"] ? ceiling : minAccess(ceiling, "read-only");
    const access = isAccessMode(requested) ? minAccess(base, requested) : base;

    // Resume only when this request is exactly the conversation the session
    // holds plus one new user message; anything else (compaction, edits,
    // another conversation) replays the transcript into a fresh session.
    const traceId = req.metadata?.["traceId"];
    const agentName = req.metadata?.["agent"];
    const key = this.opts.resumeSessions && backend.supportsResume && traceId && agentName ? `${traceId}:${agentName}` : undefined;
    const prior = key ? this.sessions.get(key) : undefined;
    const last = req.messages[req.messages.length - 1];
    // A session already continuing in another (concurrent) turn is not shared:
    // that turn would add its exchange to the session behind this one's back.
    const resume = prior && !prior.busy && last?.role === "user" && fingerprint(req.messages.slice(0, -1)) === prior.holds ? prior.sessionId : undefined;
    if (prior && resume) prior.busy = true;
    const session = key ? { key, ...(resume ? { resume } : {}) } : undefined;

    const noNative = req.metadata?.["nativeTools"] === "none" && backend.supportsNoNativeTools === true;
    const bridged = (req.tools ?? []).filter((t) => !CLI_NATIVE_TOOLS.has(t.name) || (noNative && READ_ONLY_FILE_TOOLS.has(t.name)));
    const callTool = opts?.callTool;
    const useBridge = this.opts.toolBridge !== false && backend.supportsToolBridge && bridged.length > 0 && callTool !== undefined;
    let bridge: McpToolServer | undefined;
    let configDir: string | undefined;
    // Bridged calls end with this run: a call still going when the CLI exits
    // (e.g. a delegated worker) is aborted, then briefly awaited.
    const calls = new AbortController();
    const callSignal = req.signal ? AbortSignal.any([req.signal, calls.signal]) : calls.signal;
    try {
      if (useBridge) {
        bridge = await startMcpToolServer({
          tools: bridged,
          call: (name, input) => callTool(name, input, callSignal),
          name: "agent-forge",
          instructions: "Tools of the agent-forge workspace that started this run: skills, memory, delegation to other agents and workspace MCP servers.",
        });
        configDir = await mkdtemp(join(tmpdir(), "forge-bridge-"));
      }
      return await this.run(req, opts, model, access, bridge && configDir ? { bridge, configDir, tools: bridged.map((t) => t.name) } : undefined, session, noNative);
    } catch (err) {
      // A failed turn leaves the session in an unknown state: the next turn replays.
      if (key) this.sessions.delete(key);
      throw err;
    } finally {
      calls.abort(new Error(`the ${backend.label} run ended`));
      await bridge?.close();
      if (configDir) await rm(configDir, { recursive: true, force: true });
    }
  }

  private async run(
    req: ModelRequest,
    opts: CompleteOptions | undefined,
    model: string | undefined,
    access: AccessMode,
    bridge: { bridge: McpToolServer; configDir: string; tools: string[] } | undefined,
    session?: { key: string; resume?: string },
    noNative = false,
  ): Promise<ModelResponse> {
    const { backend } = this;
    const env = this.opts.env ?? process.env;
    // A resumed session already holds the conversation: send only the new message.
    const newest = req.messages.slice(-1);
    const prompt = renderCliPrompt(session?.resume ? { ...req, messages: newest } : req, {
      label: backend.label,
      ...(this.opts.skills ? { skills: this.opts.skills() } : {}),
      ...(bridge ? { bridged: { server: TOOL_BRIDGE_NAME, tools: bridge.tools } } : {}),
      ...(noNative ? { nativeTools: false as const } : {}),
    });
    const invocation = backend.invocation({
      system: prompt.system,
      prompt: prompt.prompt,
      access,
      cwd: this.opts.cwd,
      ...(model ? { model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(noNative ? { noNativeTools: true } : {}),
      ...(bridge ? { mcp: { name: TOOL_BRIDGE_NAME, url: bridge.bridge.url, token: bridge.bridge.token, configDir: bridge.configDir } } : {}),
      ...(session ? { persistSession: true } : {}),
      ...(session?.resume ? { resumeSession: session.resume } : {}),
    });
    for (const f of invocation.files ?? []) await writeFile(f.path, f.content, { mode: 0o600 });
    const extraArgs = (env[backend.argsEnv] ?? "").split(/\s+/).filter(Boolean);
    const command = this.opts.command ?? env[backend.commandEnv] ?? backend.command;
    const passthrough = (env[ENV_PASSTHROUGH_VAR] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

    const parser = backend.createParser();
    const who: { agent?: string; runId?: string; traceId?: string } = {};
    for (const key of ["agent", "runId", "traceId"] as const) {
      const v = req.metadata?.[key];
      if (v) who[key] = v;
    }
    const sink = {
      text: (delta: string) => opts?.onText?.(delta),
      activity: (a: CliActivity) => this.opts.onActivity?.({ ...a, backend: backend.id, ...who }),
    };

    const started = Date.now();
    const proc = await runProcess({
      command,
      args: [...(this.opts.commandArgs ?? []), ...invocation.args, ...extraArgs],
      cwd: this.opts.cwd,
      env: { ...cliAgentEnv(env, backend.envPrefixes, passthrough), ...invocation.env },
      stdin: invocation.stdin,
      timeoutMs: this.opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
      ...(req.signal ? { signal: req.signal } : {}),
      onLine: (line) => parser.line(line, sink),
    });
    const latencyMs = Date.now() - started;

    if (proc.spawnError) {
      const missing = proc.spawnError.code === "ENOENT";
      throw new ForgeError(
        missing ? "backend_missing" : "backend_failed",
        missing
          ? `${backend.label} is not installed or not on PATH (looked for "${command}"): ${backend.setupHint}. Set ${backend.commandEnv} to use another path.`
          : `${backend.label} could not be started: ${proc.spawnError.message}`,
        { cause: proc.spawnError },
      );
    }
    // Whatever the CLI reported before failing (an error result with usage,
    // completed turns before a timeout) is still spent: fail with it attached so
    // the runtime books it in the ledger, budgets and the run's totals.
    const out = parser.finish({ code: proc.code, stderrTail: proc.stderrTail });
    const responseModel = `${backend.id}:${out.model ?? model ?? "default"}`;
    const spent = out.usage.inputTokens + out.usage.outputTokens + out.usage.cacheReadTokens + out.usage.cacheWriteTokens > 0 || (out.costUsd ?? 0) > 0
      ? { model: responseModel, usage: out.usage, latencyMs, ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}) }
      : undefined;
    const fail = (code: string, message: string): never => {
      throw spent ? new ModelCallError(code, message, spent) : new ForgeError(code, message);
    };
    if (proc.aborted) fail("aborted", `${backend.label} run was aborted`);
    if (proc.timedOut) fail("backend_timeout", `${backend.label} did not finish within ${Math.round((this.opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS) / 1000)}s and was stopped`);
    if (!out.ok) {
      // A temporary failure on the API's side gets its own code: callers (workflows, the dashboard)
      // can tell it apart and offer to run just this step again.
      const transient = transientFailure(out.error ?? "");
      if (transient) fail("backend_transient", `${backend.label} failed: ${out.error} — a temporary error on the model API's side (${transient}); running the step again usually works`);
      const hint = /auth|login|credential|api[ _-]?key|unauthorized|401/i.test(out.error ?? "") ? ` — ${backend.loginHint}` : "";
      fail("backend_failed", `${backend.label} failed: ${out.error ?? "unknown error"}${hint}`);
    }
    // No cost reported and no price known: the runtime reports the model once (for every provider).
    const content = out.text ? [text(out.text)] : [];
    if (session && out.sessionId) {
      this.sessions.set(session.key, { sessionId: out.sessionId, holds: fingerprint([...req.messages, { role: "assistant", content }]) });
    }
    return {
      id: out.sessionId ?? newId("cli"),
      model: responseModel,
      // An empty text block would make the conversation invalid for API-backed agents later in a handoff.
      content,
      stopReason: "end_turn",
      usage: out.usage,
      latencyMs,
      ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
      ...(out.model ? { reportedModel: out.model } : {}),
      // What the CLI got for the level (the same mapping the invocation used), or null: this CLI has no effort setting.
      ...(req.effort ? { effortSent: backend.effortValue ? backend.effortValue(req.effort) : null } : {}),
    };
  }
}

/**
 * Failures on the model API's side that an agent CLI reports and that usually go away when the
 * step runs again: a broken-off response stream (Claude Code: "The response stream was malformed
 * and no response was produced"), overload, a 5xx, a dropped connection, a rate limit. A usage or
 * quota limit, a login or permission problem is not one of them: those last until something changes.
 * Returns a short reason, or undefined.
 */
export function transientFailure(error: string): string | undefined {
  if (/usage limit|limit reached|hit your .{0,24}limit|quota|credit balance|billing|api[ _-]?key|unauthori[sz]ed|\b40[13]\b|forbidden|permission|not logged in|log ?in/i.test(error)) return undefined;
  if (/response stream (?:was )?malformed|stream (?:ended|closed|was cut off) (?:unexpectedly|early)|incomplete (?:response|stream)|no response was produced/i.test(error)) return "the response stream broke off";
  if (/overloaded|\b529\b/i.test(error)) return "the API was overloaded";
  if (/\b50[0234]\b|internal server error|bad gateway|service unavailable|gateway time-?out/i.test(error)) return "the API had a server error";
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|connection (?:error|reset|closed|refused)|network error|fetch failed|request timed out/i.test(error)) return "the connection to the API failed";
  if (/\b429\b|rate[ _-]?limit/i.test(error)) return "the API rate-limited the request";
  return undefined;
}

/**
 * Routes each request by its model id: `claude-code[:model]`, `codex[:model]`
 * and `gemini[:model]` go to that agent CLI, everything else to the default
 * provider. This is what lets one workflow mix vendors per agent.
 */
export class RouterProvider implements ModelProvider {
  readonly name: string;
  readonly fallback: ModelProvider;
  private readonly make: (id: BackendId) => ModelProvider;
  private readonly cache = new Map<string, ModelProvider>();
  private readonly apis: Readonly<Record<string, () => ModelProvider>>;

  /**
   * `apis` maps further model-id prefixes to providers, e.g.
   * `{ openai: () => new OpenAICompatibleProvider(…) }` for `openai:gpt-5.4`.
   */
  constructor(fallback: ModelProvider, make: (id: BackendId) => ModelProvider, apis: Record<string, () => ModelProvider> = {}) {
    this.fallback = fallback;
    this.name = fallback.name;
    this.make = make;
    this.apis = apis;
  }

  /** The provider that would serve `model`. */
  route(model: string): ModelProvider {
    const colon = model.indexOf(":");
    const head = colon > 0 ? model.slice(0, colon) : "";
    if (head && Object.hasOwn(this.apis, head)) {
      const key = `api:${head}`;
      let p = this.cache.get(key);
      if (!p) {
        p = (this.apis[head] as () => ModelProvider)();
        this.cache.set(key, p);
      }
      return p;
    }
    const parsed = parseBackendModel(model);
    if (!parsed) return this.fallback;
    // The default provider may itself be this backend (--provider codex).
    if (this.fallback instanceof CliAgentProvider && this.fallback.backend.id === parsed.backend) return this.fallback;
    let p = this.cache.get(parsed.backend);
    if (!p) {
      p = this.make(parsed.backend);
      this.cache.set(parsed.backend, p);
    }
    return p;
  }

  complete(req: ModelRequest, opts?: CompleteOptions): Promise<ModelResponse> {
    return this.route(req.model).complete(req, opts);
  }

  describeModel(model: string): ModelRoute | undefined {
    return this.route(model).describeModel?.(model);
  }

  async countTokens(req: Omit<ModelRequest, "maxTokens">): Promise<number> {
    const p = this.route(req.model);
    if (!p.countTokens) throw new ForgeError("unsupported", `${p.name} cannot count tokens`);
    return p.countTokens(req);
  }
}
