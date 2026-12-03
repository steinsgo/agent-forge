import { fileURLToPath } from "node:url";
import { EventBus, type ForgeEvent } from "../../core/events.js";
import type { RunInfo } from "../../core/plugin.js";
import type { ToolContext } from "../../core/tool.js";
import type { McpStdioServerConfig } from "../types.js";

/** Absolute path of the fake MCP server script. */
export const FAKE_SERVER = fileURLToPath(new URL("./fake-server.mjs", import.meta.url));

/** A config that runs the fake server with the current node binary (no PATH lookup). */
export function fakeServer(name = "fake", env: Record<string, string> = {}): McpStdioServerConfig {
  return { name, command: process.execPath, args: [FAKE_SERVER], env };
}

/** The scripted server (see scripted-server.mjs): each method answered from `script`. */
export function scriptedServer(name: string, script: Record<string, unknown>): McpStdioServerConfig {
  return { name, command: process.execPath, args: [fileURLToPath(new URL("./scripted-server.mjs", import.meta.url))], env: { SCRIPTED_MCP: JSON.stringify(script) } };
}

/** A command that cannot be spawned. */
export function badServer(name = "bad"): McpStdioServerConfig {
  return { name, command: "/nonexistent/agent-forge-mcp-server", args: [] };
}

/** ToolContext / RunInfo on a fresh bus that records every event. */
export function harness(task = "") {
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  const emitter = bus.withContext({ traceId: "t", runId: "r", agent: "a" });
  const ctx: ToolContext = { traceId: "t", runId: "r", agent: "a", events: emitter };
  const run: RunInfo = { traceId: "t", runId: "r", agent: "a", task, model: "claude-opus-5-5", events: emitter };
  return { bus, events, ctx, run };
}

/** Is a process with this pid still alive? */
export function isAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
