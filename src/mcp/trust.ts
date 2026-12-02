import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Trust decisions for MCP config files, kept OUTSIDE the workspace (a cloned
 * repository must not be able to ship its own approval). A config is trusted
 * for its exact content: editing the file asks again.
 */
export interface McpTrustStore {
  isTrusted(file: string): Promise<boolean>;
  trust(file: string): Promise<void>;
}

/** `$FORGE_HOME/trusted-mcp.json`, else `$XDG_CONFIG_HOME/agent-forge/…`, else `~/.config/agent-forge/…`. */
export function defaultMcpTrustFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env["FORGE_HOME"]) return join(env["FORGE_HOME"], "trusted-mcp.json");
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "agent-forge", "trusted-mcp.json");
}

async function digestOf(file: string): Promise<{ key: string; digest: string }> {
  const [key, text] = await Promise.all([realpath(file), readFile(file)]);
  return { key, digest: createHash("sha256").update(text).digest("hex") };
}

/** JSON file store mapping a config's real path to the sha256 of the content that was approved. */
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
    async isTrusted(file) {
      const { key, digest } = await digestOf(file);
      return (await load())[key] === digest;
    },
    async trust(file) {
      const { key, digest } = await digestOf(file);
      const all = await load();
      all[key] = digest;
      await mkdir(dirname(storeFile), { recursive: true });
      const tmp = `${storeFile}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, storeFile);
    },
  };
}
