import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import {
  hasSkillErrors,
  installSkills,
  isGitUrl,
  removeSkill,
  openWorkspaceSkills,
  renderSkillBody,
  skillStateFile,
  skillTokenReport,
  SKILL_NAME_RE,
  validateSkill,
  validateSkillDir,
} from "../skills/index.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { formatTokens, style, table, truncate } from "./format.js";

const SKILL_TEMPLATE = (name: string, description: string) => `---
name: ${name}
description: ${description}
tags: []
version: "0.1"
---
# ${name}

## When to use
Describe the situations this skill is for.

## Procedure
1. Step one.
2. Step two.

## Output format
Describe what the result should look like. Move long reference material into
\`references/\` files and link them here so they load only when needed.
`;

export const skillsCommand: Command = {
  usage: "skills [list|show <name>|validate [dir]|new <name>|add <path|git-url>|remove <name>|enable <name>|disable <name>]",
  summary: "Manage skills and see their token cost per disclosure level",
  help:
    "Skills are discovered from .forge/skills (project), ~/.forge/skills (user) and the bundled skills/ directory.\n" +
    "L1 = index line always in the prompt, L2 = SKILL.md body (loaded on demand), L3 = resource files.",
  options: { description: { type: "string" }, all: { type: "boolean" }, only: { type: "string" }, force: { type: "boolean" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const [action = "list", name] = args.positionals;

    if (action === "new") {
      if (!name || !SKILL_NAME_RE.test(name)) throw new ValidationError(`skill name must match ${SKILL_NAME_RE}`);
      const dir = join(paths.skillsDir, name);
      if (existsSync(dir)) throw new ValidationError(`${dir} already exists`);
      await mkdir(join(dir, "references"), { recursive: true });
      const description = (args.values["description"] as string | undefined) ?? `TODO: what ${name} does and when to use it.`;
      await writeFile(join(dir, "SKILL.md"), SKILL_TEMPLATE(name, description), "utf8");
      io.out(`Created ${join(dir, "SKILL.md")}`);
      return 0;
    }

    if (action === "add") {
      if (!name) throw new ValidationError("skills add needs a directory or git URL");
      const only = typeof args.values["only"] === "string" ? (args.values["only"] as string).split(",").map((x) => x.trim()) : undefined;
      const report = await installSkills(isGitUrl(name) ? name : resolve(io.cwd, name), paths.skillsDir, {
        ...(only ? { only } : {}),
        force: Boolean(args.values["force"]),
      });
      if (args.values["json"]) printJson(io, report);
      else {
        for (const i of report.installed) {
          io.out(`installed ${i.name} → ${i.dir}${i.warnings ? ` (${i.warnings} warnings: forge skills validate)` : ""}`);
          for (const l of i.droppedLinks ?? []) io.err(`  dropped symlink ${l}: it points outside the skill`);
        }
        for (const s of report.skipped) io.err(`skipped ${s.name}: ${s.reason}`);
      }
      return report.installed.length > 0 ? 0 : 1;
    }

    if (action === "remove") {
      if (!name) throw new ValidationError("skills remove needs a name");
      const ok = await removeSkill(name, paths.skillsDir);
      io.out(ok ? `Removed project skill ${name}` : `No project skill named ${name} (bundled/user skills can only be disabled)`);
      return ok ? 0 : 1;
    }

    if (action === "validate" && name) {
      const { issues } = await validateSkillDir(resolve(io.cwd, name));
      if (args.values["json"]) printJson(io, issues);
      else if (issues.length === 0) io.out("✓ no issues");
      else for (const i of issues) io.out(`${i.level === "error" ? style(io, "red", "error") : style(io, "yellow", "warning")} ${i.code}: ${i.message}`);
      return hasSkillErrors(issues) ? 1 : 0;
    }

    const registry = await openWorkspaceSkills(paths.root);

    if (action === "enable" || action === "disable") {
      if (!name || !registry.get(name)) throw new ValidationError(`unknown skill "${name ?? ""}"`);
      registry.setEnabled(name, action === "enable");
      await registry.saveState(skillStateFile(paths.root));
      io.out(`${action === "enable" ? "Enabled" : "Disabled"} ${name}`);
      return 0;
    }

    if (action === "show") {
      const skill = name ? registry.get(name) : undefined;
      if (!skill) throw new ValidationError(`unknown skill "${name ?? ""}"`);
      if (args.values["json"]) printJson(io, skill);
      else io.out(renderSkillBody(skill));
      return 0;
    }

    if (action === "validate") {
      let errors = 0;
      const rows: string[][] = [];
      for (const s of registry.list({ includeDisabled: true })) {
        const issues = validateSkill(s);
        errors += issues.filter((i) => i.level === "error").length;
        for (const i of issues) rows.push([s.name, i.level, i.code, truncate(i.message, 70)]);
      }
      for (const e of registry.errors) {
        errors++;
        rows.push([e.dir, "error", "parse", truncate(e.message, 70)]);
      }
      if (args.values["json"]) printJson(io, rows);
      else io.out(rows.length ? table(["skill", "level", "code", "message"], rows) : "✓ all skills valid");
      return errors > 0 ? 1 : 0;
    }

    if (action !== "list") throw new ValidationError(`unknown skills action "${action}"`);
    const report = skillTokenReport(registry);
    if (args.values["json"]) {
      printJson(io, report);
      return 0;
    }
    if (report.rows.length === 0) {
      io.out("No skills found. Create one with: forge skills new my-skill");
      return 0;
    }
    io.out(
      table(
        ["skill", "source", "enabled", "L1 index", "L2 body", "L3 files", "issues"],
        report.rows.map((r) => {
          const s = registry.get(r.name);
          const issues = s ? validateSkill(s).length : 0;
          return [r.name, r.source, r.enabled ? "yes" : style(io, "gray", "no"), formatTokens(r.l1), formatTokens(r.l2), formatTokens(r.l3), issues ? String(issues) : "-"];
        }),
      ),
    );
    const t = report.totals;
    io.out(
      `\nProgressive loading puts ${formatTokens(t.progressiveBaseline)} tokens in every prompt vs ${formatTokens(t.eagerBaseline)} if all bodies were inlined (${t.savingsPct}% less, est.).`,
    );
    for (const e of registry.errors) io.err(`${e.dir}: ${e.message}`);
    return 0;
  },
};
