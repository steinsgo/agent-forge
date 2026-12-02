import { isRecord } from "./jsonrpc.js";
import type { McpCallToolResult, McpContent, McpEmbeddedResource, McpResourceLinkContent } from "./types.js";

/** Default cap on the text an MCP tool result contributes to the conversation. */
export const DEFAULT_MCP_MAX_OUTPUT_CHARS = 50_000;

const optionalString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Validate one untrusted `content` item from a `tools/call` result. */
export function parseMcpContent(raw: unknown): McpContent {
  const type = isRecord(raw) ? raw["type"] : undefined;
  if (!isRecord(raw) || typeof type !== "string") {
    return { type: "unknown", originalType: isRecord(raw) ? "(missing type)" : typeof raw, raw };
  }
  switch (type) {
    case "text":
      if (typeof raw["text"] === "string") return { type: "text", text: raw["text"] };
      break;
    case "image":
    case "audio": {
      const data = raw["data"];
      if (typeof data !== "string") break;
      const mimeType = optionalString(raw["mimeType"]) ?? "application/octet-stream";
      return type === "image" ? { type, data, mimeType } : { type, data, mimeType };
    }
    case "resource_link": {
      const uri = raw["uri"];
      if (typeof uri !== "string") break;
      const link: McpResourceLinkContent = { type: "resource_link", uri };
      for (const key of ["name", "title", "description", "mimeType"] as const) {
        const v = optionalString(raw[key]);
        if (v !== undefined) link[key] = v;
      }
      return link;
    }
    case "resource": {
      const r = raw["resource"];
      if (!isRecord(r) || typeof r["uri"] !== "string") break;
      const resource: McpEmbeddedResource = { uri: r["uri"] };
      for (const key of ["mimeType", "text", "blob"] as const) {
        const v = optionalString(r[key]);
        if (v !== undefined) resource[key] = v;
      }
      return { type: "resource", resource };
    }
  }
  return { type: "unknown", originalType: type, raw };
}

/** Decoded size of base64 data. */
function base64Bytes(data: string): number {
  return Buffer.byteLength(data, "base64");
}

/** Render one content item as text for the model (binary payloads are summarized, never inlined). */
export function renderMcpContent(item: McpContent): string {
  switch (item.type) {
    case "text":
      return item.text;
    case "image":
    case "audio":
      return `[${item.type}: ${item.mimeType}, ${base64Bytes(item.data)} bytes omitted]`;
    case "resource": {
      const r = item.resource;
      if (r.text !== undefined) return r.text;
      const mime = r.mimeType ? ` (${r.mimeType})` : "";
      const bytes = r.blob !== undefined ? `, ${base64Bytes(r.blob)} bytes omitted` : "";
      return `[resource: ${r.uri}${mime}${bytes}]`;
    }
    case "resource_link":
      return `[resource: ${item.uri}]`;
    case "unknown":
      return `[unsupported content: ${item.originalType}]`;
  }
}

/** Cut `text` to `maxChars` (never splitting a surrogate pair) and append a truncation notice. */
export function truncateMcpOutput(text: string, maxChars: number = DEFAULT_MCP_MAX_OUTPUT_CHARS): string {
  if (!(maxChars >= 0) || text.length <= maxChars) return text;
  let cut = Math.floor(maxChars);
  const last = text.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}\n\n[output truncated: showing ${cut} of ${text.length} characters]`;
}

/**
 * Flatten a `tools/call` result to the text an agent-forge tool returns:
 * items joined with blank lines, binary content summarized, structured
 * content used (as JSON) only when there are no content items, capped at
 * `maxChars` with a truncation notice.
 */
export function flattenMcpResult(result: McpCallToolResult, maxChars: number = DEFAULT_MCP_MAX_OUTPUT_CHARS): string {
  let text = result.content
    .map(renderMcpContent)
    .filter((part) => part.length > 0)
    .join("\n\n");
  if (!text && result.content.length === 0 && result.structuredContent !== undefined) {
    text = safeJson(result.structuredContent);
  }
  if (!text) text = result.isError ? "(the tool reported an error without details)" : "(no content)";
  return truncateMcpOutput(text, maxChars);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
