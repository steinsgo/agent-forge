import type { Message, ModelRequest } from "../core/types.js";

/** Cap for one replayed tool result in a flattened transcript. */
const MAX_TOOL_RESULT_CHARS = 2_000;

export interface SkillFile {
  name: string;
  /** Absolute path of the skill's SKILL.md. */
  file: string;
}

export interface CliPromptOptions {
  /** Human name of the CLI, e.g. "Codex CLI". */
  label: string;
  /** Skills known to the workspace; those named in the instructions get their file path listed. */
  skills?: readonly SkillFile[];
  /** forge tools served to the CLI over MCP for this run (the rest stay unavailable). */
  bridged?: { server: string; tools: readonly string[] };
  /** false: the CLI runs without its own tools; the agent acts only through the bridged ones. */
  nativeTools?: false;
}

export interface CliPrompt {
  system: string;
  prompt: string;
}

/**
 * Turn a model request into what a headless agent CLI takes: one block of
 * instructions and one prompt.
 *
 * A CLI agent brings its own tools. forge's own tools (load_skill, remember,
 * delegate, workspace MCP tools…) reach it only through the tool bridge, when
 * the backend supports one; the note at the end says which are available and
 * which are not, and for skills where the files are — the agent can read
 * SKILL.md itself, which keeps progressive disclosure working on every vendor.
 */
export function renderCliPrompt(req: Pick<ModelRequest, "system" | "messages" | "tools">, opts: CliPromptOptions): CliPrompt {
  const base = req.system
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join("\n\n");
  // With load_skill bridged the agent loads skills through forge (tracked,
  // progressive); listing the files as well made it read each skill twice.
  const skillTool = opts.bridged?.tools.includes("load_skill") ?? false;
  // Without native tools the agent cannot read SKILL.md files itself either.
  const skillFiles = skillTool || opts.nativeTools === false ? "" : skillsNote(base, opts.skills ?? []);
  const notes = [adapterNote(req, opts.label, opts.bridged, opts.nativeTools !== false), skillFiles].filter(Boolean);
  return { system: [base, ...notes].filter(Boolean).join("\n\n"), prompt: renderMessages(req.messages) };
}

function adapterNote(req: Pick<ModelRequest, "tools">, label: string, bridged: CliPromptOptions["bridged"], native: boolean): string {
  const served = new Set(bridged?.tools ?? []);
  // Signatures, not just names: CLIs may load MCP schemas lazily, and agents
  // that guessed argument names (`skill_name`, `fact`) wasted a failed call.
  const available = (req.tools ?? []).filter((t) => served.has(t.name)).map(signature);
  const missing = (req.tools ?? []).map((t) => t.name).filter((n) => !served.has(n));
  const lines = [
    `# Runtime`,
    native
      ? `You are running inside ${label} and act through its built-in tools.`
      : bridged && available.length > 0
        ? `You are running inside ${label} without its built-in tools: act only through the orchestrator tools listed here.`
        : `You are running inside ${label} without any tools: answer from what you are given.`,
  ];
  if (bridged && available.length > 0) {
    lines.push(
      `These orchestrator tools are available as MCP tools from the server named "${bridged.server}" ` +
        `(in Claude Code: mcp__${bridged.server}__<name>): ${available.join(", ")}. Use them when the instructions above refer to them.`,
    );
  }
  if (missing.length > 0) {
    lines.push(
      `These orchestrator tools are mentioned above but are NOT available in this session: ${missing.join(", ")}.` +
        (native ? ` Use your built-in tools for reading, searching and editing files instead.` : ""),
    );
  }
  lines.push("Your final message is handed to the next step as the result of this task, so end with the complete answer, not a progress note.");
  return lines.join("\n");
}

/** `load_skill(name)`, `remember(text, kind?, importance?)` — required args first, optional ones marked. */
function signature(t: { name: string; inputSchema?: { properties?: Record<string, unknown>; required?: readonly string[] } }): string {
  const props = Object.keys(t.inputSchema?.properties ?? {});
  const required = new Set(t.inputSchema?.required ?? []);
  const args = [...props.filter((p) => required.has(p)), ...props.filter((p) => !required.has(p)).map((p) => `${p}?`)];
  return `${t.name}(${args.join(", ")})`;
}

function skillsNote(system: string, skills: readonly SkillFile[]): string {
  // Only skills the instructions actually mention: the index is already
  // relevance-capped, and listing every installed skill would undo that.
  const listed = skills.filter((s) => s.file && system.includes(s.name));
  if (listed.length === 0) return "";
  return [
    "# Skill files",
    "To load a skill, read its SKILL.md file (and any file it references, relative to that folder):",
    ...listed.map((s) => `- ${s.name}: ${s.file}`),
  ].join("\n");
}

/** A single user message is the prompt itself; longer histories become a labelled transcript. */
export function renderMessages(messages: readonly Message[]): string {
  const rendered = messages.map((m) => ({ role: m.role, text: renderBlocks(m) })).filter((m) => m.text);
  if (rendered.length === 0) return "";
  const last = rendered[rendered.length - 1] as { role: string; text: string };
  if (rendered.length === 1 && last.role === "user") return last.text;
  const history = rendered.slice(0, last.role === "user" ? -1 : undefined);
  const transcript = history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`).join("\n\n");
  const current = last.role === "user" ? last.text : "Continue from where the conversation left off.";
  return `Conversation so far:\n\n${transcript}\n\nCurrent request:\n\n${current}`;
}

function renderBlocks(m: Message): string {
  const parts: string[] = [];
  for (const b of m.content) {
    if (b.type === "text") parts.push(b.text);
    else if (b.type === "tool_use") parts.push(`[called tool ${b.name}]`);
    else if (b.type === "tool_result") {
      const body = b.content.length > MAX_TOOL_RESULT_CHARS ? `${b.content.slice(0, MAX_TOOL_RESULT_CHARS)}… [truncated]` : b.content;
      parts.push(`[tool result${b.isError ? " (error)" : ""}: ${body}]`);
    }
    // thinking and opaque blocks belong to another model and are not replayed
  }
  return parts.join("\n").trim();
}
