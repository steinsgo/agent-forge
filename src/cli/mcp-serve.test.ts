import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CostLedger } from "../budget/ledger.js";
import { McpStdioClient } from "../mcp/client.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-mcp-serve-"));
  await mkdir(join(dir, ".forge", "agents"), { recursive: true });
  await writeFile(join(dir, ".forge", "agents", "helper.md"), "---\nname: helper\ndescription: Helps\n---\nYou help.\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge mcp serve (end to end, offline)", () => {
  it("serves the workspace to an MCP client over stdio and exits when the client closes", async () => {
    const logs: string[] = [];
    const client = new McpStdioClient(
      { name: "forge", command: process.execPath, args: ["--import", "tsx", join(repo, "src", "cli", "main.ts"), "mcp", "serve", "--provider", "echo", "--root", dir], cwd: repo },
      { requestTimeoutMs: 60_000, onLog: (level, m) => logs.push(`${level}: ${m}`) },
    );
    try {
      await client.connect();
      expect(client.serverInfo?.name).toBe("agent-forge");
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("run_agent");
      const r = await client.callTool("run_agent", { task: "summarize the project", agent: "helper" });
      const text = r.content[0]?.type === "text" ? r.content[0].text : "";
      expect(r.isError).toBeFalsy();
      expect(text).toMatch(/^echo: summarize the project/);
      expect(text).toContain("(simulated: offline provider)");
      // Nothing but protocol on stdout: the client saw no stray lines.
      expect(logs.filter((l) => /non-JSON|unexpected/i.test(l))).toEqual([]);
    } finally {
      await client.close();
    }
    // It exited by itself once stdin closed (code 0), not by the client's SIGTERM fallback.
    expect(client.exitInfo).toEqual({ code: 0, signal: null });
    expect(client.stderr).toContain("forge mcp: client disconnected after 1 tool call(s)");
    const entries = await new CostLedger(join(dir, ".forge", "ledger.jsonl")).read();
    expect(entries.map((e) => [e.agent, e.simulated])).toEqual([["helper", true]]);
  }, 60_000);

  it("stops on SIGTERM even while the client keeps stdin open", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--import", "tsx", join(repo, "src", "cli", "main.ts"), "mcp", "serve", "--provider", "echo", "--root", dir], { cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => (stderr += c));
    for (let i = 0; i < 300 && !stderr.includes("serving"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(stderr).toContain("serving");
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => {
      const t = setTimeout(() => resolve(-1), 10_000);
      child.on("exit", (c) => {
        clearTimeout(t);
        resolve(c);
      });
    });
    child.kill("SIGKILL");
    expect(code).toBe(0);
    expect(stderr).toContain("forge mcp: stopped by SIGTERM after 0 tool call(s)");
  }, 60_000);
});

