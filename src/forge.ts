import { existsSync, realpathSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { AgentSpec } from "./agents/agent.js";
import { approvalHooks, type ApprovalRequest } from "./agents/approval.js";
import { BACKENDS, CliAgentProvider, isBackendId, isBridgedActivity, RouterProvider, type AccessMode, type BackendId } from "./backends/index.js";
import { loadAgentDefinitions, type AgentDefinition } from "./agents/definitions.js";
import { projectInstructionsPlugin } from "./agents/project-instructions.js";
import { AgentRuntime, type RunOptions, type RunResult } from "./agents/runtime.js";
import { BudgetGuard, CostLedger, loadBudgetPolicy, type BudgetPolicy } from "./budget/index.js";
import { presetContextPolicy } from "./context/index.js";
import { ValidationError } from "./core/errors.js";
import { EventBus } from "./core/events.js";
import { newId } from "./core/ids.js";
import type { AgentPlugin, ContextPolicy, RunnerHooks } from "./core/plugin.js";
import type { Tool } from "./core/tool.js";
import { FileMemoryStore, memoryPlugin } from "./memory/index.js";
import { fileMcpTrustStore, mcpConfigDigest, McpManager, mcpPlugin, parseMcpConfigText, type McpServerConfig, type McpTrustStore } from "./mcp/index.js";
import { delegateTool } from "./orchestration/patterns.js";
import { TraceMeter } from "./orchestration/meter.js";
import { AnthropicProvider, hasAnthropicCredentials } from "./providers/anthropic.js";
import type { ModelProvider, ModelRoute } from "./providers/provider.js";
import { EchoProvider } from "./providers/scripted.js";
import { loadPricingFile } from "./pricing/file.js";
import { clearWorkspacePricing, setWorkspacePricing } from "./pricing/models.js";
import { OpenAICompatibleProvider, openAIOptionsFromEnv, type OpenAICompatibleOptions } from "./providers/openai-compatible.js";
import { openWorkspaceSkills, SkillRegistry, skillsPlugin, type SkillsPluginOptions } from "./skills/index.js";
import { ensureWorkspace, findWorkspaceRoot, workspacePaths, type WorkspacePaths } from "./storage/workspace.js";
import { execTool } from "./tools/exec.js";
import { fsTools } from "./tools/fs.js";
import { repoMapTool } from "./tools/repomap.js";
import { TraceRecorder } from "./tracing/recorder.js";
import type { Effort, Usage } from "./core/types.js";

export type ContextPreset = "off" | "light" | "balanced" | "aggressive" | "server";

export interface ForgeOptions {
  /** Workspace root (default: nearest directory with .forge/, else cwd). */
  root?: string;
  /**
   * The OpenAI-compatible API for `provider: "openai"` and `openai:<model>` ids
   * (OpenAI, Ollama, vLLM, LM Studio, OpenRouter …). Default: from `cliEnv`
   * (or the process environment), see openAIOptionsFromEnv.
   */
  openai?: OpenAICompatibleOptions;
  /**
   * Default model backend. "claude-code", "codex" and "gemini" run agents
   * through that vendor's CLI (its own login, no API key needed). Whatever the
   * default, an agent whose model is `claude-code[:model]`, `codex[:model]` or
   * `gemini[:model]` is routed to that CLI. Default: Anthropic when
   * credentials exist, else error on run.
   */
  provider?: ModelProvider | "anthropic" | "echo" | "openai" | BackendId;
  defaultModel?: string;
  /**
   * The most a vendor CLI agent may do in the workspace: "read-only" (default),
   * "workspace-write" or "full" (no sandbox, no approval prompts). An agent
   * definition's `access` can lower this, never raise it.
   */
  cliAccess?: AccessMode;
  /** Stop a vendor CLI run after this long (default 30 minutes). */
  cliTimeoutMs?: number;
  /** Environment vendor CLIs are started from (default process.env; filtered per vendor). */
  cliEnv?: NodeJS.ProcessEnv;
  /**
   * Offer agents' forge tools (skills, memory, delegate, workspace MCP tools)
   * to vendor CLIs over a per-run local MCP server (default true; Claude Code
   * and Codex). See docs/BACKENDS.md.
   */
  cliToolBridge?: boolean;
  /**
   * Continue a vendor CLI's own session across turns of one conversation (same
   * trace and agent) instead of replaying the transcript; `forge chat` sets it.
   * Claude Code only for now; the CLI then keeps the sessions on disk.
   */
  cliResumeSessions?: boolean;
  /** Context policy preset or custom policy (default "balanced"). */
  context?: ContextPreset | ContextPolicy;
  /** Budget policy; default loads .forge/budgets.json. `false` disables budgets. */
  budgets?: BudgetPolicy | false;
  /**
   * Share another Forge's budget guard (same workspace, same process) instead of
   * creating one: spend on either counts against the same limits. The dashboard
   * passes its own to the eval runs it starts. Wins over `budgets`.
   */
  budgetGuard?: BudgetGuard;
  /** Where agents read and write memories (default `.forge/memory`); evals point it at a scratch copy. */
  memoryDir?: string;
  /**
   * false: agents built from definitions get no skills (no index in the
   * prompt, no load_skill), e.g. to measure what skills add (`forge eval run --skills on,off`).
   * "preload": agents with skills also get the skill that clearly matches the
   * task preloaded, as if their definitions said `preloadSkills: auto`.
   */
  skills?: boolean | "preload";
  /** Include the skills bundled with agent-forge (default true). */
  bundledSkills?: boolean;
  /** Include ~/.forge/skills (default true). */
  userSkills?: boolean;
  /** Persist traces, run index and ledger under .forge/ (default true). */
  record?: boolean;
  hooks?: RunnerHooks;
  bus?: EventBus;
  /**
   * Decides side-effecting built-in tools (write_file, run_command). Default:
   * deny — an agent definition listing these tools cannot act without an
   * explicit approver (the CLI asks interactively or honours --yes).
   */
  approve?: (req: ApprovalRequest) => boolean | Promise<boolean>;
  /**
   * Asked before MCP servers from a config that is not trusted yet are spawned
   * (a repository's .mcp.json is code). `servers` are the parsed entries with
   * `${VAR}` unexpanded, for display. true = start them and remember the
   * approval for this exact content. Without it, untrusted configs never start.
   */
  trustMcp?: (info: { file: string; servers: McpServerConfig[] }) => boolean | Promise<boolean>;
  /** Where MCP trust decisions live (default: ~/.config/agent-forge/trusted-mcp.json); false skips the check. */
  mcpTrust?: McpTrustStore | false;
}

/** Built-in tools with side effects; always gated by ForgeOptions.approve. */
export const GATED_TOOLS = ["write_file", "run_command"];

export interface ForgeRunResult extends RunResult {
  /** Cost and usage of the whole trace (sub-agents included). */
  totalCostUsd: number;
  totalUsage: Usage;
  modelCalls: number;
  /** How many of those calls an offline provider made up (scripted, echo), and their cost: simulated, not spent. */
  simulatedCalls?: number;
  simulatedCostUsd?: number;
}

/**
 * One-stop wiring of a workspace: event bus, recorder, ledger, budgets, skills,
 * memory, context policy, runtime and agent definitions from `.forge/agents`.
 */
export class Forge {
  readonly agents = new Map<string, AgentDefinition>();
  readonly definitionErrors: { file: string; message: string }[] = [];
  /** Problems in .forge/pricing.json (its valid entries are still used). */
  readonly pricingErrors: string[] = [];
  private pricingToken: number | undefined;
  private unwatchBudget: (() => void) | undefined;
  private releaseRecording: (() => void) | undefined;
  private closed = false;
  /** Agents get no skills (ForgeOptions.skills === false). */
  private skillsMode: "on" | "off" | "preload" = "on";
  /** MCP servers from .forge/mcp.json (or .mcp.json); started on first use. */
  mcpServers: McpServerConfig[] = [];
  mcpWarnings: string[] = [];
  /** The MCP config file in use (.forge/mcp.json or .mcp.json), if any. */
  mcpConfigFile: string | undefined;
  /** sha256 of the config text that was parsed (what trust decisions refer to). */
  mcpConfigDigest: string | undefined;
  /** The same servers with `${VAR}` references unexpanded: safe to show for review. */
  mcpServerTemplates: McpServerConfig[] = [];
  private mcpTrust: McpTrustStore | false = false;
  private trustMcp: ForgeOptions["trustMcp"];
  private mcpManager: McpManager | undefined;

  private constructor(
    readonly paths: WorkspacePaths,
    readonly bus: EventBus,
    readonly runtime: AgentRuntime,
    readonly skills: SkillRegistry,
    readonly memory: FileMemoryStore,
    readonly ledger: CostLedger | undefined,
    readonly budget: BudgetGuard | undefined,
    readonly recorder: TraceRecorder | undefined,
  ) {}

  static async open(opts: ForgeOptions = {}): Promise<Forge> {
    const paths = workspacePaths(opts.root ?? findWorkspaceRoot());
    const record = opts.record ?? true;
    if (record) await ensureWorkspace(paths);
    const bus = opts.bus ?? new EventBus();

    // One recorder and ledger per bus and workspace: Forges sharing a bus must not record each call twice.
    const recording = record ? holdRecording(bus, paths) : undefined;
    const recorder = recording?.recorder;
    const ledger = recording?.ledger;

    let budget: BudgetGuard | undefined;
    let unwatchBudget: (() => void) | undefined;
    let pricingToken: number | undefined;
    try {
      if (opts.budgetGuard) {
        budget = opts.budgetGuard;
        unwatchBudget = budget.watch(bus);
      } else if (opts.budgets !== false) {
        const policy = opts.budgets ?? (await loadBudgetPolicy(paths.budgetsFile));
        if (policy.limits.length > 0) {
          budget = new BudgetGuard(policy);
          forgeGuards.add(budget);
          // Earlier spend (also what other Forges on this bus wrote before), and from then on what
          // other processes append: this bus's calls count live from the watch below (by callId).
          if (ledger) await budget.followLedger(ledger.file);
          // Held like a shared guard: other Forges may borrow it (budgetGuard) and outlive this one.
          unwatchBudget = budget.watch(bus);
        }
      }

      // Prices for models forge's table does not know, and overrides: this workspace's until close().
      const pricing = await loadPricingFile(join(paths.forgeDir, "pricing.json"));
      pricingToken = setWorkspacePricing(pricing.models);

      const skills = await openWorkspaceSkills(paths.root, {
        ...(opts.bundledSkills === false ? { bundled: false } : {}),
        ...(opts.userSkills === false ? { user: false } : {}),
      });

      const memory = new FileMemoryStore(opts.memoryDir ?? paths.memoryDir);

      const context = typeof opts.context === "object" ? opts.context : presetContextPolicy(opts.context ?? "balanced");
      const makeCli = (id: BackendId): CliAgentProvider =>
        new CliAgentProvider({
          backend: BACKENDS[id],
          cwd: paths.root,
          access: opts.cliAccess ?? "read-only",
          ...(opts.cliEnv ? { env: opts.cliEnv } : {}),
          ...(opts.cliTimeoutMs !== undefined ? { timeoutMs: opts.cliTimeoutMs } : {}),
          ...(opts.cliToolBridge !== undefined ? { toolBridge: opts.cliToolBridge } : {}),
          ...(opts.cliResumeSessions ? { resumeSessions: true } : {}),
          skills: () => skills.list().map((s) => ({ name: s.name, file: s.file })),
          // Stamped with the run's ids so the activity lands in that run's trace.
          onActivity: (a) =>
            bus.emit({
              type: "log",
              level: "info",
              message: `${a.agent ? `${a.agent} ` : ""}[${a.backend}] ${a.tool}${a.detail ? `: ${a.detail}` : ""}`,
              activity: { backend: a.backend, tool: a.tool, ...(isBridgedActivity(a.backend, a) ? { bridged: true } : {}) },
              ...(a.traceId ? { traceId: a.traceId } : {}),
              ...(a.runId ? { runId: a.runId } : {}),
              ...(a.agent ? { agent: a.agent } : {}),
            }),
          onNotice: (message) => bus.emit({ type: "log", level: "warn", message }),
        });
      const cliDefault = isBackendId(opts.provider) ? opts.provider : undefined;
      const env = opts.cliEnv ?? process.env;
      const openaiOptions = opts.openai ?? openAIOptionsFromEnv(env);
      const makeOpenAI = (): ModelProvider =>
        new OpenAICompatibleProvider({ onNotice: (message) => bus.emit({ type: "log", level: "warn", message }), ...openaiOptions });
      const base = cliDefault
        ? makeCli(cliDefault)
        : opts.provider === "openai"
          ? makeOpenAI()
          : resolveProvider(opts.provider as Exclude<ForgeOptions["provider"], BackendId | "openai">, opts.context === "server");
      if (opts.context === "server" && !(base instanceof AnthropicProvider)) {
        bus.emit({ type: "log", level: "warn", message: `context preset "server" needs the Anthropic provider; ${base.name} will not clear old tool results` });
      }
      // Agents pick a vendor per model id (`codex:…`); everything else goes to the default.
      // `openai:<model>` goes to the OpenAI-compatible API whatever the default provider is.
      const provider = new RouterProvider(base, makeCli, { openai: makeOpenAI });
      // With a CLI as the default provider, unqualified agents use that CLI's own default model;
      // with the OpenAI-compatible API, FORGE_OPENAI_MODEL (default gpt-5.4-mini).
      const defaultModel = opts.defaultModel ?? cliDefault ?? (opts.provider === "openai" ? env["FORGE_OPENAI_MODEL"]?.trim() || "gpt-5.4-mini" : undefined);
      const approve = opts.approve ?? (() => false);
      const hooks = approvalHooks({ tools: GATED_TOOLS, ask: approve }, opts.hooks ?? {});
      const runtime = new AgentRuntime({
        provider,
        bus,
        context,
        hooks,
        ...(budget ? { budget } : {}),
        ...(defaultModel ? { defaultModel } : {}),
      });

      const forge = new Forge(paths, bus, runtime, skills, memory, ledger, budget, recorder);
      forge.pricingErrors.push(...pricing.errors);
      forge.pricingToken = pricingToken;
      forge.unwatchBudget = unwatchBudget;
      forge.releaseRecording = recording?.release;
      forge.skillsMode = opts.skills === false ? "off" : opts.skills === "preload" ? "preload" : "on";
      const loaded = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
      for (const a of loaded.agents) forge.agents.set(a.name, a);
      forge.definitionErrors.push(...loaded.errors);

      const mcpFile = [join(paths.forgeDir, "mcp.json"), join(paths.root, ".mcp.json")].find((f) => existsSync(f));
      if (mcpFile) {
        // Parsed only: servers are spawned when an agent that uses them runs
        // (mcpPlugin starts the manager), never just because a workspace opened.
        // The bytes read here are the ones parsed, hashed for the trust check,
        // shown for review and spawned: no window for the file to change between.
        if ((await lstat(mcpFile)).isSymbolicLink()) {
          forge.mcpWarnings.push(`${relative(paths.root, mcpFile)} is a symlink: its MCP servers are not loaded (copy the file instead)`);
        } else {
          const text = await readFile(mcpFile, "utf8");
          // ${FORGE_ROOT} is the workspace root (plugins installed with `forge plugin add` refer to their copy through it).
          const cfg = parseMcpConfigText(text, mcpFile, { env: { ...process.env, FORGE_ROOT: paths.root } });
          forge.mcpConfigFile = mcpFile;
          forge.mcpConfigDigest = mcpConfigDigest(text);
          forge.mcpServerTemplates = parseMcpConfigText(text, mcpFile, { expand: false }).servers;
          forge.mcpTrust = opts.mcpTrust ?? fileMcpTrustStore();
          forge.trustMcp = opts.trustMcp;
          forge.mcpServers = cfg.servers;
          forge.mcpWarnings = [...cfg.warnings, ...cfg.skipped.map((s) => `skipped MCP server ${s.name}: ${s.reason}`)];
        }
      }
      return forge;
    } catch (err) {
      // A workspace that failed to open leaves nothing behind: its prices would override those of
      // Forges still open, its listeners would keep recording.
      if (pricingToken !== undefined) clearWorkspacePricing(pricingToken);
      releaseBudget(budget, unwatchBudget);
      recording?.release();
      throw err;
    }
  }

  /** Connect configured MCP servers (idempotent). Failures are recorded, not thrown. */
  async startMcp(): Promise<McpManager | undefined> {
    const manager = this.mcpManagerOrUndefined();
    await manager?.start();
    return manager;
  }

  private mcpManagerOrUndefined(): McpManager | undefined {
    if (this.mcpServers.length === 0) return undefined;
    this.mcpManager ??= new McpManager(this.mcpServers, { events: this.bus, authorize: () => this.authorizeMcp() });
    return this.mcpManager;
  }

  /** True when the MCP config may be started without asking (trusted content or no trust check). */
  async mcpTrusted(): Promise<boolean> {
    if (!this.mcpConfigFile || this.mcpTrust === false) return true;
    return this.mcpTrust.isTrusted(this.mcpConfigFile, this.mcpConfigDigest as string);
  }

  /** Record that the current MCP config content is trusted. */
  async trustMcpConfig(): Promise<void> {
    if (this.mcpConfigFile && this.mcpTrust !== false) await this.mcpTrust.trust(this.mcpConfigFile, this.mcpConfigDigest as string);
  }

  private async authorizeMcp(): Promise<void> {
    if (await this.mcpTrusted()) return;
    const file = this.mcpConfigFile as string;
    if (this.trustMcp && (await this.trustMcp({ file, servers: this.mcpServerTemplates }))) {
      await this.trustMcpConfig();
      return;
    }
    throw new ValidationError(`${relative(this.paths.root, file) || file} is not trusted yet: review its commands, then run \`forge mcp trust\``);
  }

  get mcp(): McpManager | undefined {
    return this.mcpManager;
  }

  /** Built-in tool registry available to agent definitions by name. */
  builtinTools(): Map<string, Tool> {
    const tools = [...fsTools({ root: this.paths.root, allowWrite: true }), execTool({ root: this.paths.root }), repoMapTool({ root: this.paths.root })];
    return new Map(tools.map((t) => [t.spec.name, t]));
  }

  /** Default agent used when no definition named "assistant" exists. */
  defaultDefinition(): AgentDefinition {
    return {
      name: "assistant",
      description: "General-purpose assistant for this workspace",
      instructions:
        "You are a careful, concise assistant working inside this project's workspace. Ground answers in the actual files and cite paths. " +
        "Start with repo_map to see where things live before reading files. " +
        "Load a skill with load_skill before doing a task one of the listed skills covers.",
      tools: ["read_file", "list_files", "search_text", "repo_map"],
      skills: true,
      memory: true,
      mcp: false,
      delegates: [],
    };
  }

  /** The model and effort an agent runs with by default: its definition's, else the workspace default model. */
  agentSettings(name: string): { model: string; effort?: Effort } {
    const def = this.agents.get(name) ?? (name === "assistant" ? this.defaultDefinition() : undefined);
    return { model: def?.model ?? this.runtime.defaultModel, ...(def?.effort ? { effort: def.effort } : {}) };
  }

  /** How a model id would be served (backend, model, the value each effort level is sent as), if the provider says. */
  describeModel(model: string): ModelRoute | undefined {
    return this.runtime.provider.describeModel?.(model);
  }

  /** Resolve a definition (by name) into a runnable AgentSpec. */
  agent(name = "assistant"): AgentSpec {
    const def = this.agents.get(name) ?? (name === "assistant" ? this.defaultDefinition() : undefined);
    if (!def) throw new ValidationError(`unknown agent "${name}". Known: ${[...this.agents.keys()].join(", ") || "(none)"}`);
    return this.buildAgent(def, new Set());
  }

  buildAgent(def: AgentDefinition, visiting: Set<string> = new Set()): AgentSpec {
    const builtins = this.builtinTools();
    const tools: Tool[] = [];
    for (const n of def.tools) {
      const t = builtins.get(n);
      if (!t) throw new ValidationError(`agent "${def.name}": unknown tool "${n}". Built-in tools: ${[...builtins.keys()].join(", ")}`);
      tools.push(t);
    }
    const plugins: AgentPlugin[] = [];
    // First: stable text right after the agent's own instructions (cached prefix).
    if (def.projectInstructions) plugins.push(projectInstructionsPlugin(this.paths.root, def.projectInstructions));
    if (this.skillsMode !== "off" && (def.skills === true || (Array.isArray(def.skills) && def.skills.length > 0))) {
      const opts: SkillsPluginOptions = {};
      if (Array.isArray(def.skills)) opts.include = def.skills;
      if (def.preloadSkills === "auto" || this.skillsMode === "preload") opts.autoPreload = true;
      if (Array.isArray(def.preloadSkills)) opts.preload = def.preloadSkills;
      plugins.push(skillsPlugin(this.skills, opts));
    }
    if (def.memory === "auto") {
      plugins.push(memoryPlugin(this.memory, { extract: { provider: this.runtime.provider, ...(def.model ? { model: def.model } : {}) } }));
    } else if (def.memory) plugins.push(memoryPlugin(this.memory));
    if (def.mcp !== false && (def.mcp === true || def.mcp.length > 0)) {
      const manager = this.mcpManagerOrUndefined();
      if (!manager) throw new ValidationError(`agent "${def.name}" uses MCP but no MCP servers are configured (.forge/mcp.json or .mcp.json)`);
      plugins.push(def.mcp === true ? mcpPlugin(manager) : mcpPlugin(manager, def.mcp));
    }

    const nextVisiting = new Set(visiting).add(def.name);
    const workers = def.delegates
      .filter((d) => !nextVisiting.has(d))
      .map((d) => {
        const wd = this.agents.get(d);
        if (!wd) throw new ValidationError(`agent "${def.name}": unknown delegate "${d}"`);
        return this.buildAgent(wd, nextVisiting);
      });
    if (workers.length > 0) tools.push(delegateTool(this.runtime, workers));

    const spec: AgentSpec = { name: def.name, instructions: def.instructions, tools, plugins };
    if (def.description) spec.description = def.description;
    if (def.model) spec.model = def.model;
    if (def.effort) spec.effort = def.effort;
    if (def.access) spec.access = def.access;
    if (def.nativeTools === false) spec.nativeTools = false;
    if (def.maxTurns) spec.maxTurns = def.maxTurns;
    if (def.maxTokens) spec.maxTokens = def.maxTokens;
    if (def.cacheTtl) spec.cacheTtl = def.cacheTtl;
    return spec;
  }

  /** Run an agent (by name or spec) and report whole-trace cost. */
  async run(agent: string | AgentSpec, task: string, opts: RunOptions = {}): Promise<ForgeRunResult> {
    const spec = typeof agent === "string" ? this.agent(agent) : agent;
    const traceId = opts.traceId ?? newId("trace");
    const meter = new TraceMeter(this.bus, traceId);
    try {
      const result = await this.runtime.run(spec, task, { ...opts, traceId });
      const totals = meter.stop();
      return { ...result, totalCostUsd: totals.costUsd, totalUsage: totals.usage, modelCalls: totals.calls, ...(totals.simulated ? { simulatedCalls: totals.simulated, simulatedCostUsd: totals.simulatedCostUsd } : {}) };
    } catch (err) {
      meter.stop();
      throw err;
    }
  }

  /**
   * Detach recorders and stop MCP servers. Memory is NOT compacted here: a
   * compaction rewrites the log from this process's snapshot and would erase
   * memories other processes wrote meanwhile (`forge memory compact` is the
   * explicit, single-writer way to do it).
   */
  /**
   * Read `.forge/pricing.json` again, for long-running processes (the
   * dashboard, a chat): a price added or changed applies from the next call.
   * Calls already recorded keep the cost they were given.
   */
  async reloadPricing(): Promise<void> {
    if (this.closed) return;
    const pricing = await loadPricingFile(join(this.paths.forgeDir, "pricing.json"));
    if (this.closed) return;
    const token = setWorkspacePricing(pricing.models);
    if (this.pricingToken !== undefined) clearWorkspacePricing(this.pricingToken);
    this.pricingToken = token;
    this.pricingErrors.splice(0, this.pricingErrors.length, ...pricing.errors);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.releaseRecording?.();
    this.releaseRecording = undefined;
    if (this.pricingToken !== undefined) clearWorkspacePricing(this.pricingToken);
    this.pricingToken = undefined;
    releaseBudget(this.budget, this.unwatchBudget);
    this.unwatchBudget = undefined;
    await this.mcpManager?.close();
  }
}

/** The trace recorder and cost ledger on each bus, per ledger file, with how many Forges hold them. */
const recordings = new WeakMap<EventBus, Map<string, { recorder: TraceRecorder; ledger: CostLedger; holders: number }>>();

/** This bus's recorder and ledger for the workspace (made on first use); `release` detaches them with the last holder. */
function holdRecording(bus: EventBus, paths: WorkspacePaths): { recorder: TraceRecorder; ledger: CostLedger; release: () => void } {
  let byFile = recordings.get(bus);
  if (!byFile) {
    byFile = new Map();
    recordings.set(bus, byFile);
  }
  const files = byFile;
  // The same workspace reached by another path (a symlinked root) is the same recording.
  const key = realLedgerPath(paths.ledgerFile);
  let held = files.get(key);
  if (!held) {
    held = { recorder: new TraceRecorder(paths).attach(bus), ledger: new CostLedger(paths.ledgerFile).attach(bus), holders: 0 };
    files.set(key, held);
  }
  const entry = held;
  entry.holders++;
  let released = false;
  return {
    recorder: entry.recorder,
    ledger: entry.ledger,
    release: () => {
      if (released) return;
      released = true;
      if (--entry.holders > 0) return;
      entry.recorder.detach();
      entry.ledger.detach();
      files.delete(key);
    },
  };
}

/** The ledger's path with its folder's links resolved (the folder exists once the workspace is set up). */
function realLedgerPath(file: string): string {
  try {
    return join(realpathSync(dirname(file)), basename(file));
  } catch {
    return file;
  }
}

/** Budget guards Forge.open made: they stop following the ledger once no Forge holds them. */
const forgeGuards = new WeakSet<BudgetGuard>();

/**
 * Let go of a Forge's guard: its bus stops being counted (once no other Forge
 * on that bus holds it), and a guard Forge.open made releases the ledger file
 * when nobody holds it any more — whichever Forge closes last. A guard passed
 * in from outside (the dashboard's) stays with its owner.
 */
function releaseBudget(budget: BudgetGuard | undefined, unwatch: (() => void) | undefined): void {
  unwatch?.();
  if (budget && forgeGuards.has(budget) && !budget.watched) budget.stopFollowing();
}

function resolveProvider(p: ModelProvider | "anthropic" | "echo" | undefined, serverContext = false): ModelProvider {
  if (p && typeof p === "object") return p;
  if (p === "echo") return new EchoProvider();
  if (p === "anthropic" || hasAnthropicCredentials()) {
    return new AnthropicProvider(serverContext ? { contextEditing: { triggerTokens: 100_000, keepToolUses: 3, clearAtLeastTokens: 20_000 } } : {});
  }
  return new MissingCredentialsProvider();
}

/** Placeholder that fails with a helpful message on first use. */
class MissingCredentialsProvider implements ModelProvider {
  readonly name = "unconfigured";
  async complete(): Promise<never> {
    throw new ValidationError(
      "No model provider configured: set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), run through an installed agent CLI (--provider claude-code, codex or gemini; FORGE_PROVIDER=claude-code makes it the default), or use the offline echo provider (--provider echo).",
    );
  }
}

