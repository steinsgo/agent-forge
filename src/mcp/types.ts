/**
 * Types for the Model Context Protocol (MCP) client. Only the parts of the
 * protocol agent-forge uses are modelled: lifecycle, tools/list, tools/call.
 */

/** How to start a stdio MCP server (the `.mcp.json` entry shape). */
export interface McpStdioServerConfig {
  /** Unique server name; also the default tool-name prefix (`<name>__<tool>`). */
  name: string;
  transport?: "stdio";
  command: string;
  args?: string[];
  /** Extra environment variables, merged over `process.env`. */
  env?: Record<string, string>;
  cwd?: string;
}

/** A remote MCP server over Streamable HTTP (`"type": "http"` in `.mcp.json`). */
export interface McpHttpServerConfig {
  name: string;
  transport: "http";
  /** The server's MCP endpoint, e.g. `https://example.com/mcp`. */
  url: string;
  /** Sent with every request, e.g. `{ "Authorization": "Bearer ${TOKEN}" }` (expanded from the environment). */
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export function isHttpServer(config: McpServerConfig): config is McpHttpServerConfig {
  return config.transport === "http";
}

/** `serverInfo` / `clientInfo` from the initialize handshake. */
export interface McpImplementation {
  name: string;
  version: string;
  title?: string;
}

/** A tool as advertised by `tools/list`. */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  /** JSON Schema of the arguments, as sent by the server. */
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpImageContent {
  type: "image";
  /** Base64-encoded bytes. */
  data: string;
  mimeType: string;
}

export interface McpAudioContent {
  type: "audio";
  /** Base64-encoded bytes. */
  data: string;
  mimeType: string;
}

export interface McpResourceLinkContent {
  type: "resource_link";
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** Contents of an embedded resource: exactly one of `text` / `blob` (base64) is normally set. */
export interface McpEmbeddedResource {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface McpResourceContent {
  type: "resource";
  resource: McpEmbeddedResource;
}

/** A content item this client does not model (or a malformed one), kept verbatim in `raw`. */
export interface McpUnknownContent {
  type: "unknown";
  originalType: string;
  raw: unknown;
}

export type McpContent =
  | McpTextContent
  | McpImageContent
  | McpAudioContent
  | McpResourceLinkContent
  | McpResourceContent
  | McpUnknownContent;

/** Result of `tools/call`. `isError` means the tool itself failed (not the protocol). */
export interface McpCallToolResult {
  content: McpContent[];
  isError: boolean;
  structuredContent?: unknown;
}

/** A server → client notification (e.g. `notifications/tools/list_changed`). */
export interface McpNotification {
  method: string;
  params?: Record<string, unknown>;
}

export type McpLogLevel = "debug" | "info" | "warn" | "error";

/** Per-request options. */
export interface McpRequestOptions {
  /** Overrides the client's `requestTimeoutMs` for this request (0 disables the timeout). */
  timeoutMs?: number;
  /** Aborting rejects the request and sends `notifications/cancelled` to the server. */
  signal?: AbortSignal;
}
