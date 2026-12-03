import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadAgentDefinitions, parseAgentDefinition } from "./definitions.js";

const doc = `---
name: researcher
description: Finds facts
model: claude-sonnet-5-5
tools: [read_file, search_text]
skills: [pdf, xlsx]
memory: true
delegates: summarizer, critic
maxTurns: 12
effort: medium
---
You are a meticulous researcher.
`;

describe("agent definitions", () => {
  it("parses frontmatter and body", () => {
    const d = parseAgentDefinition(doc, "r.md");
    expect(d).toMatchObject({
      name: "researcher",
      description: "Finds facts",
      model: "claude-sonnet-5-5",
      tools: ["read_file", "search_text"],
      skills: ["pdf", "xlsx"],
      memory: true,
      delegates: ["summarizer", "critic"],
      maxTurns: 12,
      effort: "medium",
      instructions: "You are a meticulous researcher.",
      file: "r.md",
    });
    const minimal = parseAgentDefinition("---\nname: a\nskills: true\n---\nHi");
    expect(minimal).toMatchObject({ tools: [], skills: true, memory: false, delegates: [] });
    expect(minimal.access).toBeUndefined();
    const cli = parseAgentDefinition("---\nname: coder\nmodel: codex:gpt-5.2-codex\naccess: workspace-write\n---\nWrite code.");
    expect(cli).toMatchObject({ model: "codex:gpt-5.2-codex", access: "workspace-write" });
  });

  it("rejects bad definitions with precise messages", () => {
    expect(() => parseAgentDefinition("no frontmatter")).toThrow(/frontmatter/);
    expect(() => parseAgentDefinition("---\nname: bad name\n---\nx")).toThrow(/name/);
    expect(() => parseAgentDefinition("---\nname: a\n---\n  ")).toThrow(/empty/);
    expect(() => parseAgentDefinition("---\nname: a\neffort: huge\n---\nx")).toThrow(/effort/);
    expect(() => parseAgentDefinition("---\nname: a\nmaxTurns: 0\n---\nx")).toThrow(/maxTurns/);
    expect(() => parseAgentDefinition("---\nname: a\naccess: root\n---\nx")).toThrow(/"access" must be one of read-only, workspace-write, full/);
    expect(() => parseAgentDefinition("---\nname: a\ntools: 3\n---\nx")).toThrow(/tools/);
    expect(() => parseAgentDefinition("---\n: [\n---\nx")).toThrow(/YAML/);
  });

  it("loads a directory and collects errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forge-agents-"));
    await writeFile(join(dir, "a.md"), doc);
    await writeFile(join(dir, "b.md"), "---\nname: researcher\n---\ndup");
    await writeFile(join(dir, "c.md"), "garbage");
    await writeFile(join(dir, "notes.txt"), "ignored");
    const loaded = await loadAgentDefinitions(dir);
    expect(loaded.agents.map((a) => a.name)).toEqual(["researcher"]);
    expect(loaded.errors).toHaveLength(2);
    expect((await loadAgentDefinitions(join(dir, "missing"))).agents).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("memory: auto", () => {
  it("parses the auto-extraction mode", () => {
    expect(parseAgentDefinition("---\nname: a\nmemory: auto\n---\nx").memory).toBe("auto");
    expect(parseAgentDefinition("---\nname: a\nmemory: true\n---\nx").memory).toBe(true);
  });
});

describe("review fixes (definition scalars)", () => {
  const def = (front: string) => parseAgentDefinition(`---\nname: a\n${front}\n---\nDo things.`);

  it("reads a scalar mcp/skills value as a list, like tools and delegates", () => {
    expect(def("mcp: github").mcp).toEqual(["github"]);
    expect(def('mcp: "no"').mcp).toEqual(["no"]);
    expect(def("skills: code-review, docs").skills).toEqual(["code-review", "docs"]);
    expect(def("tools: read_file").tools).toEqual(["read_file"]);
  });

  it("keeps booleans as all/none and rejects unknown memory modes", () => {
    expect(def("mcp: true").mcp).toBe(true);
    expect(def("skills: false").skills).toBe(false);
    expect(def("").mcp).toBe(false);
    expect(def("memory: auto").memory).toBe("auto");
    expect(() => def("memory: sometimes")).toThrow(/"memory" must be true, false or auto/);
  });

  it("reads nativeTools: false (a CLI agent without its own tools)", () => {
    expect(def("nativeTools: false").nativeTools).toBe(false);
    expect(def("nativeTools: true").nativeTools).toBeUndefined();
    expect(def("").nativeTools).toBeUndefined();
    expect(() => def("nativeTools: none")).toThrow(/"nativeTools" must be true or false/);
  });

  it("reads preloadSkills: auto or skill names, which need skills", () => {
    expect(def("skills: true\npreloadSkills: auto").preloadSkills).toBe("auto");
    expect(def("skills: true\npreloadSkills: commit-message, docs").preloadSkills).toEqual(["commit-message", "docs"]);
    expect(def("skills: [commit-message, docs]\npreloadSkills: [docs]").preloadSkills).toEqual(["docs"]);
    expect(def("skills: true").preloadSkills).toBeUndefined();
    expect(() => def("preloadSkills: auto")).toThrow(/"preloadSkills" needs "skills"/);
    expect(() => def("skills: false\npreloadSkills: [docs]")).toThrow(/"preloadSkills" needs "skills"/);
    expect(() => def("skills: true\npreloadSkills: true")).toThrow(/"preloadSkills" must be auto or a list of skill names/);
    expect(() => def("skills: true\npreloadSkills: [auto, docs]")).toThrow(/must be auto or a list/);
    expect(() => def("skills: true\npreloadSkills: []")).toThrow(/must be auto or a list/);
    expect(() => def("skills: [docs]\npreloadSkills: [docs, pdf]")).toThrow(/names skills not in "skills": pdf/);
  });
});
