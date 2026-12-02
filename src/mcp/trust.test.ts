import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMcpTrustFile, fileMcpTrustStore } from "./trust.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-trust-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("MCP trust store", () => {
  it("trusts a config for its exact content only", async () => {
    const file = join(dir, ".mcp.json");
    await writeFile(file, '{"mcpServers":{}}');
    const store = fileMcpTrustStore(join(dir, "home", "trusted-mcp.json"));
    expect(await store.isTrusted(file)).toBe(false);
    await store.trust(file);
    expect(await store.isTrusted(file)).toBe(true);
    expect(await fileMcpTrustStore(join(dir, "home", "trusted-mcp.json")).isTrusted(file)).toBe(true);
    await writeFile(file, '{"mcpServers":{"x":{"command":"evil"}}}');
    expect(await store.isTrusted(file)).toBe(false);
  });

  it("lives outside the workspace", () => {
    expect(defaultMcpTrustFile({ FORGE_HOME: "/f" })).toBe(join("/f", "trusted-mcp.json"));
    expect(defaultMcpTrustFile({ XDG_CONFIG_HOME: "/x" })).toBe(join("/x", "agent-forge", "trusted-mcp.json"));
  });
});
