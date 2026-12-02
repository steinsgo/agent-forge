import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventBus, type ForgeEvent } from "../../core/events.js";
import type { RunInfo } from "../../core/plugin.js";
import { normalizeToolOutput, type Tool, type ToolContext, type ToolResultValue } from "../../core/tool.js";

/** Test-only helpers for building skill directories in temp dirs. */

export function tempDir(prefix = "forge-skills-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export interface SkillFixture {
  name?: string;
  description?: string;
  /** Extra raw YAML lines appended to the frontmatter. */
  extra?: string;
  body?: string;
  files?: Record<string, string | Uint8Array>;
  /** Full SKILL.md text (overrides name/description/extra/body). */
  raw?: string;
}

/** Write `<root>/<dirName>/SKILL.md` (+ files); returns the skill directory. */
export async function writeSkill(root: string, dirName: string, fx: SkillFixture = {}): Promise<string> {
  const dir = join(root, dirName);
  await mkdir(dir, { recursive: true });
  const name = fx.name ?? dirName.split("/").pop() ?? dirName;
  const description = fx.description ?? `Handles ${name} tasks. Use when the user asks about ${name}.`;
  const extra = fx.extra ? `${fx.extra}\n` : "";
  const body = fx.body ?? `# ${name}\n\nStep-by-step instructions for ${name}.\n`;
  const text = fx.raw ?? `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${extra}---\n\n${body}`;
  await writeFile(join(dir, "SKILL.md"), text);
  for (const [rel, content] of Object.entries(fx.files ?? {})) {
    const file = join(dir, rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

/** A ToolContext / RunInfo pair on a fresh bus that records every event. */
export function harness(runId = "r", task = "") {
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  const emitter = bus.withContext({ traceId: "t", runId, agent: "a" });
  const ctx: ToolContext = { traceId: "t", runId, agent: "a", events: emitter };
  const run: RunInfo = { traceId: "t", runId, agent: "a", task, model: "claude-opus-5-5", events: emitter };
  return { bus, events, ctx, run };
}

export async function callTool(tools: Tool[], name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResultValue> {
  const tool = tools.find((t) => t.spec.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return normalizeToolOutput(await tool.run(input, ctx));
}
