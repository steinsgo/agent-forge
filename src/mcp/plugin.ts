import { ValidationError, errorMessage } from "../core/errors.js";
import type { ForgeEventInput } from "../core/events.js";
import type { AgentPlugin } from "../core/plugin.js";
import type { Tool } from "../core/tool.js";
import { McpStdioClient, type McpClientOptions } from "./client.js";
import { McpHttpClient } from "./http-client.js";
import { mcpToolsFromList, type McpToolsOptions } from "./tools.js";
import { isHttpServer, type McpLogLevel, type McpServerConfig, type McpTool } from "./types.js";

export interface McpServerFailure {
  server: string;
  error: string;
}

export interface McpManagerOptions {
  /** Options for every client (timeouts, client name…); `onLog` is wired to `events`. */
  client?: Omit<McpClientOptions, "onLog">;
  /** Tool wrapping options, for all servers or per server. The prefix defaults to the server name. */
  tools?: Omit<McpToolsOptions, "usedNames"> | ((server: McpServerConfig) => Omit<McpToolsOptions, "usedNames">);
  /** Where client diagnostics and server failures go, as `log` events (an EventBus or ContextEmitter). */
  events?: { emit(event: ForgeEventInput): unknown };
  /** Lowest client log level forwarded to `events`. Default "info". */
  logLevel?: McpLogLevel;
  /**
   * Called once before any server is spawned; throwing (e.g. an untrusted
   * config) starts nothing and records every server as failed with that message.
   */
  authorize?: () => Promise<void>;
}

const LEVELS: Record<McpLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Owns the MCP server processes of a workspace: `start()` connects all of them
 * in parallel and discovers their tools (a server that fails is recorded in
 * `failures`, never thrown), `tools()` hands the wrapped tools to agents, and
 * `close()` stops every process. Tool lists are refreshed when a server sends
 * `notifications/tools/list_changed`.
 */
export class McpManager {
  /** Servers that failed to start or list their tools. */
  readonly failures: McpServerFailure[] = [];
  private readonly configs: McpServerConfig[];
  private readonly opts: McpManagerOptions;
  private readonly clients = new Map<string, McpStdioClient | McpHttpClient>();
  private readonly listed = new Map<string, McpTool[]>();
  private toolsByServer = new Map<string, Tool[]>();
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;
  private startedValue = false;

  constructor(configs: McpServerConfig[], opts: McpManagerOptions = {}) {
    const seen = new Set<string>();
    for (const c of configs) {
      if (!c.name) throw new ValidationError("MCP server config without a name");
      if (seen.has(c.name)) throw new ValidationError(`duplicate MCP server name "${c.name}"`);
      seen.add(c.name);
    }
    this.configs = configs.map((c) => ({ ...c }));
    this.opts = opts;
  }

  /** Configured server names, in order. */
  get serverNames(): string[] {
    return this.configs.map((c) => c.name);
  }

  /** Servers whose tools were discovered and whose process is still connected. */
  get connectedServers(): string[] {
    return this.configs.map((c) => c.name).filter((n) => this.toolsByServer.has(n) && this.clients.get(n)?.state === "connected");
  }

  /** True once `start()` has finished (successfully or not for individual servers). */
  get started(): boolean {
    return this.startedValue;
  }

  /** The client of a connected server. */
  client(name: string): McpStdioClient | McpHttpClient | undefined {
    return this.toolsByServer.has(name) ? this.clients.get(name) : undefined;
  }

  /** Connect every server in parallel and discover its tools. Never throws for a single server. */
  start(): Promise<void> {
    if (this.closePromise) return Promise.reject(new ValidationError("McpManager is closed"));
    this.startPromise ??= this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    if (this.opts.authorize) {
      try {
        await this.opts.authorize();
      } catch (err) {
        const error = errorMessage(err);
        for (const config of this.configs) this.failures.push({ server: config.name, error });
        this.log("warn", `MCP servers not started: ${error}`);
        this.rebuildTools();
        this.startedValue = true;
        return;
      }
    }
    const results = await Promise.allSettled(this.configs.map((config) => this.startServer(config)));
    results.forEach((result, i) => {
      const config = this.configs[i];
      if (!config || result.status === "fulfilled") return;
      const error = errorMessage(result.reason);
      this.failures.push({ server: config.name, error });
      this.log("warn", `MCP server "${config.name}" is unavailable: ${error}`);
    });
    this.rebuildTools();
    this.startedValue = true;
  }

  private async startServer(config: McpServerConfig): Promise<void> {
    const clientOpts = { ...this.opts.client, onLog: (level: McpLogLevel, message: string) => this.log(level, `[mcp:${config.name}] ${message}`) };
    const client = isHttpServer(config) ? new McpHttpClient(config, clientOpts) : new McpStdioClient(config, clientOpts);
    this.clients.set(config.name, client);
    try {
      await client.connect();
      this.listed.set(config.name, await client.listTools());
    } catch (err) {
      await client.close();
      throw err;
    }
    client.onNotification((n) => {
      if (n.method === "notifications/tools/list_changed") {
        this.refresh(config.name).catch((err: unknown) =>
          this.log("warn", `[mcp:${config.name}] refreshing tools failed: ${errorMessage(err)}`),
        );
      }
    });
  }

  /** Re-list one server's tools (done automatically on `notifications/tools/list_changed`). */
  async refresh(name: string): Promise<void> {
    const client = this.clients.get(name);
    if (!client || !this.listed.has(name) || client.state !== "connected") {
      throw new ValidationError(`MCP server "${name}" is not connected`);
    }
    const tools = await client.listTools();
    if (this.closePromise) return;
    this.listed.set(name, tools);
    this.rebuildTools();
  }

  /** Recompute wrapped tools for all servers in config order so names stay unique and stable. */
  private rebuildTools(): void {
    const used = new Set<string>();
    const next = new Map<string, Tool[]>();
    for (const config of this.configs) {
      const tools = this.listed.get(config.name);
      const client = this.clients.get(config.name);
      if (!tools || !client) continue;
      const opts = typeof this.opts.tools === "function" ? this.opts.tools(config) : (this.opts.tools ?? {});
      next.set(config.name, mcpToolsFromList(client, tools, { ...opts, usedNames: used }));
    }
    this.toolsByServer = next;
  }

  /** Wrapped tools of the given servers (default: all connected), in the order asked. */
  tools(serverNames?: string[]): Tool[] {
    const names = serverNames ?? this.configs.map((c) => c.name);
    return [...new Set(names)].flatMap((n) => this.toolsByServer.get(n) ?? []);
  }

  /** Stop every server process. Idempotent; `start()` afterwards is rejected. */
  close(): Promise<void> {
    this.closePromise ??= this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    // Closing clients first makes an in-flight start() settle quickly.
    await Promise.all([...this.clients.values()].map((c) => c.close()));
    await this.startPromise?.catch(() => undefined);
    await Promise.all([...this.clients.values()].map((c) => c.close()));
    this.toolsByServer = new Map();
  }

  private log(level: McpLogLevel, message: string): void {
    if (!this.opts.events || LEVELS[level] < LEVELS[this.opts.logLevel ?? "info"]) return;
    this.opts.events.emit({ type: "log", level, message });
  }
}

/**
 * Agent plugin exposing a started manager's MCP tools (all servers, or only
 * `servers`). Await `manager.start()` before running agents: tools are read
 * synchronously at run start. Servers that failed to start, are not
 * configured, or have stopped since are reported as `log` warn events on the run.
 */
export function mcpPlugin(manager: McpManager, servers?: string[]): AgentPlugin {
  return {
    name: "mcp",
    // Servers start on the first run of an agent that uses them (not when a
    // workspace is opened): systemBlocks is awaited before tools() is called.
    async systemBlocks() {
      if (!manager.started) await manager.start().catch(() => undefined);
      return [];
    },
    tools(run) {
      const warn = (message: string) => run.events.emit({ type: "log", level: "warn", message });
      if (!manager.started) {
        warn("mcp: McpManager.start() has not completed; MCP tools are not available yet");
        return [];
      }
      for (const name of servers ?? manager.serverNames) {
        const failure = manager.failures.find((f) => f.server === name);
        const client = manager.client(name);
        if (failure) warn(`mcp: server "${name}" is unavailable: ${failure.error}`);
        else if (!manager.serverNames.includes(name)) warn(`mcp: server "${name}" is not configured`);
        else if (client && client.state !== "connected") warn(`mcp: server "${name}" is no longer running; its tools will fail`);
      }
      return manager.tools(servers);
    },
  };
}
