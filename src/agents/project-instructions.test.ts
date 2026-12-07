import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "../core/types.js";
import { Forge } from "../forge.js";
import { convertSubagent } from "../plugins/subagent.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { parseAgentDefinition } from "./definitions.js";
import { PROJECT_INSTRUCTIONS_MAX_CHARS, readProjectInstructions } from "./project-instructions.js";

let dir: string;
let ws: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-pi-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge", "agents"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function systemOf(agentFrontmatter: string): Promise<{ labels: string[]; text: string; warnings: string[] }> {
  await writeFile(join(ws, ".forge", "agents", "dev.md"), `---\nname: dev\n${agentFrontmatter}\n---\nYou develop.\n`);
  const provider = new ScriptedProvider(["done"]);
  const forge = await Forge.open({ root: ws, provider, record: false, userSkills: false, bundledSkills: false });
  const warnings: string[] = [];
  forge.bus.on("log", (e) => {
    if (e.type === "log" && e.level === "warn") warnings.push(e.message);
  });
  try {
    expect((await forge.run("dev", "go")).status).toBe("ok");
  } finally {
    await forge.close();
  }
  const req = provider.calls[0] as ModelRequest;
  return { labels: req.system.map((s) => s.label ?? ""), text: req.system.map((s) => s.text).join("\n---\n"), warnings };
}

describe("project instructions (AGENTS.md / CLAUDE.md)", () => {
  it("puts AGENTS.md right after the agent's own instructions, CLAUDE.md when there is no AGENTS.md", async () => {
    await writeFile(join(ws, "CLAUDE.md"), "Use pnpm, never npm.\n");
    let s = await systemOf("projectInstructions: true");
    expect(s.labels).toEqual(["instructions", "project-instructions"]);
    expect(s.text).toContain("# Project instructions (CLAUDE.md)\n\nUse pnpm, never npm.");
    await writeFile(join(ws, "AGENTS.md"), "Run tests with make test.\n");
    s = await systemOf("projectInstructions: true");
    expect(s.text).toContain("# Project instructions (AGENTS.md)\n\nRun tests with make test.");
    expect(s.text).not.toContain("pnpm");
    // Off unless asked for.
    expect((await systemOf("description: x")).labels).toEqual(["instructions"]);
  });

  it("reads a named file, cuts very long files, and never reads outside the workspace or a secret file", async () => {
    await mkdir(join(ws, "docs"), { recursive: true });
    await writeFile(join(ws, "docs", "agent-rules.md"), "Rule one.\n");
    expect((await systemOf("projectInstructions: docs/agent-rules.md")).text).toContain("(docs/agent-rules.md)\n\nRule one.");

    await writeFile(join(ws, "AGENTS.md"), "x".repeat(PROJECT_INSTRUCTIONS_MAX_CHARS + 10));
    const long = await systemOf("projectInstructions: true");
    expect(long.text).toContain("[… AGENTS.md continues; read it with read_file if you need the rest]");
    expect(long.warnings.join("\n")).toMatch(/AGENTS\.md is over 32000 characters/);

    await writeFile(join(dir, "outside.md"), "secret plans");
    await rm(join(ws, "AGENTS.md"));
    await symlink(join(dir, "outside.md"), join(ws, "AGENTS.md"));
    const escaped = await systemOf("projectInstructions: true");
    expect(escaped.labels).toEqual(["instructions"]);
    expect(escaped.warnings.join("\n")).toMatch(/AGENTS\.md points outside the workspace/);
    await expect(readProjectInstructions(ws, ".env")).rejects.toThrow(/looks like a secret file/);
    expect(() => parseAgentDefinition("---\nname: a\nprojectInstructions: ../notes.md\n---\nx")).toThrow(/"projectInstructions" must be true, false or a path inside the workspace/);
  });

  it("is on for converted Claude Code subagents unless they opt out (omitClaudeMd)", () => {
    expect(parseAgentDefinition(convertSubagent("---\nname: a\ndescription: x\n---\nBody").text).projectInstructions).toBe(true);
    expect(parseAgentDefinition(convertSubagent("---\nname: a\ndescription: x\nomitClaudeMd: true\n---\nBody").text).projectInstructions).toBeUndefined();
  });
});
