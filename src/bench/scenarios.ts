import type { AgentSpec } from "../agents/agent.js";
import { AgentRuntime } from "../agents/runtime.js";
import { presetContextPolicy, type ContextPresetName } from "../context/index.js";
import { EventBus } from "../core/events.js";
import type { ContextPolicy } from "../core/plugin.js";
import { defineTool, requireString, type Tool } from "../core/tool.js";
import { totalInputTokens, type Message, type ModelRequest } from "../core/types.js";
import { InMemoryStore, memoryPlugin } from "../memory/index.js";
import { delegateTool } from "../orchestration/patterns.js";
import { DEFAULT_MODEL } from "../pricing/models.js";
import { ScriptedProvider, type ScriptedReply } from "../providers/scripted.js";
import { bundledSkillsDir, createSkill, SkillRegistry, skillsPlugin } from "../skills/index.js";
import { fillerSentence, fillerSentenceZh, mulberry32, syntheticFacts, syntheticFactsZh, syntheticSkill, syntheticSource } from "./synthetic.js";

/**
 * Offline, deterministic token-savings benchmarks. Every scenario runs the real
 * agent-forge modules (runtime, skills, context manager, memory, delegation)
 * against a ScriptedProvider whose replies are fixed, so the only thing that
 * changes between variants is the technique being measured. Token counts are
 * agent-forge's heuristic estimates; prompt caching is simulated; costs use
 * list prices for the benchmark model.
 */

export type BenchScale = "quick" | "full";

export interface VariantResult {
  variant: string;
  /** Variants are compared with the baseline of the same group (e.g. catalog size). */
  group?: string;
  calls: number;
  /** Σ over model calls of prompt tokens (uncached + cache read + cache write). */
  promptTokens: number;
  peakPromptTokens: number;
  outputTokens: number;
  costUsd: number;
  extra: Record<string, number | string>;
}

export interface ScenarioResult {
  id: string;
  title: string;
  measures: string;
  baseline: string;
  variants: VariantResult[];
  notes: string[];
}

export interface BenchOptions {
  scale?: BenchScale;
  model?: string;
}

interface Meter {
  result(variant: string, extra?: Record<string, number | string>): VariantResult;
}

function meter(bus: EventBus, agentFilter?: (agent: string | undefined) => boolean): Meter {
  let calls = 0;
  let prompt = 0;
  let peak = 0;
  let out = 0;
  let cost = 0;
  bus.on("model.response", (e) => {
    if (agentFilter && !agentFilter(e.agent)) return;
    const p = totalInputTokens(e.usage);
    calls++;
    prompt += p;
    peak = Math.max(peak, p);
    out += e.usage.outputTokens;
    cost += e.costUsd;
  });
  return {
    result: (variant, extra = {}) => ({ variant, calls, promptTokens: prompt, peakPromptTokens: peak, outputTokens: out, costUsd: cost, extra }),
  };
}

function toolUse(id: string, name: string, input: Record<string, unknown>): ScriptedReply {
  return { content: [{ type: "tool_use", id, name, input }] };
}

function toolResultsIn(req: ModelRequest): number {
  let n = 0;
  for (const m of req.messages) for (const b of m.content) if (b.type === "tool_result") n++;
  return n;
}

/** In-memory "read_file" over generated sources (no disk I/O, deterministic). */
function virtualReadFile(files: Map<string, string>): Tool {
  return defineTool(
    {
      name: "read_file",
      description: "Read a file from the project.",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
    (input) => {
      const path = requireString(input, "path");
      const text = files.get(path);
      return text ?? { content: `No such file: ${path}`, isError: true };
    },
  );
}

const noteTool = defineTool(
  {
    name: "write_note",
    description: "Append a short working note.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  () => "noted",
);

// ---------------------------------------------------------------------------
// S1 — Skills: eager inlining vs progressive disclosure
// ---------------------------------------------------------------------------

async function skillsScenario(scale: BenchScale, model: string): Promise<ScenarioResult> {
  const sizes = scale === "quick" ? [6, 20] : [6, 30, 100];
  const variants: VariantResult[] = [];
  const diff = defineTool(
    { name: "show_diff", description: "Show the staged diff.", inputSchema: { type: "object", properties: {} } },
    () => syntheticSource(7, 150),
  );
  for (const size of sizes) {
    const registry = new SkillRegistry().addRoot(bundledSkillsDir(), { label: "bundled", precedence: 10 });
    await registry.discover();
    for (let i = 0; registry.list().length < size; i++) {
      const s = syntheticSkill(i, 700);
      registry.add(createSkill({ name: s.name, description: s.description, body: s.body, source: "synthetic" }));
    }
    for (const mode of ["eager", "progressive", "progressive + auto-preload"] as const) {
      const bus = new EventBus();
      const m = meter(bus);
      let firstSystem = 0;
      bus.on("model.request", (e) => {
        if (e.turn === 1) firstSystem = Object.entries(e.segments).filter(([k]) => k.startsWith("system:")).reduce((a, [, v]) => a + v, 0);
      });
      const provider = new ScriptedProvider((req) => {
        const n = toolResultsIn(req);
        const preloaded = req.system.some((b) => b.text.includes('<skill name="commit-message"'));
        const needsLoad = mode !== "eager" && !preloaded;
        if (needsLoad && n === 0) return toolUse("s0", "load_skill", { name: "commit-message" });
        const work = needsLoad ? n - 1 : n;
        if (work < 3) return toolUse(`d${n}`, "show_diff", {});
        return "fix(http): retry idempotent requests with exponential backoff";
      });
      const agent: AgentSpec = {
        name: "committer",
        instructions: "You write excellent commit messages for the staged changes.",
        model,
        tools: [diff],
        plugins: [skillsPlugin(registry, mode === "eager" ? { mode: "eager" } : { mode: "progressive", autoPreload: mode !== "progressive" })],
      };
      await new AgentRuntime({ provider, bus }).run(agent, "Write a commit message for the staged change (adds HTTP retries).");
      variants.push({ ...m.result(mode, { "system tokens (call 1)": firstSystem }), group: `${size} skills` });
    }
  }
  return {
    id: "skills",
    title: "Skills: eager inlining vs progressive disclosure",
    measures: "One 4–5 call task that needs 1 skill, with catalogs of different sizes. Eager puts every SKILL.md body in the system prompt; progressive puts one index line per skill and loads the needed body with load_skill.",
    baseline: "eager",
    variants,
    notes: [
      "Progressive costs one extra model call (the load_skill round trip) but the system prompt stays small as the catalog grows.",
      "Auto-preload puts the single clearly-best-matching skill (BM25 score ≥ 1.5 and ≥ 1.5× the runner-up) into the prompt up front, removing that round trip.",
      "Eager prompt size grows linearly with catalog size even though the task needs one skill.",
    ],
  };
}

// ---------------------------------------------------------------------------
// S2 — Long tool session: context policies
// ---------------------------------------------------------------------------

function longSessionFiles(scale: BenchScale): { files: Map<string, string>; reads: string[] } {
  const count = scale === "quick" ? 16 : 40;
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) files.set(`src/mod${i}.ts`, syntheticSource(100 + i, i % 13 === 5 ? 12_000 : 2_500));
  const reads: string[] = [];
  for (let i = 0; i < count; i++) {
    reads.push(`src/mod${i}.ts`);
    if (i % 5 === 4) reads.push(`src/mod${i - 3}.ts`); // re-read an earlier file
  }
  return { files, reads };
}

async function runLongSession(scale: BenchScale, model: string, policy: ContextPolicy | undefined, caching: boolean) {
  const { files, reads } = longSessionFiles(scale);
  const bus = new EventBus();
  const m = meter(bus);
  let compactions = 0;
  let saved = 0;
  let cacheWrites = 0;
  let rewrites = 0;
  bus.on("model.response", (e) => {
    cacheWrites += e.usage.cacheWriteTokens;
  });
  bus.on("context.compact", (e) => {
    compactions++;
    saved += Math.max(0, e.beforeTokens - e.afterTokens);
    if (e.strategy === "clear" || e.strategy === "summarize") rewrites++;
  });
  const provider = new ScriptedProvider((req) => {
    const n = toolResultsIn(req);
    // The model keeps reading; tool results it has already seen may have been compacted.
    const next = reads[n];
    if (next) return toolUse(`r${n}`, "read_file", { path: next });
    return "Summary: the modules implement scoring helpers; see mod3 and mod12 for the clamping logic.";
  });
  const agent: AgentSpec = {
    name: "explorer",
    instructions: "You explore the codebase file by file and then summarize it.",
    model,
    tools: [virtualReadFile(files)],
    maxTurns: reads.length + 2,
    promptCaching: caching,
    ...(policy ? { context: policy } : {}),
  };
  await new AgentRuntime({ provider, bus }).run(agent, "Read every module and summarize the codebase.");
  return { m, compactions, saved, cacheWrites, rewrites };
}

async function contextScenario(scale: BenchScale, model: string): Promise<ScenarioResult> {
  const variants: VariantResult[] = [];
  for (const preset of ["off", "light", "balanced", "aggressive"] as ContextPresetName[]) {
    const { m, compactions, saved, cacheWrites, rewrites } = await runLongSession(scale, model, presetContextPolicy(preset), true);
    variants.push(m.result(preset, { "compaction events": compactions, "history rewrites": rewrites, "tokens removed": saved, "cache writes": cacheWrites }));
  }
  const { reads } = longSessionFiles(scale);
  return {
    id: "context",
    title: "Long tool session: context policies",
    measures: `An agent reads ${reads.length} files one per turn (~2.5k tokens each, two ~12k-token files, every 5th read repeats an earlier file), then answers. Same scripted behaviour under each context preset; prompt caching on.`,
    baseline: "off",
    variants,
    notes: [
      "light: truncate results >8k tokens + dedupe; clears old results only above 150k.",
      "balanced: truncate >4k + dedupe; above 100k clear all but the last 3 results (down to ~60k).",
      "aggressive: truncate >2k + dedupe; above 40k clear all but the last 2, then extractive summary of old turns.",
      "Clearing/summarizing rewrites history and invalidates the cached prefix after the edit point, so the presets do it rarely and in batches (down to a target level): 'history rewrites' counts those passes. Truncation and dedupe only touch the newest results and never invalidate the cache.",
      "Cache writes are dominated by each turn's new tool output (billed at 1.25x input once, then read at 0.05x), which no policy can avoid; extra batching (clearAtLeastTokens 10k–20k) measured no further gain.",
    ],
  };
}

// ---------------------------------------------------------------------------
// S3 — Sub-agent isolation (delegate) vs doing it all in one context
// ---------------------------------------------------------------------------

async function delegationScenario(scale: BenchScale, model: string): Promise<ScenarioResult> {
  const count = scale === "quick" ? 8 : 20;
  const files = new Map<string, string>();
  for (let i = 0; i < count; i++) files.set(`docs/part${i}.md`, syntheticSource(300 + i, 2_000));
  const paths = [...files.keys()];
  const workTurns = 5;
  const variants: VariantResult[] = [];

  // A) single agent reads everything, then keeps working with all of it in context.
  {
    const bus = new EventBus();
    const all = meter(bus);
    const provider = new ScriptedProvider((req) => {
      const n = toolResultsIn(req);
      if (n < count) return toolUse(`r${n}`, "read_file", { path: paths[n] });
      if (n < count + workTurns) return toolUse(`w${n}`, "write_note", { text: `step ${n - count}` });
      return "Done: report written.";
    });
    await new AgentRuntime({ provider, bus }).run(
      { name: "solo", instructions: "You research and then write.", model, tools: [virtualReadFile(files), noteTool], maxTurns: count + workTurns + 2 },
      "Read all parts, then write the report in steps.",
    );
    variants.push(all.result("single agent", { "lead peak prompt": all.result("x").peakPromptTokens }));
  }

  // B) lead delegates the reading to a worker that returns a short summary.
  {
    const bus = new EventBus();
    const all = meter(bus);
    const lead = meter(bus, (a) => a === "lead");
    const provider = new ScriptedProvider((req) => {
      const who = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1];
      const n = toolResultsIn(req);
      if (who === "reader") {
        if (n < count) return toolUse(`r${n}`, "read_file", { path: paths[n] });
        return `Summary of ${count} parts: each defines scoring helpers with clamping; parts 3 and 12 hold the edge cases. ` + "Key facts: ".concat(paths.slice(0, 6).join(", "));
      }
      if (n === 0) return toolUse("d0", "delegate", { agent: "reader", task: `Read ${paths.join(", ")} and summarize the key facts in under 150 words.` });
      if (n < 1 + workTurns) return toolUse(`w${n}`, "write_note", { text: `step ${n - 1}` });
      return "Done: report written.";
    });
    const runtime = new AgentRuntime({ provider, bus });
    const reader: AgentSpec = { name: "reader", instructions: "[reader] Read the files and summarize.", model, tools: [virtualReadFile(files)], maxTurns: count + 2 };
    const leadAgent: AgentSpec = {
      name: "lead",
      instructions: "[lead] You plan, delegate research, and write.",
      model,
      tools: [noteTool, delegateTool(runtime, [reader])],
      maxTurns: workTurns + 3,
    };
    await runtime.run(leadAgent, "Read all parts, then write the report in steps.");
    const l = lead.result("lead");
    variants.push(all.result("lead + delegated reader", { "lead prompt tokens": l.promptTokens, "lead peak prompt": l.peakPromptTokens }));
  }

  return {
    id: "delegation",
    title: "Sub-agent isolation: delegate the reading",
    measures: `${count} documents (~2k tokens each) must be read, followed by ${workTurns} writing steps. Single: one agent does both. Delegated: a worker reads in its own context and returns a ~100-token summary; the lead only sees the summary. Context policy off, caching on.`,
    baseline: "single agent",
    variants,
    notes: [
      "The worker still pays to read every document; the saving comes from the lead not carrying those documents through its later turns.",
      "The longer the lead works after the research phase, the larger the saving.",
    ],
  };
}

// ---------------------------------------------------------------------------
// S4 — Memory recall vs replaying previous sessions
// ---------------------------------------------------------------------------

async function memoryScenario(scale: BenchScale, model: string): Promise<ScenarioResult> {
  const count = scale === "quick" ? 12 : 40;
  const sessions = scale === "quick" ? 3 : 8;
  const variants: VariantResult[] = [];
  const languages = [
    { group: "English", facts: syntheticFacts(count), filler: fillerSentence, note: (i: number, t: string, f: string) => `Session ${i % sessions}: note for later — ${t} ${f}` },
    { group: "中文", facts: syntheticFactsZh(count), filler: fillerSentenceZh, note: (i: number, t: string, f: string) => `第 ${i % sessions} 次会话：请记住——${t}${f}` },
  ];
  for (const lang of languages) {
    const rand = mulberry32(7);
    const history: Message[] = [];
    lang.facts.forEach((f, i) => {
      const filler = Array.from({ length: 6 }, () => lang.filler(rand)).join(" ");
      history.push({ role: "user", content: [{ type: "text", text: lang.note(i, f.text, filler) }] });
      history.push({ role: "assistant", content: [{ type: "text", text: `OK. ${filler}` }] });
    });
    const questions = lang.facts.filter((_, i) => i % 3 === 0);

    {
      const bus = new EventBus();
      const m = meter(bus);
      const runtime = new AgentRuntime({ provider: new ScriptedProvider(["(answer)"]), bus });
      for (const q of questions) {
        await runtime.run({ name: "assistant", instructions: "Answer from what you know about our services.", model }, q.question, { history });
      }
      variants.push({ ...m.result("replay full history", { questions: questions.length, "answer in prompt": "100%" }), group: lang.group });
    }
    {
      // Fixed ids and clock: recall lines carry each memory's id, so random ids would move the token counts.
      // The ids keep the real shape (mem_ + 9 base-36 time chars + 10 hex chars), so the counts stay realistic.
      const at = new Date("2026-12-01T00:00:00.000Z");
      let seq = 0;
      const store = new InMemoryStore({ newId: () => `mem_${at.getTime().toString(36).padStart(9, "0")}${(++seq).toString(16).padStart(10, "0")}`, now: () => at });
      for (const f of lang.facts) await store.add({ text: f.text, scope: "project", kind: "fact" });
      const bus = new EventBus();
      const m = meter(bus);
      const provider = new ScriptedProvider(["(answer)"]);
      const runtime = new AgentRuntime({ provider, bus });
      let found = 0;
      for (const q of questions) {
        const before = provider.calls.length;
        await runtime.run(
          {
            name: "assistant",
            instructions: "Answer from what you know about our services.",
            model,
            plugins: [memoryPlugin(store, { readScopes: ["project"], autoRecall: 5, tools: false })],
          },
          q.question,
        );
        const sys = provider.calls[before]?.system.map((b) => b.text).join("\n") ?? "";
        if (sys.includes(q.answer)) found++;
      }
      const rate = `${Math.round((found / questions.length) * 100)}%`;
      variants.push({ ...m.result("memory recall (top-5)", { questions: questions.length, "answer in prompt": rate }), group: lang.group });
    }
  }
  return {
    id: "memory",
    title: "Memory recall vs replaying previous sessions",
    measures: `${count} facts per language were stated across ${sessions} earlier sessions (with chit-chat). A third of them are asked again, paraphrased (e.g. "Which git branch does the billing service deploy from?" / "计费服务是从哪个 git 分支部署的？"). Replay sends the whole history each time; memory injects the 5 best BM25 matches.`,
    baseline: "replay full history",
    variants,
    notes: [
      "'answer in prompt' checks whether the exact answer string reached the model — a recall-quality guard, not just a token count.",
      "Chinese recall relies on CJK character bigrams (no segmenter); English uses a light stemmer. Paraphrases with no shared words would need embeddings.",
    ],
  };
}

// ---------------------------------------------------------------------------
// S5 — Prompt caching on/off for the same long session
// ---------------------------------------------------------------------------

async function cachingScenario(scale: BenchScale, model: string): Promise<ScenarioResult> {
  const variants: VariantResult[] = [];
  for (const caching of [false, true]) {
    const { m } = await runLongSession(scale, model, presetContextPolicy("balanced"), caching);
    variants.push(m.result(caching ? "cache breakpoints (default)" : "no caching"));
  }
  return {
    id: "caching",
    title: "Prompt caching: stable prefix + tail breakpoint",
    measures: "The balanced long session from the context scenario, with and without agent-forge's cache layout (stable system blocks first, one system breakpoint, automatic tail caching).",
    baseline: "no caching",
    variants,
    notes: [
      "Cache reads bill at a fraction of the input price (0.05x on Claude Opus 5.5) and writes at 1.25x; token counts are unchanged, cost drops.",
      "Simulated: the offline provider models Anthropic's prefix cache (lookback 20 blocks, 512-token minimum, 5-minute TTL).",
    ],
  };
}

export async function runBenchmarks(opts: BenchOptions = {}): Promise<{ generatedAt: string; model: string; scale: BenchScale; scenarios: ScenarioResult[] }> {
  const scale = opts.scale ?? "full";
  const model = opts.model ?? DEFAULT_MODEL;
  const scenarios = [
    await skillsScenario(scale, model),
    await contextScenario(scale, model),
    await delegationScenario(scale, model),
    await memoryScenario(scale, model),
    await cachingScenario(scale, model),
  ];
  return { generatedAt: new Date().toISOString(), model, scale, scenarios };
}
