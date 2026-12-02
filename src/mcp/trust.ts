import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Trust decisions for MCP config files, kept OUTSIDE the workspace (a cloned
 * repository must not be able to ship its own approval). A config is trusted
 * for its exact content: editing the file asks again. Callers pass the digest
 * of the bytes they actually parsed (see `mcpConfigDigest`), so what is checked
 * is what will be spawned; the key is the path as loaded (not its realpath), so
 * a symlink cannot borrow another file's approval.
 */
export interface McpTrustStore {
  isTrusted(file: string, digest: string): Promise<boolean>;
  trust(file: string, digest: string): Promise<void>;
}

/** sha256 of a config file's text. */
export function mcpConfigDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** `$FORGE_HOME/trusted-mcp.json`, else `$XDG_CONFIG_HOME/agent-forge/…`, else `~/.config/agent-forge/…`. */
export function defaultMcpTrustFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env["FORGE_HOME"]) return join(env["FORGE_HOME"], "trusted-mcp.json");
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "agent-forge", "trusted-mcp.json");
}

/** JSON file store mapping a config's absolute path to the sha256 of the content that was approved. */
export function fileMcpTrustStore(storeFile = defaultMcpTrustFile()): McpTrustStore {
  const load = async (): Promise<Record<string, string>> => {
    try {
      const raw = JSON.parse(await readFile(storeFile, "utf8")) as unknown;
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  return {
    async isTrusted(file, digest) {
      return (await load())[resolve(file)] === digest;
    },
    async trust(file, digest) {
      const all = await load();
      all[resolve(file)] = digest;
      await mkdir(dirname(storeFile), { recursive: true });
      const tmp = `${storeFile}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, storeFile);
    },
  };
}
