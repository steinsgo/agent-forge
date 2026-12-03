import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { ValidationError, errorMessage } from "../core/errors.js";
import { isRecord } from "./jsonrpc.js";
import type { McpServerConfig, McpStdioServerConfig } from "./types.js";

/** A configured server that was not loaded (remote transport, disabled…). */
export interface McpSkippedServer {
  name: string;
  reason: string;
}

export interface McpConfigFile {
  /** stdio servers, in file order. */
  servers: McpServerConfig[];
  skipped: McpSkippedServer[];
  /** Non-fatal issues: unset `${VAR}`s, ignored keys. */
  warnings: string[];
}

export interface McpConfigOptions {
  /** Variables for `${VAR}` / `${VAR:-default}` expansion. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Label used in error messages. Default "MCP config" (the file path for `loadMcpConfig`). */
  source?: string;
  /** Relative `cwd` entries resolve against this directory (the file's directory for `loadMcpConfig`). */
  baseDir?: string;
  /** Expand `${VAR}` references (default true). `false` keeps the templates, e.g. for display without leaking secrets. */
  expand?: boolean;
}

const KNOWN_KEYS = new Set(["type", "command", "args", "env", "cwd", "disabled"]);
const KNOWN_HTTP_KEYS = new Set(["type", "url", "headers", "disabled"]);
const VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Read a `.mcp.json`-style file: `{ "mcpServers": { "<name>": { "command",
 * "args", "env", "cwd" } } }` (a top-level `"servers"` key is accepted too).
 * A missing file yields no servers. Malformed content throws ValidationError.
 */
export async function loadMcpConfig(file: string, opts: Omit<McpConfigOptions, "source"> = {}): Promise<McpConfigFile> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isRecord(err) && err["code"] === "ENOENT") return { servers: [], skipped: [], warnings: [] };
    throw err;
  }
  return parseMcpConfigText(text, file, opts);
}

/** Parse the text of an MCP config file (relative `cwd` entries resolve against the file's directory). */
export function parseMcpConfigText(text: string, file: string, opts: Omit<McpConfigOptions, "source"> = {}): McpConfigFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`${file}: invalid JSON (${errorMessage(err)})`);
  }
  return parseMcpConfig(raw, { baseDir: dirname(resolve(file)), ...opts, source: file });
}

/** Validate an already-parsed MCP config object (see `loadMcpConfig`). */
export function parseMcpConfig(raw: unknown, opts: McpConfigOptions = {}): McpConfigFile {
  const src = opts.source ?? "MCP config";
  const env = opts.env ?? process.env;
  function fail(message: string): never {
    throw new ValidationError(`${src}: ${message}`);
  }
  if (!isRecord(raw)) fail("expected a JSON object at the top level");
  const hasMcpServers = raw["mcpServers"] !== undefined;
  const hasServers = raw["servers"] !== undefined;
  if (hasMcpServers && hasServers) fail('use either "mcpServers" or "servers", not both');
  if (!hasMcpServers && !hasServers) fail('expected a "mcpServers" object');
  const key = hasMcpServers ? "mcpServers" : "servers";
  const entries = raw[key];
  if (!isRecord(entries)) fail(`"${key}" must be an object mapping server names to server definitions`);

  const out: McpConfigFile = { servers: [], skipped: [], warnings: [] };
  for (const [name, def] of Object.entries(entries)) {
    if (/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)) {
      fail(`server name ${JSON.stringify(name)} contains control or bidi characters`);
    }
    const where = /^[A-Za-z0-9_-]+$/.test(name) ? `${key}.${name}` : `${key}[${JSON.stringify(name)}]`;
    if (name.trim() === "") fail(`${key} contains a server with an empty name`);
    if (!isRecord(def)) fail(`${where} must be an object`);
    const entry = def;

    const disabled = entry["disabled"];
    if (disabled !== undefined && typeof disabled !== "boolean") fail(`${where}.disabled must be a boolean`);
    if (disabled === true) {
      out.skipped.push({ name, reason: "disabled" });
      continue;
    }
    const type = entry["type"];
    if (type !== undefined && typeof type !== "string") fail(`${where}.type must be a string`);
    const remote = type === "http" || type === "streamable-http" || (type === undefined && entry["url"] !== undefined && entry["command"] === undefined);
    if (typeof type === "string" && type !== "stdio" && !remote) {
      out.skipped.push({ name, reason: type === "sse" ? 'the legacy "sse" transport is not supported (use the server\'s Streamable HTTP endpoint with "type": "http")' : `"${type}" transport is not supported (stdio and http are)` });
      continue;
    }

    const expand = (value: string, at: string): string =>
      opts.expand === false
        ? value
        : value.replace(VAR_PATTERN, (_match, variable: string, fallback: string | undefined) => {
        const v = env[variable];
        if (v !== undefined && v !== "") return v;
        if (fallback !== undefined) return fallback;
        if (v === undefined) out.warnings.push(`${at}: environment variable ${variable} is not set (expanded to "")`);
        return "";
      });

    if (remote) {
      const url = entry["url"];
      if (typeof url !== "string" || url.trim() === "") fail(`${where}.url is required (an http server needs its MCP endpoint URL)`);
      const expandedUrl = expand(url, `${where}.url`).trim();
      if (opts.expand !== false) {
        let parsed: URL;
        try {
          parsed = new URL(expandedUrl);
        } catch {
          fail(`${where}.url is not a valid URL`);
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") fail(`${where}.url must be http(s)`);
        if (parsed.username || parsed.password) fail(`${where}.url must not contain credentials (use headers)`);
      }
      const server: McpServerConfig = { name, transport: "http", url: expandedUrl };
      const headers = entry["headers"];
      if (headers !== undefined) {
        if (!isRecord(headers)) fail(`${where}.headers must be an object of string values`);
        const expanded: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) fail(`${where}.headers: ${JSON.stringify(k)} is not a valid header name`);
          if (typeof v !== "string") fail(`${where}.headers.${k} must be a string (got ${describe(v)})`);
          const value = expand(v, `${where}.headers.${k}`);
          if (/[\r\n\0]/.test(value)) fail(`${where}.headers.${k} must not contain line breaks`);
          expanded[k] = value;
        }
        server.headers = expanded;
      }
      for (const k of Object.keys(entry)) {
        if (!KNOWN_HTTP_KEYS.has(k)) out.warnings.push(`${where}: ignoring unsupported key "${k}" (http server)`);
      }
      out.servers.push(server);
      continue;
    }

    const command = entry["command"];
    if (command === undefined) fail(`${where}.command is required (a stdio server needs a command)`);
    if (typeof command !== "string" || command.trim() === "") fail(`${where}.command must be a non-empty string`);
    const server: McpStdioServerConfig = { name, command: expand(command, `${where}.command`) };

    const args = entry["args"];
    if (args !== undefined) {
      if (!Array.isArray(args)) fail(`${where}.args must be an array of strings`);
      server.args = args.map((arg: unknown, i) => {
        if (typeof arg !== "string") fail(`${where}.args[${i}] must be a string (got ${describe(arg)})`);
        return expand(arg, `${where}.args[${i}]`);
      });
    }

    const vars = entry["env"];
    if (vars !== undefined) {
      if (!isRecord(vars)) fail(`${where}.env must be an object of string values`);
      const expanded: Record<string, string> = {};
      for (const [k, v] of Object.entries(vars)) {
        if (typeof v !== "string") fail(`${where}.env.${k} must be a string (got ${describe(v)})`);
        expanded[k] = expand(v, `${where}.env.${k}`);
      }
      server.env = expanded;
    }

    const cwd = entry["cwd"];
    if (cwd !== undefined) {
      if (typeof cwd !== "string" || cwd.trim() === "") fail(`${where}.cwd must be a non-empty string`);
      const dir = expand(cwd, `${where}.cwd`);
      server.cwd = opts.baseDir && !isAbsolute(dir) ? resolve(opts.baseDir, dir) : dir;
    }

    for (const k of Object.keys(entry)) {
      if (!KNOWN_KEYS.has(k)) out.warnings.push(`${where}: ignoring unsupported key "${k}"`);
    }
    out.servers.push(server);
  }
  return out;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `${typeof value} ${JSON.stringify(value)}`;
}
