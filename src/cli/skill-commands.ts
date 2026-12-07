import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { ValidationError } from "../core/errors.js";
import {
  hasSkillErrors,
  installSkills,
  isGitUrl,
  removeSkill,
  openWorkspaceSkills,
  renderSkillBody,
  skillLoadErrorText,
  skillStateFile,
  skillTokenReport,
  SKILL_NAME_RE,
  validateSkill,
  validateSkillDir,
} from "../skills/index.js";
import { skillUsage } from "../tracing/skill-usage.js";
import { relativeToWorkspace, shortWorkspacePath } from "../storage/workspace.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { formatTokens, style, table, truncate } from "./format.js";

// Front matter written by the YAML library, so any description (": ", " #", quotes, newlines) reads back as given.
export const SKILL_TEMPLATE = (name: string, description: string) => `---
${stringify({ name, description, tags: [], version: "0.1" }, { lineWidth: 0 }).trimEnd()}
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
  usage: "skills [list|usage [--days N]|show <name>|validate [dir]|new <name>|add <path|git-url>|remove <name>|enable <name>|disable <name>]",
  summary: "Manage skills and see their token cost per disclosure level",
  help:
    "Skills are discovered from .forge/skills (project), ~/.forge/skills (user) and the bundled skills/ directory.\n" +
    "L1 = index line always in the prompt, L2 = SKILL.md body (loaded on demand), L3 = resource files.\n" +
    "usage: how often each skill was loaded in the traces of the last --days (default 30), and which enabled skills were never loaded (their index lines cost tokens on every model call).",
  options: { description: { type: "string" }, all: { type: "boolean" }, only: { type: "string" }, force: { type: "boolean" }, days: { type: "string" } },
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
        root: paths.root,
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
      const ok = await removeSkill(name, paths.skillsDir, paths.root);
      io.out(ok ? `Removed project skill ${name}` : `No project skill named ${name} (bundled/user skills can only be disabled)`);
      return ok ? 0 : 1;
    }

    if (action === "validate" && name) {
      const dir = resolve(io.cwd, name);
      const { skill, issues } = await validateSkillDir(dir);
      // Paths in the workspace are shown relative to it; the JSON has the same shape as for all skills.
      const shown = issues.map((i) => ({ skill: skill?.name ?? shortWorkspacePath(paths.root, dir), level: i.level, code: i.code, message: relativeToWorkspace(paths.root, i.message) }));
      if (args.values["json"]) printJson(io, shown);
      else if (shown.length === 0) io.out("✓ no issues");
      else for (const i of shown) io.out(`${i.level === "error" ? style(io, "red", "error") : style(io, "yellow", "warning")} ${i.code}: ${i.message}`);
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
      const issues: { skill: string; level: string; code: string; message: string }[] = [];
      for (const s of registry.list({ includeDisabled: true })) {
        for (const i of validateSkill(s)) issues.push({ skill: s.name, level: i.level, code: i.code, message: i.message });
      }
      // A folder that did not load has no name yet: it is named by where it is.
      for (const e of registry.errors) issues.push({ skill: shortWorkspacePath(paths.root, e.dir), level: "error", code: "load", message: relativeToWorkspace(paths.root, skillLoadErrorText(e)) });
      if (args.values["json"]) printJson(io, issues);
      else io.out(issues.length ? table(["skill", "level", "code", "message"], issues.map((i) => [i.skill, i.level, i.code, truncate(i.message, 70)])) : "✓ all skills valid");
      return issues.some((i) => i.level === "error") ? 1 : 0;
    }

    if (action === "usage") {
      const days = args.values["days"] === undefined ? 30 : Number(args.values["days"]);
      if (!Number.isFinite(days) || days <= 0) throw new ValidationError("--days must be a positive number");
      const usage = await skillUsage(paths, { days });
      const byName = new Map(usage.skills.map((u) => [u.skill, u]));
      const report = skillTokenReport(registry);
      // Enabled skills nobody loaded: their index lines are paid for on every model call.
      const unused = report.rows.filter((r) => r.enabled && !byName.has(r.name));
      if (args.values["json"]) {
        printJson(io, { ...usage, unused: unused.map((r) => ({ skill: r.name, l1: r.l1 })) });
        return 0;
      }
      if (usage.traces === 0) {
        io.out(`No traces in the last ${days} days: run some agents first (forge run, forge chat, forge eval run).`);
        return 0;
      }
      const rows = [
        ...usage.skills.map((u) => {
          const r = report.rows.find((x) => x.name === u.skill);
          return [u.skill, r ? (r.enabled ? "yes" : style(io, "gray", "no")) : style(io, "gray", "removed"), r ? formatTokens(r.l1) : "—", String(u.loads), String(u.resourceReads), formatTokens(u.tokens), String(u.traces), u.lastUsed.slice(0, 16).replace("T", " ")];
        }),
        ...unused.map((r) => [r.name, "yes", formatTokens(r.l1), style(io, "yellow", "0"), "0", "0", "0", style(io, "gray", "never")]),
      ];
      io.out(table(["skill", "enabled", "L1 index", "loads", "files read", "tokens loaded", "traces", "last used"], rows));
      const cost = unused.reduce((n, r) => n + r.l1, 0);
      io.out(`\n${usage.traces} trace(s) in the last ${days} days.`);
      if (unused.length) {
        io.out(
          `${unused.length} enabled skill(s) were never loaded; their index lines add ~${formatTokens(cost)} tokens (est.) to every model call. ` +
            `Disable the ones you do not need: forge skills disable ${unused[0]?.name ?? "<name>"}`,
        );
      }
      return 0;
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
    for (const e of registry.errors) io.err(`${shortWorkspacePath(paths.root, e.dir)}: ${relativeToWorkspace(paths.root, skillLoadErrorText(e))}`);
    return 0;
  },
};
