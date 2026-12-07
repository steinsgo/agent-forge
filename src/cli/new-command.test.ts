import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAgentDefinition } from "../agents/definitions.js";
import { parseEvalSuite } from "../evals/suite.js";
import { Forge } from "../forge.js";
import { buildWorkflow, loadWorkflowFiles } from "../orchestration/workflow-file.js";
import { readPluginDir } from "../plugins/read.js";
import { validateSkillDir } from "../skills/validate.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
let ws: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-new-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge new", () => {
  it("writes an agent, a workflow, an eval suite and a skill that forge loads as they are", async () => {
    const agent = testIo(ws);
    expect(await main(["new", "agent", "reviewer", "--description", "Reviews changes: bugs first", "--model", "claude-sonnet-5-5"], agent)).toBe(0);
    expect(agent.stdout[0]).toBe('Created .forge/agents/reviewer.md. Try it: forge run --agent reviewer "<task>"');
    const def = parseAgentDefinition(await readFile(join(ws, ".forge", "agents", "reviewer.md"), "utf8"));
    expect([def.name, def.description, def.model, def.tools]).toEqual(["reviewer", "Reviews changes: bugs first", "claude-sonnet-5-5", ["read_file", "list_files", "search_text", "repo_map"]]);

    expect(await main(["new", "workflow", "ship"], testIo(ws))).toBe(0);
    expect(await main(["new", "eval", "smoke", "--agent", "reviewer"], testIo(ws))).toBe(0);
    expect(await main(["new", "skill", "release-notes", "--description", "Write release notes"], testIo(ws))).toBe(0);

    const forge = await Forge.open({ root: ws, provider: "echo", record: false, userSkills: false, bundledSkills: false });
    try {
      expect(forge.definitionErrors).toEqual([]);
      forge.agent("reviewer");
      const { workflows, errors } = await loadWorkflowFiles(join(ws, ".forge", "workflows"));
      expect(errors).toEqual([]);
      const wf = buildWorkflow(workflows[0] as (typeof workflows)[number], (a) => forge.agent(a));
      expect(wf.layers).toEqual([["draft"], ["review"]]);
      expect(workflows[0]?.nodes.map((n) => n.agent)).toEqual(["reviewer", "reviewer"]);
    } finally {
      await forge.close();
    }
    const suite = parseEvalSuite(await readFile(join(ws, ".forge", "evals", "smoke.yaml"), "utf8"), "smoke.yaml");
    expect([suite.name, suite.agent, suite.cases.length]).toEqual(["smoke", "reviewer", 1]);
    const skill = await validateSkillDir(join(ws, ".forge", "skills", "release-notes"));
    expect(skill.issues.filter((i) => i.level === "error")).toEqual([]);

    const again = testIo(ws);
    expect(await main(["new", "agent", "reviewer"], again)).toBe(1);
    expect(again.stderr.join("\n")).toMatch(/already exists \(--force overwrites it\)/);
    expect(await main(["new", "agent", "bad name"], testIo(ws))).toBe(1);
    expect(await main(["new", "robot", "x"], testIo(ws))).toBe(1);
  });

  it("writes a plugin folder that forge installs (and Claude Code's layout)", async () => {
    const io = testIo(dir);
    expect(await main(["new", "plugin", "acme", "--root", ws], io)).toBe(0);
    expect(io.stdout[0]).toBe("Created plugin acme/ (6 files). Install it here: forge plugin add acme");
    const contents = await readPluginDir(join(dir, "acme"));
    expect(contents.manifest).toMatchObject({ name: "acme", version: "0.1.0" });
    expect(contents.skillDirs).toHaveLength(1);
    expect(contents.subagents).toHaveLength(1);
    expect(contents.workflows).toHaveLength(1);
    expect(contents.evals).toHaveLength(1);
    const add = testIo(dir);
    expect(await main(["plugin", "add", "acme", "--root", ws], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain("agent      acme-helper (read_file, search_text, list_files · claude-sonnet-5-5)");
    const forge = await Forge.open({ root: ws, provider: "echo", record: false, userSkills: false, bundledSkills: false });
    try {
      const { workflows } = await loadWorkflowFiles(join(ws, ".forge", "workflows"));
      buildWorkflow(workflows[0] as (typeof workflows)[number], (a) => forge.agent(a));
      expect(forge.skills.get("acme-howto")).toBeDefined();
    } finally {
      await forge.close();
    }
  });
});
