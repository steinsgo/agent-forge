import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { stringify } from "yaml";
import { loadAgentDefinitions } from "../agents/definitions.js";
import { ValidationError } from "../core/errors.js";
import { PLUGIN_NAME_RE } from "../plugins/read.js";
import { SKILL_NAME_RE } from "../skills/types.js";
import { resolvePaths, type Command } from "./commands.js";
import { SKILL_TEMPLATE } from "./skill-commands.js";

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS = ["agent", "workflow", "eval", "skill", "plugin"] as const;

const yamlLine = (key: string, value: unknown) => stringify({ [key]: value }, { lineWidth: 0 }).trimEnd();

export function agentTemplate(name: string, description: string, opts: { model?: string } = {}): string {
  return `---
${yamlLine("name", name)}
${yamlLine("description", description)}
${opts.model ? yamlLine("model", opts.model) : "# model: claude-sonnet-5-5      # default: the workspace default (forge models lists ids)"}
tools: [read_file, list_files, search_text, repo_map]   # add write_file / run_command only if needed (they ask for approval)
skills: true            # the skills index; load_skill when a task matches (or a list of skill names)
memory: true            # recall + remember tools (auto: also extract memories after each run)
# projectInstructions: true   # the project's AGENTS.md / CLAUDE.md in the prompt (or a file path)
# preloadSkills: auto   # put the clearly best-matching skill in the prompt up front
# delegates: [helper]   # agents it may hand subtasks to
# mcp: [filesystem]     # MCP servers from forge mcp add
# maxTurns: 15
# effort: medium        # low, medium, high, xhigh, max
---
You are ${name}. ${description}

Work in small steps: look at the workspace before answering (repo_map, then
read_file with a line range), cite file paths, and say when you are unsure.
`;
}

export function workflowTemplate(name: string, agents: readonly string[]): string {
  const first = agents[0] ?? "assistant";
  const second = agents[1] ?? first;
  return `# ${name}: run with  forge workflow run ${name} "<task>"   (see docs/WORKFLOWS.md)
${yamlLine("name", name)}
description: draft, then review (edit the steps to fit)
concurrency: 2
nodes:
  - id: draft
    agent: ${first}
    prompt: "Work on this task and report what you found or wrote: {{task}}"
  - id: review
    agent: ${second}
    deps: [draft]
    prompt: |
      Task: {{task}}
      Review this draft; list concrete problems, or say LGTM:
      {{draft}}
# What the workflow is for: shown first on the run's trace page (copy buttons, image downloads)
# and printed by forge workflow run. A step that fails is stood in for by what it was given,
# marked partial. type: image shows pictures (a render: step draws a cover; see docs/WORKFLOWS.md).
outputs:
  - node: draft
    label: Draft
  - node: review
    label: Review
`;
}

export function evalTemplate(name: string, agent: string): string {
  return `# ${name}: run with  forge eval run ${name}   (see docs/EVALS.md)
# Each case is a task with checks; the run saves pass rate, cost and tokens for comparison.
${yamlLine("name", name)}
description: What these cases check
${yamlLine("agent", agent)}
# workflow: promote                 # or run a whole workflow (.forge/workflows) on each task and check
#                                   # what it delivered: - finalOutputs: all   (see docs/EVALS.md)
cases:
  - id: example
    task: List the top-level folders of this workspace.
    expect:
      - contains: ".forge"          # what a correct answer must contain
      - maxTurns: 6
      # - judge: "Names every top-level folder and nothing else."   # an LLM judge
      # - maxCostUsd: 0.05
`;
}

export function pluginFiles(name: string): Record<string, string> {
  const agent = `${name}-helper`;
  return {
    ".claude-plugin/plugin.json": `${JSON.stringify({ name, version: "0.1.0", description: `TODO: what ${name} adds`, author: { name: "TODO" } }, null, 2)}\n`,
    [`skills/${name}-howto/SKILL.md`]: SKILL_TEMPLATE(`${name}-howto`, `TODO: what this skill does and when to use it.`),
    [`agents/${agent}.md`]: `---
name: ${agent}
description: TODO — when Claude Code (or forge) should use this agent
tools: Read, Grep, Glob
model: sonnet
---
You are ${agent}. Describe how it works here.
`,
    [`forge/workflows/${name}.yaml`]: workflowTemplate(name, [agent]),
    [`forge/evals/${name}.yaml`]: evalTemplate(name, agent),
    "README.md": `# ${name}

A plugin in the Claude Code plugin format that forge installs too:

- \`skills/\` — skills (SKILL.md), used by Claude Code and forge
- \`agents/\` — subagents (Claude Code format; forge converts them on install)
- \`forge/workflows\`, \`forge/evals\` — forge extras, ignored by Claude Code
- \`.mcp.json\` — MCP servers, if the plugin has any (\`\${CLAUDE_PLUGIN_ROOT}\` points here)

Try it:

\`\`\`bash
forge plugin add ./${name}          # into a forge workspace
claude plugin validate ./${name}    # Claude Code's own check, if you have Claude Code
\`\`\`

Share it as a git repository (\`forge plugin add https://…/${name}.git\`), or list it in a
marketplace (\`.claude-plugin/marketplace.json\`).
`,
  };
}

async function writeNew(file: string, text: string, force: boolean): Promise<void> {
  if (existsSync(file) && !force) throw new ValidationError(`${file} already exists (--force overwrites it)`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}

export const newCommand: Command = {
  usage: "new agent|workflow|eval|skill|plugin <name> [--description text] [--model id] [--agent name] [--dir path] [--force]",
  summary: "Create a commented starting point: an agent, workflow, eval suite or skill in .forge/, or a plugin folder to share",
  help:
    "agent → .forge/agents/<name>.md · workflow → .forge/workflows/<name>.yaml (uses your first agents) · eval → .forge/evals/<name>.yaml (--agent picks\n" +
    "the agent under test) · skill → .forge/skills/<name>/SKILL.md · plugin → ./<name>/ (or --dir): a Claude Code-format plugin with a skill, a\n" +
    "subagent and forge extras, ready for `forge plugin add ./<name>` and for publishing as a git repository or in a marketplace.",
  options: { description: { type: "string" }, model: { type: "string", short: "m" }, agent: { type: "string", short: "a" }, dir: { type: "string" }, force: { type: "boolean" } },
  async run(args, io) {
    const [kind, name] = args.positionals;
    if (!kind || !(KINDS as readonly string[]).includes(kind)) throw new ValidationError(`forge new needs one of ${KINDS.join(", ")}, e.g. forge new agent reviewer`);
    if (!name) throw new ValidationError(`forge new ${kind} needs a name`);
    const force = Boolean(args.values["force"]);
    const paths = resolvePaths(args, io);
    const shown = (file: string) => relative(io.cwd, file) || file;
    const description = (args.values["description"] as string | undefined) ?? `TODO: what ${name} is for.`;
    const created: string[] = [];
    const json = Boolean(args.values["json"]);
    const say = (m: string) => {
      if (!json) io.out(m);
    };
    switch (kind) {
      case "agent": {
        if (!NAME_RE.test(name)) throw new ValidationError(`agent name must match ${NAME_RE}`);
        const file = join(paths.forgeDir, "agents", `${name}.md`);
        await writeNew(file, agentTemplate(name, description, { ...(args.values["model"] ? { model: String(args.values["model"]) } : {}) }), force);
        created.push(file);
        say(`Created ${shown(file)}. Try it: forge run --agent ${name} "<task>"`);
        break;
      }
      case "workflow": {
        if (!NAME_RE.test(name)) throw new ValidationError(`workflow name must match ${NAME_RE}`);
        const agents = (await loadAgentDefinitions(join(paths.forgeDir, "agents"))).agents.map((a) => a.name);
        const file = join(paths.forgeDir, "workflows", `${name}.yaml`);
        await writeNew(file, workflowTemplate(name, agents), force);
        created.push(file);
        say(`Created ${shown(file)}. Check it: forge workflow show ${name}`);
        break;
      }
      case "eval": {
        if (!NAME_RE.test(name)) throw new ValidationError(`suite name must match ${NAME_RE}`);
        const file = join(paths.forgeDir, "evals", `${name}.yaml`);
        await writeNew(file, evalTemplate(name, (args.values["agent"] as string | undefined) ?? "assistant"), force);
        created.push(file);
        say(`Created ${shown(file)}. Run it: forge eval run ${name}  (or turn a real run into a case: forge eval add ${name} --from-trace latest)`);
        break;
      }
      case "skill": {
        if (!SKILL_NAME_RE.test(name)) throw new ValidationError(`skill name must match ${SKILL_NAME_RE}`);
        const file = join(paths.skillsDir, name, "SKILL.md");
        await writeNew(file, SKILL_TEMPLATE(name, description), force);
        await mkdir(join(paths.skillsDir, name, "references"), { recursive: true });
        created.push(file);
        say(`Created ${shown(file)}. Check it: forge skills validate`);
        break;
      }
      case "plugin": {
        if (!PLUGIN_NAME_RE.test(name) || !NAME_RE.test(name)) throw new ValidationError(`plugin name must match ${NAME_RE}`);
        const dir = resolve(io.cwd, (args.values["dir"] as string | undefined) ?? name);
        if (existsSync(dir) && !force) throw new ValidationError(`${dir} already exists (--force writes into it)`);
        for (const [rel, text] of Object.entries(pluginFiles(name))) {
          await writeNew(join(dir, rel), text, force);
          created.push(join(dir, rel));
        }
        say(`Created plugin ${shown(dir)}/ (${created.length} files). Install it here: forge plugin add ${shown(dir)}`);
        break;
      }
    }
    if (json) io.out(JSON.stringify({ created }, null, 2));
    return 0;
  },
};
