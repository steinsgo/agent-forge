import { existsSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ValidationError } from "../core/errors.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { isRecord } from "./jsonrpc.js";
import { writeFileAtomic } from "../storage/safe-write.js";

/** The MCP config forge reads (the first that exists of `.forge/mcp.json`, `.mcp.json`), or the one to create. */
export function activeMcpConfig(paths: WorkspacePaths): string {
  return [join(paths.forgeDir, "mcp.json"), join(paths.root, ".mcp.json")].find((f) => existsSync(f)) ?? join(paths.forgeDir, "mcp.json");
}

export const MCP_SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SECRETISH = /(token|key|secret|passw|auth|credential|cookie|session)/i;

/**
 * Refuse literal secrets: MCP configs are usually committed, so a key must
 * come from the environment as a `${VAR}` reference, never be written down.
 */
export function assertNoLiteralSecret(kind: "env" | "header", name: string, value: string): void {
  if (value.includes("${")) return;
  if (SECRETISH.test(name) || (kind === "header" && /^bearer\s+\S/i.test(value))) {
    const suggestion = kind === "env" ? `--env ${name}='\${${name}}'` : `--header '${name}: Bearer \${MY_TOKEN}'`;
    throw new ValidationError(`${kind} ${name} looks like a secret: write a reference the environment fills in instead, e.g. ${suggestion} (MCP configs are usually committed)`);
  }
}

async function readConfig(file: string): Promise<{ doc: Record<string, unknown>; key: "mcpServers" | "servers" }> {
  // A linked config could be the user's own ~/.claude.json: its servers (and tokens) must not be copied into the workspace.
  if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) throw new ValidationError(`${file} is a symlink: forge does not edit it`);
  if (!existsSync(file)) return { doc: { mcpServers: {} }, key: "mcpServers" };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new ValidationError(`${file}: invalid JSON (${(err as Error).message})`);
  }
  if (!isRecord(raw)) throw new ValidationError(`${file} must be a JSON object`);
  const key = isRecord(raw["mcpServers"]) || !isRecord(raw["servers"]) ? "mcpServers" : "servers";
  if (raw[key] !== undefined && !isRecord(raw[key])) throw new ValidationError(`${file}: "${key}" must be an object`);
  return { doc: raw, key };
}

async function writeConfig(file: string, doc: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, { keepMode: true });
}

/** Add (or with `replace`, overwrite) one server in an MCP config file; other content is kept. */
export async function addMcpServer(file: string, name: string, server: Record<string, unknown>, opts: { replace?: boolean } = {}): Promise<{ replaced: boolean }> {
  if (!MCP_SERVER_NAME_RE.test(name)) throw new ValidationError(`MCP server name "${name}" must be letters, digits, - and _ (at most 64)`);
  const { doc, key } = await readConfig(file);
  const servers = (isRecord(doc[key]) ? doc[key] : {}) as Record<string, unknown>;
  const replaced = name in servers;
  if (replaced && !opts.replace) throw new ValidationError(`${file} already has an MCP server "${name}" (--force replaces it)`);
  doc[key] = { ...servers, [name]: server };
  await writeConfig(file, doc);
  return { replaced };
}

/** Remove one server; false when it was not there. */
export async function removeMcpServer(file: string, name: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const { doc, key } = await readConfig(file);
  const servers = doc[key];
  if (!isRecord(servers) || !(name in servers)) return false;
  delete servers[name];
  await writeConfig(file, doc);
  return true;
}
