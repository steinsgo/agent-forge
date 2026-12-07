import { describe, expect, it } from "vitest";
import { parseAgentDefinition } from "../agents/definitions.js";
import { convertSubagent, forgeAgentName } from "./subagent.js";

describe("convertSubagent (Claude Code subagent → forge agent)", () => {
  it("maps tools, model aliases, skills and turns; never grants more than Claude Code did", () => {
    const r = convertSubagent(
      [
        "---",
        "name: code-reviewer",
        "description: Reviews diffs for bugs",
        "tools: Read, Grep, Glob, Bash, Bash(git diff *), WebFetch, mcp__github__get_pull_request, mcp__docs",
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
    // One MCP tool is not widened to the whole server; a whole server (mcp__docs) is granted.
    expect(def.mcp).toEqual(["docs"]);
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
    expect(r.notes.join("\n")).toMatch(/limited to a pattern in Claude Code, so not granted here .*: Bash\(git diff \*\)/);
    expect(r.notes.join("\n")).toMatch(/single MCP tools are not granted .*: mcp__github__get_pull_request/);
    expect(r.notes.join("\n")).toMatch(/MCP tools run without forge's approval prompt: docs/);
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

  it("drops scoped grants instead of widening them, and maps a plugin's own MCP tool names", () => {
    const scoped = parseAgentDefinition(convertSubagent("---\nname: a\ndescription: x\ntools: Read, Bash(git status:*), Edit(docs/**)\n---\nBody").text);
    expect(scoped.tools).toEqual(["read_file"]);
    const disallowed = convertSubagent("---\nname: a\ndescription: x\ntools: Read, Bash\ndisallowedTools: Bash(rm:*)\n---\nBody");
    expect(parseAgentDefinition(disallowed.text).tools).toEqual(["read_file"]);
    expect(disallowed.notes.join("\n")).toMatch(/disallowedTools Bash\(rm:\*\): forge cannot forbid part of a tool, so run_command is not granted at all/);
    const own = convertSubagent("---\nname: a\ndescription: x\ntools: mcp__plugin_acme_acme-db__*\n---\nBody", { pluginName: "acme", pluginServers: ["acme-db"] });
    expect(parseAgentDefinition(own.text).mcp).toEqual(["acme-db"]);
  });

  it("never grants MCP servers Claude Code did not (sixteenth review, finding 6)", () => {
    const mcpOf = (front: string, opts: Parameters<typeof convertSubagent>[1] = {}) => {
      const c = convertSubagent(`---\nname: a\ndescription: x\n${front}\n---\nBody`, opts);
      return { mcp: parseAgentDefinition(c.text).mcp, notes: c.notes.join("\n") };
    };
    // A: a disallowed server is not granted.
    expect(mcpOf("tools: Read, mcp__github\ndisallowedTools: mcp__github").mcp).toBe(false);
    // B: forbidding one tool of a server takes the whole server away.
    const b = mcpOf("tools: mcp__github, mcp__linear\ndisallowedTools: mcp__github__delete_repository");
    expect(b.mcp).toEqual(["linear"]);
    expect(b.notes).toMatch(/forge cannot forbid one tool of a server, so github is not granted at all/);
    // C: "all servers but slack" cannot be said in forge, so no servers.
    const c = mcpOf("tools: Read, mcp__*\ndisallowedTools: mcp__slack");
    expect(c.mcp).toBe(false);
    expect(c.notes).toMatch(/no MCP server is granted/);
    // D/E: the plugin's own wildcard means the servers this install wrote, never every server.
    expect(mcpOf("tools: mcp__plugin_acme_*", { pluginName: "acme", pluginServers: ["db", "cache"] }).mcp).toEqual(["db", "cache"]);
    expect(mcpOf("tools: mcp__plugin_acme_", { pluginName: "acme", pluginServers: ["db"] }).mcp).toEqual(["db"]);
    const none = mcpOf("tools: Read, mcp__plugin_acme_*", { pluginName: "acme", pluginServers: [] });
    expect(none.mcp).toBe(false);
    expect(none.notes).toMatch(/MCP servers not granted: mcp__plugin_acme_\* \(the plugin installs no MCP server here\)/);
    // F: a plugin server that was not installed (e.g. a .mcp.json workspace) does not become the user's same-named one.
    const f = mcpOf("tools: Read, mcp__plugin_acme_github", { pluginName: "acme", pluginServers: [] });
    expect(f.mcp).toBe(false);
    expect(f.notes).toMatch(/the plugin's server github is not installed in this workspace/);
    // Other patterns are not guessed at.
    expect(mcpOf("tools: Read, mcp__git*").mcp).toBe(false);
  });
});

