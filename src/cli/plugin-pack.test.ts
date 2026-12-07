import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAgentDefinition } from "../agents/definitions.js";
import { convertSubagent } from "../plugins/subagent.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
let ws: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
const REVIEWER = "---\nname: reviewer\ndescription: Reviews changes\nmodel: claude-sonnet-5-5\ntools: [read_file, search_text]\nskills: [release-notes]\npreloadSkills: [release-notes]\ndelegates: [helper]\nprojectInstructions: true\nmaxTurns: 9\n---\nReview carefully.\n";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-pack-"));
  ws = join(dir, "ws");
  await put(join(ws, ".forge", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes\n---\nGroup by feature.\n");
  await put(join(ws, ".forge", "agents", "reviewer.md"), REVIEWER);
  await put(join(ws, ".forge", "agents", "helper.md"), "---\nname: helper\ndescription: Maps the repo\ntools: [repo_map]\nmodel: openai:gpt-5.4-mini\n---\nMap it.\n");
  await put(join(ws, ".forge", "workflows", "review.yaml"), "name: review\nnodes:\n  - id: r\n    agent: reviewer\n");
  await put(join(ws, ".forge", "evals", "smoke.yaml"), "name: smoke\nagent: reviewer\ncases: []\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge agents export / forge plugin pack (forge → Claude Code)", () => {
  it("exports agents as Claude Code subagents without widening them, and says what did not carry over", async () => {
    const io = testIo(ws);
    expect(await main(["agents", "export"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain(`exported reviewer → ${join(ws, ".claude", "agents", "reviewer.md")}`);
    expect(io.stdout.join("\n")).toContain("delegates (helper) left out");
    expect(io.stderr.join("\n")).toMatch(/skipped helper: it has no tools Claude Code knows/);
    const text = await readFile(join(ws, ".claude", "agents", "reviewer.md"), "utf8");
    expect(text).toMatch(/^---\n# Exported from a forge agent definition/);
    expect(text).toContain("tools: Read, Grep\n");
    expect(text).toContain("model: claude-sonnet-5-5\n");
    expect(text).toContain("skills:\n  - release-notes\n");
    // Round trip: importing the export gives the same tools back (nothing gained on the way).
    const back = parseAgentDefinition(convertSubagent(text).text);
    expect(back.tools).toEqual(["read_file", "search_text"]);
    expect(back.maxTurns).toBe(9);
    expect(await main(["agents", "export", "reviewer"], testIo(ws))).toBe(1); // exists: --force
  });

  it("packs a plugin that forge installs exactly as defined (and Claude Code's layout for Claude Code)", async () => {
    const pack = join(dir, "team-pack");
    const io = testIo(ws);
    expect(await main(["plugin", "pack", pack, "--name", "team-pack", "--description", "Our review team"], io)).toBe(0);
    expect(io.stdout[0]).toBe(`Packed team-pack into ${pack}: 1 skill(s), 2 agent(s), 1 workflow(s), 1 eval suite(s)`);
    expect(JSON.parse(await readFile(join(pack, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "team-pack", version: "0.1.0", description: "Our review team" });
    expect(await readFile(join(pack, "agents", "reviewer.md"), "utf8")).toContain("tools: Read, Grep");
    const other = join(dir, "other");
    await mkdir(join(other, ".forge"), { recursive: true });
    const add = testIo(other);
    expect(await main(["plugin", "add", pack], add)).toBe(0);
    // forge/agents wins over the exported agents/: the installed definition is the original, byte for byte.
    expect(await readFile(join(other, ".forge", "agents", "reviewer.md"), "utf8")).toBe(REVIEWER);
    expect(add.stdout.join("\n")).toContain("skills     release-notes");
    expect(add.stdout.join("\n")).toContain("workflows  review.yaml");
    expect(await main(["plugin", "pack", pack, "--name", "team-pack"], testIo(ws))).toBe(1); // not empty: --force
  });
});
