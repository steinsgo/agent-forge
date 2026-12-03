import { existsSync } from "node:fs";
import { join } from "node:path";
import { workspacePaths } from "../storage/workspace.js";
import { defaultSkillRoots, SkillRegistry } from "./registry.js";

export interface WorkspaceSkillsOptions {
  /** Include the skills bundled with agent-forge (default true). */
  bundled?: boolean;
  /** Include ~/.forge/skills (default true). */
  user?: boolean;
}

/** File that persists enabled/disabled state for a workspace's skills. */
export function skillStateFile(workspaceRoot: string): string {
  return join(workspacePaths(workspaceRoot).forgeDir, "skills.state.json");
}

/**
 * Registry for a workspace: project `.forge/skills` (highest precedence), user
 * `~/.forge/skills`, then bundled skills; discovered and with saved state applied.
 */
export async function openWorkspaceSkills(workspaceRoot: string, opts: WorkspaceSkillsOptions = {}): Promise<SkillRegistry> {
  const registry = new SkillRegistry();
  for (const root of defaultSkillRoots(workspaceRoot)) {
    if (root.label === "bundled" && opts.bundled === false) continue;
    if (root.label === "user" && opts.user === false) continue;
    if (existsSync(root.dir)) registry.addRoot(root.dir, { label: root.label, precedence: root.precedence, ...(root.within ? { within: root.within } : {}) });
  }
  await registry.discover();
  await registry.loadState(skillStateFile(workspaceRoot));
  return registry;
}
