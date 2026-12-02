import { describe, expect, it } from "vitest";
import type { EventOf, ForgeEvent } from "../core/events.js";
import { EventBus } from "../core/events.js";
import type { ContextPrepareInfo, RunInfo } from "../core/plugin.js";
import type { Message } from "../core/types.js";
import { assistantMessage, toolResult, userMessage } from "../core/types.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { estimatePrompt } from "../tokens/estimate.js";
import { CONTEXT_PRESETS, ContextManager, extractiveSummary, llmSummarizer, presetContextPolicy, stripThinkingAfterEdit } from "./index.js";

function setup() {
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  const run: RunInfo = {
    traceId: "tr1",
    runId: "run1",
    agent: "coder",
    task: "audit",
    model: "claude-opus-5-5",
    events: bus.withContext({ traceId: "tr1", runId: "run1", agent: "coder" }),
  };
  const info: ContextPrepareInfo = {
    run,
    system: [{ text: "You are a careful coding agent.", label: "base" }],
    tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
    turn: 3,
  };
  const compacts = () => events.filter((e): e is EventOf<"context.compact"> => e.type === "context.compact");
  const promptTokens = (messages: Message[]) => estimatePrompt({ system: info.system, tools: info.tools, messages }).total;
  return { events, info, compacts, promptTokens };
}

const logOutput = (label: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${label} line ${i}: some log output here`).join("\n");

/** A task followed by `steps` read_file calls (~540 estimated tokens per result). */
function toolSession(steps: number, opts: { chatter?: string; lines?: number } = {}): Message[] {
  const msgs: Message[] = [userMessage("task: audit the logs")];
  for (let i = 1; i <= steps; i++) {
    msgs.push(assistantMessage([...(opts.chatter ? [{ type: "text" as const, text: opts.chatter }] : []), { type: "tool_use", id: `t${i}`, name: "read_file", input: { path: `f${i}.log` } }]));
    msgs.push(userMessage([toolResult(`t${i}`, logOutput(`f${i}`, opts.lines ?? 60))]));
  }
  return msgs;
}

describe("ContextManager", () => {
  it("below the trigger only truncates and dedupes, and is stable on the next call", async () => {
    const { info, compacts, promptTokens } = setup();
    const before = [
      ...toolSession(4),
      assistantMessage([{ type: "tool_use", id: "big", name: "read_file", input: { path: "huge.log" } }]),
      userMessage([toolResult("big", logOutput("huge", 2000))]),
      assistantMessage([{ type: "tool_use", id: "again", name: "read_file", input: { path: "f1.log" } }]),
      userMessage([toolResult("again", logOutput("f1", 60))]),
    ];
    const snapshot = structuredClone(before);
    const cm = new ContextManager({ maxContextTokens: 1_000_000, truncateToolResultTokens: 1000 });
    const out = await cm.prepare(before, info);
    expect(before).toEqual(snapshot);
    expect(compacts().map((e) => e.strategy)).toEqual(["truncate", "dedupe"]);
    for (const e of compacts()) {
      expect(e).toMatchObject({ runId: "run1", agent: "coder" });
      expect(e.afterTokens).toBeLessThan(e.beforeTokens);
      expect(e.detail).toBeTruthy();
    }
    expect(compacts()[0]?.beforeTokens).toBe(promptTokens(before));
    expect(compacts().at(-1)?.afterTokens).toBe(promptTokens(out));
    const results = out.flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
    expect(results.map((b) => b.content.slice(0, 11))).toEqual(["f1 line 0: ", "f2 line 0: ", "f3 line 0: ", "f4 line 0: ", "huge line 0", "[duplicate:"]);
    expect(cm.stats.truncate.runs).toBe(1);
    expect(cm.stats.dedupe.tokensSaved).toBeGreaterThan(0);
    expect(cm.stats.clear.runs).toBe(0);

    const again = await cm.prepare(out, info);
    expect(again).toEqual(out);
    expect(again).not.toBe(out);
    expect(compacts()).toHaveLength(2);
  });

  it("clears old tool results above the trigger and stops once under the target", async () => {
    const { info, compacts, promptTokens } = setup();
    const before = toolSession(10);
    expect(promptTokens(before)).toBeGreaterThan(5000);
    const calls: string[] = [];
    const cm = new ContextManager({ maxContextTokens: 5000, targetTokens: 3000, summarizer: (t) => (calls.push(t), "summary") });
    const out = await cm.prepare(before, info);
    const [clear] = compacts();
    expect(compacts().map((e) => e.strategy)).toEqual(["clear"]);
    expect(clear?.afterTokens).toBe(promptTokens(out));
    expect(clear?.afterTokens).toBeLessThan(3000);
    expect(calls).toHaveLength(0);
    const kept = out.flatMap((m) => m.content.filter((b) => b.type === "tool_result")).filter((b) => !b.content.startsWith("[cleared"));
    expect(kept.map((b) => b.toolUseId)).toEqual(["t8", "t9", "t10"]);
    expect(cm.stats.clear).toEqual({ runs: 1, tokensSaved: (clear?.beforeTokens ?? 0) - (clear?.afterTokens ?? 0) });
  });

  it("summarizes old turns when clearing is not enough", async () => {
    const { info, compacts, promptTokens } = setup();
    const before = toolSession(10, { chatter: "Thinking out loud about the next file. ".repeat(40) });
    const transcripts: string[] = [];
    const cm = new ContextManager({ maxContextTokens: 6000, targetTokens: 4000, keepLastTurns: 2, summarizer: async (t) => (transcripts.push(t), "Audited f1-f8; nothing found yet.") });
    const out = await cm.prepare(before, info);
    expect(compacts().map((e) => e.strategy)).toEqual(["clear", "summarize"]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).toContain("[user] task: audit the logs");
    expect(out[0]?.role).toBe("user");
    expect(JSON.stringify(out[0])).toContain("Audited f1-f8; nothing found yet.");
    expect(out.filter((m) => m.role === "assistant")).toHaveLength(2);
    expect(compacts().at(-1)?.afterTokens).toBe(promptTokens(out));
    expect(promptTokens(out)).toBeLessThan(4000);
    expect(cm.stats.summarize.runs).toBe(1);
  });

  it("keeps working when the summarizer fails", async () => {
    const { info, events, compacts } = setup();
    const cm = new ContextManager({
      maxContextTokens: 6000,
      targetTokens: 4000,
      summarizer: () => {
        throw new Error("provider down");
      },
    });
    const out = await cm.prepare(toolSession(10, { chatter: "Long commentary. ".repeat(60) }), info);
    expect(compacts().map((e) => e.strategy)).toEqual(["clear"]);
    expect(events.find((e) => e.type === "log")).toMatchObject({ level: "warn", message: expect.stringContaining("provider down") });
    expect(out.length).toBe(21);
  });

  it("attributes LLM summarization cost to the run as a compactor model.response", async () => {
    const { info, events } = setup();
    const provider = new ScriptedProvider(["Audited f1-f8. Next: f9, f10."]);
    const cm = new ContextManager({ maxContextTokens: 6000, targetTokens: 4000, summarizer: llmSummarizer({ provider, model: "claude-haiku-4-5" }) });
    await cm.prepare(toolSession(10, { chatter: "Long commentary. ".repeat(60) }), info);
    expect(provider.calls).toHaveLength(1);
    const response = events.find((e) => e.type === "model.response");
    expect(response).toMatchObject({ agent: "coder:compactor", runId: "run1", traceId: "tr1", turn: -1, model: "claude-haiku-4-5" });
    expect(events.map((e) => e.type)).toEqual(["context.compact", "model.response", "context.compact"]);
  });

  it("validates and resolves options", () => {
    expect(() => new ContextManager({ maxContextTokens: 0 })).toThrow(/maxContextTokens/);
    const cm = new ContextManager({ maxContextTokens: 10_000 });
    expect(cm.options).toMatchObject({ maxContextTokens: 10_000, targetTokens: 6_000, truncateToolResultTokens: 4000, dedupe: true, keepLastToolResults: 3, keepLastTurns: 4 });
    expect(cm.options.summarizer).toBeUndefined();
    expect(new ContextManager({ maxContextTokens: 10_000, targetTokens: 50_000 }).options.targetTokens).toBe(10_000);
  });
});

describe("presetContextPolicy", () => {
  it("off is a no-op that returns a copy", async () => {
    const { info, events } = setup();
    const history = toolSession(3, { lines: 3000 });
    const out = await presetContextPolicy("off").prepare(history, info);
    expect(out).toEqual(history);
    expect(out).not.toBe(history);
    expect(events).toHaveLength(0);
  });

  it("builds ContextManagers from presets with caller overrides", () => {
    const balanced = presetContextPolicy("balanced", { maxContextTokens: 50_000 });
    expect(balanced).toBeInstanceOf(ContextManager);
    expect(balanced.options).toMatchObject({ maxContextTokens: 50_000, targetTokens: 30_000, truncateToolResultTokens: 4000 });
    const light = presetContextPolicy("light");
    expect(light.options.maxContextTokens).toBe(CONTEXT_PRESETS.light.maxContextTokens);
    expect(light.options.summarizer).toBeUndefined();
    expect(presetContextPolicy("aggressive").options.summarizer).toBe(extractiveSummary);
    expect(() => presetContextPolicy("bogus" as "off")).toThrow(/unknown context preset/);
  });

  it("aggressive compacts a long session with the free extractive summarizer", async () => {
    const { info, compacts, promptTokens } = setup();
    // Lots of assistant commentary, so clearing tool results alone cannot reach the target.
    const before = toolSession(80, { chatter: "Checking the next log file for anomalies. ".repeat(40) });
    expect(promptTokens(before)).toBeGreaterThan(CONTEXT_PRESETS.aggressive.maxContextTokens ?? 0);
    const out = await presetContextPolicy("aggressive").prepare(before, info);
    expect(compacts().map((e) => e.strategy)).toEqual(["clear", "summarize"]);
    expect(JSON.stringify(out[0])).toContain("extractive summary");
    expect(promptTokens(out)).toBeLessThan(promptTokens(before) / 4);
  });
});

describe("stripThinkingAfterEdit (history-editing check)", () => {
  const think = (t: string) => ({ type: "thinking" as const, thinking: "", signature: `sig-${t}` });
  const msgs = (): Message[] => [
    { role: "user", content: [{ type: "text", text: "task" }] },
    { role: "assistant", content: [think("a1"), { type: "tool_use", id: "t1", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "old result" }] },
    { role: "assistant", content: [think("a2"), { type: "tool_use", id: "t2", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: "t2", content: "new result" }] },
  ];

  it("strips thinking from every message after the first edited one", () => {
    const before = msgs();
    const after = structuredClone(before);
    (after[2]!.content[0] as { content: string }).content = "[cleared]";
    const out = stripThinkingAfterEdit(before, after);
    expect(out[1]!.content.some((b) => b.type === "thinking")).toBe(true); // before the edit: still valid
    expect(out[3]!.content.some((b) => b.type === "thinking")).toBe(false); // after the edit: stripped
    expect(out[3]!.content.some((b) => b.type === "tool_use")).toBe(true);
  });

  it("keeps all thinking when only the newest message changed", () => {
    const before = msgs();
    const after = structuredClone(before);
    (after[4]!.content[0] as { content: string }).content = "truncated";
    const out = stripThinkingAfterEdit(before, after);
    expect(out.filter((m) => m.content.some((b) => b.type === "thinking"))).toHaveLength(2);
  });

  it("is applied by ContextManager when old results are cleared", async () => {
    const big = "x ".repeat(4000);
    const history: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
    for (let i = 0; i < 6; i++) {
      history.push({ role: "assistant", content: [think(`t${i}`), { type: "tool_use", id: `u${i}`, name: "read", input: { i } }] });
      history.push({ role: "user", content: [{ type: "tool_result", toolUseId: `u${i}`, content: `${i} ${big}` }] });
    }
    const cm = new ContextManager({ maxContextTokens: 3000, keepLastToolResults: 2, truncateToolResultTokens: 0, dedupe: false });
    const out = await cm.prepare(history, setup().info);
    const firstCleared = out.findIndex((m) => m.content.some((b) => b.type === "tool_result" && b.content.startsWith("[cleared")));
    expect(firstCleared).toBeGreaterThan(0);
    for (let i = firstCleared + 1; i < out.length; i++) expect(out[i]!.content.some((b) => b.type === "thinking")).toBe(false);
  });
});

describe("server preset", () => {
  it("never rewrites earlier history but still truncates new oversized results", async () => {
    const policy = presetContextPolicy("server");
    const big = "y ".repeat(30_000);
    const history: Message[] = [userMessage("go")];
    for (let i = 0; i < 8; i++) {
      history.push(assistantMessage([{ type: "tool_use", id: `s${i}`, name: "read", input: { i } }]));
      history.push(userMessage([toolResult(`s${i}`, i === 7 ? big : `small ${i} ` + "z ".repeat(5000))]));
    }
    const out = await policy.prepare(history, setup().info);
    const results = out.flatMap((m) => m.content.filter((b) => b.type === "tool_result"));
    expect(results.some((b) => b.type === "tool_result" && b.content.startsWith("[cleared"))).toBe(false);
    expect(results.at(-1)?.type === "tool_result" && results.at(-1)?.content.includes("truncated")).toBe(true);
  });
});
