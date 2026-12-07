import { describe, expect, it } from "vitest";
import { parseAgentDefinition } from "../agents/definitions.js";
import { convertSubagent, forgeAgentName } from "./subagent.js";

describe("convertSubagent (Claude Code subagent → forge agent)", () => {
  it("maps tools, model aliases, skills and turns; keeps write/exec tools behind approval", () => {
    const r = convertSubagent(
      [
        "---",
        "name: code-reviewer",
        "description: Reviews diffs for bugs",
        "tools: Read, Grep, Glob, Bash(git diff *), WebFetch, mcp__github__get_pull_request",
        "model: sonnet",
        "effort: high",
        "maxTurns: 12",
        "skills: [review-checklist]",
        "memory: project",
        "permissionMode: bypassPermissions",
        "color: blue",
        "---",
        "Review the diff. Templates live in ${CLAUDE_PLUGIN_ROOT}/templates.",
      ].join("\n"),
      { source: "acme/agents/code-reviewer.md", pluginRoot: ".forge/plugins/acme" },
    );
    const def = parseAgentDefinition(r.text);
    expect(def.name).toBe("code-reviewer");
    expect(def.tools).toEqual(["read_file", "search_text", "list_files", "run_command"]);
    expect(def.mcp).toEqual(["github"]);
    expect(def.model).toBe("claude-sonnet-5-5");
    expect(def.effort).toBe("high");
    expect(def.maxTurns).toBe(12);
    expect(def.skills).toEqual(["review-checklist"]);
    expect(def.preloadSkills).toEqual(["review-checklist"]);
    expect(def.memory).toBe(true);
    expect(def.instructions).toContain(".forge/plugins/acme/templates");
    expect(r.text).not.toMatch(/permissionMode|bypassPermissions|color/);
    expect(r.notes.join("\n")).toMatch(/dropped: WebFetch/);
    expect(r.notes.join("\n")).toMatch(/run_command need approval/);
    expect(r.notes.join("\n")).toMatch(/ignored \(no forge meaning; never applied\): permissionMode, color/);
    expect(r.text.startsWith("---\n# Imported from a Claude Code subagent (acme/agents/code-reviewer.md)\n")).toBe(true);
  });

  it("gives an agent that lists no tools forge's read-only tools, honours disallowedTools, and drops inherit", () => {
    const none = convertSubagent("---\nname: helper\ndescription: x\nmodel: inherit\n---\nHelp.");
    expect(parseAgentDefinition(none.text).tools).toEqual(["read_file", "list_files", "search_text", "repo_map"]);
    expect(parseAgentDefinition(none.text).model).toBeUndefined();
    expect(none.notes[0]).toMatch(/lists no tools/);
    const limited = convertSubagent("---\nname: editor\ndescription: x\ntools: [Read, Edit, Write]\ndisallowedTools: Write\n---\nEdit.");
    // Edit and Write both map to write_file: disallowing Write takes it away.
    expect(parseAgentDefinition(limited.text).tools).toEqual(["read_file"]);
  });

  it("makes names forge can use and refuses files it cannot", () => {
    expect(forgeAgentName("Code Reviewer (strict)")).toBe("Code-Reviewer-strict");
    expect(() => forgeAgentName("::")).toThrow(/cannot make a forge agent name/);
    expect(() => convertSubagent("no frontmatter")).toThrow(/frontmatter/);
    expect(() => convertSubagent("---\ndescription: x\n---\nbody")).toThrow(/"name" is required/);
    expect(() => convertSubagent("---\nname: x\n---\n")).toThrow(/body .* is empty/);
  });

  it("reads frontmatter Claude Code accepts but strict YAML does not (unquoted colons in the description)", () => {
    const r = convertSubagent(
      [
        "---",
        "name: silent-failure-hunter",
        'description: Use this agent when reviewing error handling. Examples: <example>Context: Daisy finished a feature. user: "Check it"</example>',
        "tools: [Read, Grep]",
        "maxTurns: 9",
        "model: inherit",
        "---",
        "You audit error handling.",
      ].join("\n"),
    );
    const def = parseAgentDefinition(r.text);
    expect(def.description).toBe('Use this agent when reviewing error handling. Examples: <example>Context: Daisy finished a feature. user: "Check it"</example>');
    expect(def.tools).toEqual(["read_file", "search_text"]);
    expect(def.maxTurns).toBe(9);
    expect(def.model).toBeUndefined();
    // Without a readable name the original YAML error is what the user sees.
    expect(() => convertSubagent("---\ndescription: a: b\n---\nx")).toThrow(/invalid YAML/);
  });
});
