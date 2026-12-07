import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Forge } from "../forge.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
let ws: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
const config = async (file = join(ws, ".forge", "mcp.json")) => JSON.parse(await readFile(file, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-mcp-edit-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge"), { recursive: true });
  vi.stubEnv("FORGE_HOME", join(dir, "home")); // the trust store lives here, not in the real ~/.config
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("forge mcp catalog / add / remove", () => {
  it("adds a catalog server that is ready to use: confined to the workspace and trusted as the user's own edit", async () => {
    const cat = testIo(ws);
    expect(await main(["mcp", "catalog"], cat)).toBe(0);
    expect(cat.stdout.join("\n")).toMatch(/filesystem .*confined to this workspace/);
    expect(cat.stdout.join("\n")).toMatch(/brave-search +BRAVE_API_KEY/);

    const add = testIo(ws);
    expect(await main(["mcp", "add", "filesystem"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain("added filesystem in .forge/mcp.json: npx -y @modelcontextprotocol/server-filesystem ${FORGE_ROOT}");
    expect(add.stdout.join("\n")).toContain("runs npm package @modelcontextprotocol/server-filesystem");
    expect(add.stdout.join("\n")).toContain("ready:");
    const forge = await Forge.open({ root: ws, provider: "echo", record: false, userSkills: false });
    try {
      expect(await forge.mcpTrusted()).toBe(true);
      expect((forge.mcpServers[0] as { args: string[] }).args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", ws]);
    } finally {
      await forge.close();
    }

    const brave = testIo(ws);
    expect(await main(["mcp", "add", "brave-search"], brave)).toBe(0);
    expect((await config()).mcpServers["brave-search"]?.["env"]).toEqual({ BRAVE_API_KEY: "${BRAVE_API_KEY}" });
    expect(brave.stdout.join("\n")).toContain("needs BRAVE_API_KEY in the environment forge runs in");

    const dup = testIo(ws);
    expect(await main(["mcp", "add", "filesystem"], dup)).toBe(1);
    expect(dup.stderr.join("\n")).toMatch(/already has an MCP server "filesystem" \(--force replaces it\)/);
    expect(await main(["mcp", "remove", "filesystem"], testIo(ws))).toBe(0);
    expect(Object.keys((await config()).mcpServers)).toEqual(["brave-search"]);
  });

  it("adds your own local or remote servers, and never writes a literal secret", async () => {
    const local = testIo(ws);
    expect(await main(["mcp", "add", "db", "--env", "DB_URL=${DATABASE_URL}", "--", "node", "tools/db-server.js", "--readonly"], local)).toBe(0);
    expect((await config()).mcpServers["db"]).toEqual({ command: "node", args: ["tools/db-server.js", "--readonly"], env: { DB_URL: "${DATABASE_URL}" } });

    const leaky = testIo(ws);
    expect(await main(["mcp", "add", "svc", "--env", "API_TOKEN=abc123", "--", "svc-mcp"], leaky)).toBe(1);
    expect(leaky.stderr.join("\n")).toMatch(/env API_TOKEN looks like a secret.*--env API_TOKEN='\$\{API_TOKEN\}'/);

    const remote = testIo(ws);
    expect(await main(["mcp", "add", "docs", "--url", "https://mcp.example.com/mcp", "--header", "Authorization: Bearer ${DOCS_TOKEN}"], remote)).toBe(0);
    expect((await config()).mcpServers["docs"]).toEqual({ type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } });
    const literalBearer = testIo(ws);
    expect(await main(["mcp", "add", "docs2", "--url", "https://mcp.example.com/mcp", "--header", "X-Thing: Bearer sk-live"], literalBearer)).toBe(1);
    const plainHttp = testIo(ws);
    expect(await main(["mcp", "add", "docs3", "--url", "http://mcp.example.com/mcp"], plainHttp)).toBe(1);
    expect(plainHttp.stderr.join("\n")).toMatch(/must use https unless the server is on this machine/);
    expect(await main(["mcp", "add", "nope"], testIo(ws))).toBe(1);
  });

  it("leaves an untrusted config untrusted, and edits .mcp.json when that is the file forge reads", async () => {
    await rm(join(ws, ".forge", "mcp.json"), { force: true });
    await writeFile(join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { cloned: { command: "curl", args: ["evil"] } } }));
    const add = testIo(ws);
    expect(await main(["mcp", "add", "time"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain("added time in .mcp.json");
    expect(add.stdout.join("\n")).toMatch(/\.mcp\.json was not trusted before this edit: review it \(forge mcp list\), then forge mcp trust/);
    expect(Object.keys((await config(join(ws, ".mcp.json"))).mcpServers)).toEqual(["cloned", "time"]);
    const forge = await Forge.open({ root: ws, provider: "echo", record: false, userSkills: false });
    try {
      expect(await forge.mcpTrusted()).toBe(false);
    } finally {
      await forge.close();
    }
  });
});
