import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultMcpTrustFile, fileMcpTrustStore, mcpConfigDigest } from "./trust.js";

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
    const a = mcpConfigDigest('{"mcpServers":{}}');
    const b = mcpConfigDigest('{"mcpServers":{"x":{"command":"evil"}}}');
    const store = fileMcpTrustStore(join(dir, "home", "trusted-mcp.json"));
    expect(await store.isTrusted(file, a)).toBe(false);
    await store.trust(file, a);
    expect(await store.isTrusted(file, a)).toBe(true);
    expect(await fileMcpTrustStore(join(dir, "home", "trusted-mcp.json")).isTrusted(file, a)).toBe(true);
    expect(await store.isTrusted(file, b)).toBe(false); // other content
    expect(await store.isTrusted(join(dir, "elsewhere", ".mcp.json"), a)).toBe(false); // other path
  });

  it("lives outside the workspace", () => {
    expect(defaultMcpTrustFile({ FORGE_HOME: "/f" })).toBe(join("/f", "trusted-mcp.json"));
    expect(defaultMcpTrustFile({ XDG_CONFIG_HOME: "/x" })).toBe(join("/x", "agent-forge", "trusted-mcp.json"));
  });
});
