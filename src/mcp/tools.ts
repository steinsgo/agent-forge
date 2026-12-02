import { createHash } from "node:crypto";
import type { Tool } from "../core/tool.js";
import type { JsonSchema } from "../core/types.js";
import { DEFAULT_MCP_MAX_OUTPUT_CHARS, flattenMcpResult } from "./content.js";
import { isRecord } from "./jsonrpc.js";
import type { McpCallToolResult, McpRequestOptions, McpTool } from "./types.js";

/** What `mcpToolsFor` needs from a client (McpStdioClient implements it). */
export interface McpToolClient {
  readonly name: string;
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>, opts?: McpRequestOptions): Promise<McpCallToolResult>;
}

export interface McpToolsOptions {
  /** Tool-name prefix: `<prefix>__<tool>`. Default: the server name; "" for no prefix. */
  prefix?: string;
  /** Only expose these MCP tool names (exact, unprefixed). */
  include?: string[];
  /** Never expose these MCP tool names (exact, unprefixed). */
  exclude?: string[];
  /** Cap on the text one call returns. Default 50000 characters. */
  maxOutputChars?: number;
  /** Names already taken (e.g. by other servers' tools); generated names are added to it. */
  usedNames?: Set<string>;
}

const MAX_TOOL_NAME = 64;
const HASH_CHARS = 8;

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, HASH_CHARS);
}

const sanitize = (part: string): string => part.replace(/[^a-zA-Z0-9_-]/g, "_");

/**
 * Agent-facing name of an MCP tool: `<prefix>__<tool>` restricted to
 * `^[a-zA-Z0-9_-]{1,64}$`. Over-long names are truncated with a short hash
 * suffix; names already in `taken` get a (different) hash suffix, so the
 * result is unique within `taken`, which it is added to.
 */
export function mcpToolName(prefix: string, toolName: string, taken?: Set<string>): string {
  const base = [prefix, toolName].filter((p) => p.length > 0).map(sanitize).join("__") || "tool";
  const withHash = (salt: string) => `${base.slice(0, MAX_TOOL_NAME - HASH_CHARS - 1)}_${shortHash(`${prefix}\u0000${toolName}${salt}`)}`;
  let name = base.length <= MAX_TOOL_NAME ? base : withHash("");
  for (let i = 1; taken?.has(name); i++) name = withHash(`\u0000${i}`);
  taken?.add(name);
  return name;
}

/** The tool's JSON Schema with `type: "object"` guaranteed (malformed `properties`/`required` dropped). */
export function normalizeMcpInputSchema(schema: unknown): JsonSchema {
  const out: JsonSchema = isRecord(schema) ? { ...schema, type: "object" } : { type: "object", properties: {} };
  if (out.properties !== undefined && !isRecord(out.properties)) delete out.properties;
  if (out.required !== undefined && !(Array.isArray(out.required) && out.required.every((r) => typeof r === "string"))) {
    delete out.required;
  }
  return out;
}

/** Discover a server's tools and wrap them as agent-forge Tools. */
export async function mcpToolsFor(client: McpToolClient, opts: McpToolsOptions = {}): Promise<Tool[]> {
  return mcpToolsFromList(client, await client.listTools(), opts);
}

/** Wrap already-listed MCP tools as agent-forge Tools (see `mcpToolsFor`). */
export function mcpToolsFromList(client: McpToolClient, tools: McpTool[], opts: McpToolsOptions = {}): Tool[] {
  const prefix = opts.prefix ?? client.name;
  const include = opts.include ? new Set(opts.include) : undefined;
  const exclude = new Set(opts.exclude ?? []);
  const used = opts.usedNames ?? new Set<string>();
  const maxChars = opts.maxOutputChars ?? DEFAULT_MCP_MAX_OUTPUT_CHARS;
  const out: Tool[] = [];
  for (const mcpTool of tools) {
    if (include && !include.has(mcpTool.name)) continue;
    if (exclude.has(mcpTool.name)) continue;
    const about = mcpTool.description?.trim() || mcpTool.title?.trim() || `MCP tool ${mcpTool.name}`;
    out.push({
      spec: {
        name: mcpToolName(prefix, mcpTool.name, used),
        description: `[mcp:${client.name}] ${about}`,
        inputSchema: normalizeMcpInputSchema(mcpTool.inputSchema),
      },
      async run(input, ctx) {
        const result = await client.callTool(mcpTool.name, input, ctx.signal ? { signal: ctx.signal } : {});
        const content = flattenMcpResult(result, maxChars);
        return result.isError ? { content, isError: true } : content;
      },
    });
  }
  return out;
}
