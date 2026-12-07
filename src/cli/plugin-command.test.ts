import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-plugin-cli-"));
  await mkdir(join(dir, "ws", ".forge"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge plugin / forge agents import", () => {
  it("adds, lists and removes a plugin, saying what it skipped and what needs trust", async () => {
    const plugin = join(dir, "notes-plugin");
    await put(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "notes", version: "0.3.0", description: "Meeting notes" }));
    await put(join(plugin, "skills", "minutes", "SKILL.md"), "---\nname: minutes\ndescription: Turn a transcript into minutes\n---\nList decisions first.\n");
    await put(join(plugin, "agents", "scribe.md"), "---\nname: scribe\ndescription: Writes minutes\ntools: Read, Write\n---\nWrite minutes.\n");
    await put(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { calendar: { command: "npx", args: ["-y", "calendar-mcp"] } } }));
    await put(join(plugin, "commands", "minutes.md"), "Make minutes of $ARGUMENTS\n");
    const ws = join(dir, "ws");

    const add = testIo(ws);
    expect(await main(["plugin", "add", plugin], add)).toBe(0);
    const out = add.stdout.join("\n");
    expect(out).toContain("Installed notes 0.3.0 — Meeting notes");
    expect(out).toContain("skills     minutes");
    expect(out).toContain("agent      scribe (read_file, write_file)");
    expect(out).toContain("write_file need approval at run time");
    expect(out).toContain("MCP        calendar → .forge/mcp.json");
    expect(out).toContain("forge mcp trust");
    expect(out).toContain("skipped    1 slash command");

    const agents = testIo(ws);
    expect(await main(["agents"], agents)).toBe(0);
    expect(agents.stdout.join("\n")).toContain("scribe");

    const list = testIo(ws);
    expect(await main(["plugin", "list", "--json"], list)).toBe(0);
    expect((JSON.parse(list.stdout.join("")) as { name: string; mcpServers: string[] }[]).map((p) => [p.name, p.mcpServers])).toEqual([["notes", ["calendar"]]]);

    const again = testIo(ws);
    expect(await main(["plugin", "add", plugin], again)).toBe(1);
    expect(again.stderr.join("\n")).toMatch(/already installed/);

    const rm1 = testIo(ws);
    expect(await main(["plugin", "remove", "notes"], rm1)).toBe(0);
    expect(rm1.stdout.join("\n")).toMatch(/Removed notes: 3 item\(s\), MCP server\(s\) calendar/);
    expect(JSON.parse(await readFile(join(ws, ".forge", "mcp.json"), "utf8"))).toEqual({ mcpServers: {} });
  });

  it("imports Claude Code subagents from a folder, skipping names that are taken", async () => {
    const ws = join(dir, "ws");
    await put(join(ws, ".claude", "agents", "tester.md"), "---\nname: tester\ndescription: Runs tests\ntools: Bash, Read\nmodel: opus\n---\nRun the tests.\n");
    await put(join(ws, ".claude", "agents", "nested", "doc-writer.md"), "---\nname: doc-writer\ndescription: Writes docs\n---\nWrite docs.\n");
    await put(join(ws, ".claude", "agents", "broken.md"), "no frontmatter\n");
    await put(join(ws, ".forge", "agents", "doc-writer.md"), "---\nname: doc-writer\n---\nMine.\n");
    const io = testIo(ws);
    expect(await main(["agents", "import", join(ws, ".claude", "agents")], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("imported tester → .forge/agents/tester.md (run_command, read_file · claude-opus-5-5)");
    expect(io.stderr.join("\n")).toMatch(/skipped .*broken\.md: .*frontmatter/);
    expect(io.stderr.join("\n")).toMatch(/skipped .*doc-writer\.md: \.forge\/agents\/doc-writer\.md exists \(--force replaces it\)/);
    expect(await readFile(join(ws, ".forge", "agents", "doc-writer.md"), "utf8")).toContain("Mine.");
    const forced = testIo(ws);
    expect(await main(["agents", "import", join(ws, ".claude", "agents", "nested"), "--force"], forced)).toBe(0);
    expect(await readFile(join(ws, ".forge", "agents", "doc-writer.md"), "utf8")).toContain("Write docs.");
  });

  it("escapes control characters a plugin puts in its description, and follows symlinked subagent files", async () => {
    const plugin = join(dir, "esc");
    await put(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "esc", description: "tidy\r\u001b[2Kdocs\u001b[1A" }));
    await put(join(plugin, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidy docs\n---\nTidy.\n");
    const ws = join(dir, "ws");
    const add = testIo(ws);
    expect(await main(["plugin", "add", plugin], add)).toBe(0);
    const out = add.stdout.join("\n");
    expect(out).not.toMatch(/[\u001b\r]/);
    expect(out).toContain("tidy\\u000d\\u001b[2Kdocs\\u001b[1A");
    await put(join(dir, "real", "linked.md"), "---\nname: linked\ndescription: x\n---\nLinked.\n");
    await mkdir(join(dir, "agents-dir"), { recursive: true });
    const { symlink } = await import("node:fs/promises");
    await symlink(join(dir, "real", "linked.md"), join(dir, "agents-dir", "linked.md"));
    const imp = testIo(ws);
    expect(await main(["agents", "import", join(dir, "agents-dir")], imp)).toBe(0);
    expect(imp.stdout.join("\n")).toContain("imported linked");
  });
});
