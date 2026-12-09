import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Forge } from "../forge.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

// ROADMAP 138 from the command line: `forge mcp search` and `forge mcp add <namespace/name>` against a
// stand-in for registry.modelcontextprotocol.io on this machine (FORGE_MCP_REGISTRY); nothing goes online.

const entry = (name: string, server: Record<string, unknown>, status = "active") => ({
  server: { name, description: "A server", version: "1.0.0", ...server },
  _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest: true } },
});
const ENTRIES = [
  entry("io.github.acme/weather", {
    description: "Forecasts \u001b[31mand alerts\u001b[0m",
    version: "2.1.0",
    remotes: [{ type: "streamable-http", url: "https://mcp.acme.dev/mcp", headers: [{ name: "Authorization", isRequired: true, isSecret: true, value: "Bearer {api_key}", variables: { api_key: { isRequired: true, isSecret: true, description: "Your Acme key" } } }] }],
    packages: [{ registryType: "npm", identifier: "@acme/weather-mcp", version: "2.1.0", transport: { type: "stdio" }, environmentVariables: [{ name: "ACME_API_KEY", isRequired: true, isSecret: true }, { name: "ACME_UNITS", description: "metric or imperial" }] }],
  }),
  entry("com.example/weather-sse", { description: "SSE only \u202etxt.exe \u009b2J", remotes: [{ type: "sse", url: "https://example.com/sse" }] }),
  entry("dev.old/weather", { remotes: [{ type: "streamable-http", url: "https://old.dev/mcp" }] }, "deprecated"),
  entry("ai.region/weather-eu", { remotes: [{ type: "streamable-http", url: "https://{host}/mcp", variables: { host: { isRequired: true, choices: ["eu.region.ai", "us.region.ai"] } } }] }),
];

const TAG = createHash("sha256").update("io.github.acme/weather").digest("hex").slice(0, 8).toUpperCase();
let dir: string;
let ws: string;
let registry: Server;
let base: string;
const requests: string[] = [];

function testIo(env: Record<string, string> = { FORGE_MCP_REGISTRY: base }): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: ws, env, color: false, stdout, stderr };
}
const config = async () => JSON.parse(await readFile(join(ws, ".forge", "mcp.json"), "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
const trusted = async () => {
  const forge = await Forge.open({ root: ws, provider: "echo", record: false, userSkills: false, trustMcp: async () => false });
  try {
    return await forge.mcpTrusted();
  } finally {
    await forge.close();
  }
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-mcp-registry-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge"), { recursive: true });
  vi.stubEnv("FORGE_HOME", join(dir, "home")); // the trust store lives here, not in the real ~/.config
  requests.length = 0;
  registry = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/v0.1/servers") {
      const q = url.searchParams.get("search") ?? "";
      return send(200, { servers: ENTRIES.filter((e) => e.server.name.includes(q)), metadata: { count: 4 } });
    }
    const m = /^\/v0\.1\/servers\/([^/]+)\/versions\/([^/]+)$/.exec(url.pathname);
    const hit = m ? ENTRIES.find((e) => e.server.name === decodeURIComponent(m[1] as string)) : undefined;
    return hit ? send(200, hit) : send(404, { title: "Not Found", status: 404, detail: "Server not found" });
  });
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => registry.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe("forge mcp search", () => {
  it("lists the closest names first, how forge can add each, and registry text made inert", async () => {
    const io = testIo();
    expect(await main(["mcp", "search", "weather"], io)).toBe(0);
    expect(requests).toEqual(["GET /v0.1/servers?search=weather&version=latest&limit=100"]);
    const lines = io.stdout.join("\n").split("\n");
    const row = (name: string) => lines.find((l) => l.startsWith(name)) ?? "";
    // Exact names first (active before deprecated), then longer names that start with the word.
    expect(lines.map((l) => l.split(/\s+/)[0] ?? "").filter((n) => n.includes("/"))).toEqual(["io.github.acme/weather", "dev.old/weather", "ai.region/weather-eu", "com.example/weather-sse"]);
    expect(row("io.github.acme/weather")).toMatch(/2\.1\.0 +remote, npm +Forecasts \\u001b\[31mand alerts\\u001b\[0m/);
    expect(row("dev.old/weather")).toContain("remote (deprecated)");
    expect(row("com.example/weather-sse")).toMatch(/1\.0\.0 +- +SSE only \\u202etxt\.exe \\u009b2J$/);
    expect(io.stdout.join("\n")).toContain('"-" means forge cannot add it, and forge mcp add says why');

    const json = testIo();
    expect(await main(["mcp", "search", "weather-eu", "--json"], json)).toBe(0);
    expect(JSON.parse(json.stdout.join("\n"))).toMatchObject({ servers: [{ name: "ai.region/weather-eu", ways: ["remote"] }], more: false });
    // --json too: bidi and C1 characters come out as \u escapes (the same JSON, inert on a terminal).
    const raw = testIo();
    expect(await main(["mcp", "search", "weather-sse", "--json"], raw)).toBe(0);
    expect(raw.stdout.join("\n")).not.toMatch(/[\u202e\u009b]/);
    expect(raw.stdout.join("\n")).toContain("\\u202e");
    expect((JSON.parse(raw.stdout.join("\n")) as { servers: { description: string }[] }).servers[0]?.description).toBe("SSE only \u202etxt.exe \u009b2J");
  });
});

describe("forge mcp add <namespace/name>", () => {
  it("adds the remote with its secret as a ${VAR}, and the config needs review again even if it was trusted", async () => {
    expect(await main(["mcp", "add", "filesystem"], testIo())).toBe(0);
    expect(await trusted()).toBe(true);
    const io = testIo();
    expect(await main(["mcp", "add", "io.github.acme/weather"], io)).toBe(0);
    expect(io.stdout).toEqual([
      "added weather in .forge/mcp.json from the MCP Registry: io.github.acme/weather 2.1.0",
      "  connects to remote https://mcp.acme.dev/mcp",
      `  set MCP_WEATHER_${TAG}_API_KEY where forge runs (secret) — Your Acme key`,
      "  registry entries are their publishers', not forge's: review it (forge mcp list), then forge mcp trust",
    ]);
    expect((await config()).mcpServers["weather"]).toEqual({ type: "http", url: "https://mcp.acme.dev/mcp", headers: { Authorization: `Bearer \${MCP_WEATHER_${TAG}_API_KEY}` } });
    expect(await trusted()).toBe(false);
    const list = testIo();
    expect(await main(["mcp", "list"], list)).toBe(0);
    expect(list.stderr.join("\n")).toContain("is not trusted yet: review everything below, then run `forge mcp trust`");
    expect(list.stdout.join("\n")).toContain("https://mcp.acme.dev/mcp");
  });

  it("--package takes the npm package pinned to its version; --name, --env and --json as usual", async () => {
    const io = testIo();
    expect(await main(["mcp", "add", "io.github.acme/weather", "--package", "--name", "acme", "--env", "ACME_UNITS=metric", "--json"], io)).toBe(0);
    const out = JSON.parse(io.stdout.join("\n")) as Record<string, unknown>;
    expect(out).toMatchObject({ name: "acme", kind: "npm", source: "npm package @acme/weather-mcp@2.1.0", trusted: false, registry: { name: "io.github.acme/weather", version: "2.1.0", status: "active" } });
    expect((await config()).mcpServers["acme"]).toEqual({ command: "npx", args: ["-y", "@acme/weather-mcp@2.1.0"], env: { ACME_API_KEY: "${ACME_API_KEY}", ACME_UNITS: "metric" } });
    expect(out["optional"]).toEqual([{ kind: "environment variable", name: "ACME_UNITS", description: "metric or imperial" }]);
  });

  it("explains what it needs, what it cannot add, and what does not exist", async () => {
    const needs = testIo();
    expect(await main(["mcp", "add", "ai.region/weather-eu"], needs)).toBe(1);
    expect(needs.stderr[0]).toBe("forge mcp: ai.region/weather-eu needs a value: --var host=… (one of: eu.region.ai, us.region.ai)");
    expect(await main(["mcp", "add", "ai.region/weather-eu", "--var", "host=eu.region.ai"], testIo())).toBe(0);
    expect((await config()).mcpServers["weather-eu"]).toEqual({ type: "http", url: "https://eu.region.ai/mcp" });

    const sse = testIo();
    expect(await main(["mcp", "add", "com.example/weather-sse"], sse)).toBe(1);
    expect(sse.stderr[0]).toBe("forge mcp: forge cannot add com.example/weather-sse: its remote uses the legacy SSE transport (forge connects over Streamable HTTP)");
    // A secret variable that is already set would be sent to this server: said so.
    const set = testIo({ FORGE_MCP_REGISTRY: base, [`MCP_ACME2_${TAG}_API_KEY`]: "sk-already" });
    expect(await main(["mcp", "add", "io.github.acme/weather", "--name", "acme2"], set)).toBe(0);
    expect(set.stdout).toContain(`  warning: MCP_ACME2_${TAG}_API_KEY is already set where forge runs: its value will be sent to this server`);
    const missing = testIo();
    expect(await main(["mcp", "add", "io.github.acme/nothing"], missing)).toBe(1);
    expect(missing.stderr[0]).toBe('forge mcp: the MCP Registry has no server "io.github.acme/nothing" (forge mcp search <word> finds names)');
    const old = testIo();
    expect(await main(["mcp", "add", "dev.old/weather"], old)).toBe(0);
    expect(old.stdout).toContain("  warning: the registry marks it deprecated");
  });

  it("keeps registry flags to registry servers, and the registry to https", async () => {
    const flag = testIo();
    expect(await main(["mcp", "add", "filesystem", "--var", "a=b"], flag)).toBe(1);
    expect(flag.stderr[0]).toBe("forge mcp: --var is for adding a server from the MCP Registry (forge mcp add <namespace/name>)");
    const cmd = testIo();
    expect(await main(["mcp", "add", "io.github.acme/weather", "--", "node", "x.js"], cmd)).toBe(1);
    expect(cmd.stderr[0]).toMatch(/is a registry server: it takes no command/);
    const plain = testIo({ FORGE_MCP_REGISTRY: "http://registry.example" });
    expect(await main(["mcp", "search", "weather"], plain)).toBe(1);
    expect(plain.stderr[0]).toBe("forge mcp: the MCP Registry URL must use https (http only for a registry on this machine)");
    expect(requests).toEqual([]);
  });
});
