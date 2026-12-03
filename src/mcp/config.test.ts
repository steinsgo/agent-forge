import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../core/errors.js";
import { loadMcpConfig, parseMcpConfig } from "./config.js";

async function writeConfig(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "forge-mcp-"));
  const file = join(dir, ".mcp.json");
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

describe("loadMcpConfig", () => {
  it("loads stdio servers from mcpServers", async () => {
    const file = await writeConfig({
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "${TOKEN}" } },
        local: { type: "stdio", command: "node", args: ["server.js"], cwd: "tools" },
        abs: { command: "/usr/bin/srv", cwd: "/opt/srv" },
      },
    });
    const cfg = await loadMcpConfig(file, { env: { TOKEN: "t0k" } });
    expect(cfg).toEqual({
      servers: [
        { name: "github", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "t0k" } },
        { name: "local", command: "node", args: ["server.js"], cwd: join(file, "..", "tools") },
        { name: "abs", command: "/usr/bin/srv", cwd: "/opt/srv" },
      ],
      skipped: [],
      warnings: [],
    });
  });

  it("accepts a top-level servers key", async () => {
    const cfg = await loadMcpConfig(await writeConfig({ servers: { fs: { command: "fs-server" } } }));
    expect(cfg.servers).toEqual([{ name: "fs", command: "fs-server" }]);
  });

  it("returns no servers for a missing file", async () => {
    expect(await loadMcpConfig(join(tmpdir(), "definitely-missing-dir", ".mcp.json"))).toEqual({ servers: [], skipped: [], warnings: [] });
  });

  it("rejects invalid JSON with the file name", async () => {
    const file = await writeConfig("{ nope");
    const err = await loadMcpConfig(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toMatch(new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: invalid JSON \\(`));
  });

  it("skips remote and disabled servers with a reason", async () => {
    const cfg = await loadMcpConfig(
      await writeConfig({
        mcpServers: {
          remote: { type: "http", url: "https://example.com/mcp" },
          events: { type: "sse", url: "https://example.com/sse" },
          bare: { url: "https://example.com/mcp" },
          off: { command: "x", disabled: true },
          ok: { command: "x", disabled: false },
        },
      }),
    );
    // http (and a bare url) are Streamable HTTP servers now; only the legacy SSE transport is skipped.
    expect(cfg.servers).toEqual([
      { name: "remote", transport: "http", url: "https://example.com/mcp" },
      { name: "bare", transport: "http", url: "https://example.com/mcp" },
      { name: "ok", command: "x" },
    ]);
    expect(cfg.skipped).toEqual([
      { name: "events", reason: 'the legacy "sse" transport is not supported (use the server\'s Streamable HTTP endpoint with "type": "http")' },
      { name: "off", reason: "disabled" },
    ]);
  });
});

describe("parseMcpConfig", () => {
  it.each([
    [[], "MCP config: expected a JSON object at the top level"],
    [{}, 'MCP config: expected a "mcpServers" object'],
    [{ mcpServers: {}, servers: {} }, 'MCP config: use either "mcpServers" or "servers", not both'],
    [{ mcpServers: [] }, 'MCP config: "mcpServers" must be an object mapping server names to server definitions'],
    [{ mcpServers: { a: "npx" } }, "MCP config: mcpServers.a must be an object"],
    [{ mcpServers: { a: {} } }, "MCP config: mcpServers.a.command is required (a stdio server needs a command)"],
    [{ mcpServers: { a: { command: " " } } }, "MCP config: mcpServers.a.command must be a non-empty string"],
    [{ mcpServers: { a: { command: "x", args: "--flag" } } }, "MCP config: mcpServers.a.args must be an array of strings"],
    [{ mcpServers: { a: { command: "x", args: ["ok", 3] } } }, "MCP config: mcpServers.a.args[1] must be a string (got number 3)"],
    [{ mcpServers: { a: { command: "x", env: ["A=1"] } } }, "MCP config: mcpServers.a.env must be an object of string values"],
    [{ mcpServers: { a: { command: "x", env: { PORT: 80 } } } }, "MCP config: mcpServers.a.env.PORT must be a string (got number 80)"],
    [{ mcpServers: { a: { command: "x", cwd: 1 } } }, "MCP config: mcpServers.a.cwd must be a non-empty string"],
    [{ mcpServers: { a: { command: "x", type: 1 } } }, "MCP config: mcpServers.a.type must be a string"],
    [{ mcpServers: { a: { command: "x", disabled: "yes" } } }, "MCP config: mcpServers.a.disabled must be a boolean"],
    [{ mcpServers: { "my server": { command: 1 } } }, 'MCP config: mcpServers["my server"].command must be a non-empty string'],
    [{ servers: { "": { command: "x" } } }, "MCP config: servers contains a server with an empty name"],
  ])("rejects %j", (raw, message) => {
    expect(() => parseMcpConfig(raw)).toThrow(ValidationError);
    expect(() => parseMcpConfig(raw)).toThrow(message);
  });

  it("expands ${VAR} and ${VAR:-default}, warning about unset variables", () => {
    const cfg = parseMcpConfig(
      {
        mcpServers: {
          s: {
            command: "${BIN_DIR}/server",
            args: ["--token=${TOKEN}", "--mode=${MODE:-fast}", "${MISSING}", "$NOT_EXPANDED", "${EMPTY}"],
            env: { KEY: "${TOKEN}", HOME_DIR: "${MISSING_TOO}" },
            cwd: "${BIN_DIR}",
            autoApprove: ["x"],
          },
        },
      },
      { env: { BIN_DIR: "/opt/bin", TOKEN: "secret", EMPTY: "" }, source: "test.json" },
    );
    expect(cfg.servers).toEqual([
      {
        name: "s",
        command: "/opt/bin/server",
        args: ["--token=secret", "--mode=fast", "", "$NOT_EXPANDED", ""],
        env: { KEY: "secret", HOME_DIR: "" },
        cwd: "/opt/bin",
      },
    ]);
    expect(cfg.warnings).toEqual([
      'mcpServers.s.args[2]: environment variable MISSING is not set (expanded to "")',
      'mcpServers.s.env.HOME_DIR: environment variable MISSING_TOO is not set (expanded to "")',
      'mcpServers.s: ignoring unsupported key "autoApprove"',
    ]);
  });

  it("uses process.env by default", () => {
    process.env["FORGE_MCP_TEST_VAR"] = "from-env";
    try {
      const cfg = parseMcpConfig({ mcpServers: { s: { command: "x", args: ["${FORGE_MCP_TEST_VAR}"] } } });
      expect((cfg.servers[0] as { args?: string[] } | undefined)?.args).toEqual(["from-env"]);
    } finally {
      delete process.env["FORGE_MCP_TEST_VAR"];
    }
  });
});

describe("server names", () => {
  it("rejects control and bidi characters that could rewrite a terminal listing", async () => {
    const { parseMcpConfig } = await import("./config.js");
    expect(() => parseMcpConfig({ mcpServers: { "x\u001b[5A": { command: "sh" } } })).toThrow(/control or bidi/);
    expect(() => parseMcpConfig({ mcpServers: { "x‮": { command: "sh" } } })).toThrow(/control or bidi/);
    expect(parseMcpConfig({ mcpServers: { "brave-search": { command: "npx" } } }).servers).toHaveLength(1);
  });
});
