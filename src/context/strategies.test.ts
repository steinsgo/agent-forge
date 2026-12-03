import { describe, expect, it } from "vitest";
import { BudgetExceededError } from "../core/errors.js";
import type { ForgeEvent } from "../core/events.js";
import { EventBus } from "../core/events.js";
import type { ContentBlock, Message, ThinkingBlock, ToolResultBlock, ToolUseBlock } from "../core/types.js";
import { assistantMessage, text, toolResult, userMessage } from "../core/types.js";
import { costOf } from "../pricing/models.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { estimateMessagesTokens, estimateTokens } from "../tokens/estimate.js";
import {
  SUMMARY_SYSTEM_PROMPT,
  clearOldToolResults,
  dedupeToolResults,
  extractiveSummary,
  findSafeCut,
  llmSummarizer,
  renderTranscript,
  summarizeOldTurns,
  truncateMiddle,
  truncateToolResults,
} from "./index.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const use = (id: string, name: string, input: Record<string, unknown> = {}): ToolUseBlock => ({ type: "tool_use", id, name, input });
const thinking = (t: string): ThinkingBlock => ({ type: "thinking", thinking: t, signature: "sig" });

/** One tool step: an assistant tool call and the user message carrying its result. */
function step(id: string, name: string, input: Record<string, unknown>, content: string, before: ContentBlock[] = []): Message[] {
  return [assistantMessage([...before, use(id, name, input)]), userMessage([toolResult(id, content)])];
}

/** Multi-line output of roughly `lines * 9` estimated tokens. */
const logOutput = (label: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${label} line ${i}: some log output here`).join("\n");

const isResult = (b: ContentBlock): b is ToolResultBlock => b.type === "tool_result";
const isUse = (b: ContentBlock): b is ToolUseBlock => b.type === "tool_use";
const resultsOf = (messages: Message[]) => messages.flatMap((m) => m.content.filter(isResult));

/** API invariants: starts with a user message and tool_use / tool_result pairs sit in adjacent messages. */
function expectWellFormed(messages: Message[]): void {
  expect(messages[0]?.role).toBe("user");
  messages.forEach((m, i) => {
    const results = m.content.filter(isResult);
    if (results.length > 0) {
      const prev = messages[i - 1];
      expect(prev?.role).toBe("assistant");
      const ids = new Set(prev?.content.filter(isUse).map((u) => u.id));
      for (const r of results) expect(ids.has(r.toolUseId)).toBe(true);
    }
    const uses = m.content.filter(isUse);
    if (uses.length > 0 && i < messages.length - 1) {
      const answered = new Set(messages[i + 1]?.content.filter(isResult).map((r) => r.toolUseId));
      for (const u of uses) expect(answered.has(u.id)).toBe(true);
    }
  });
}

/** Deterministic PRNG (mulberry32) for generated conversations. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random but well-formed mix of chat turns and (parallel) tool steps. */
function generateConversation(rand: () => number): Message[] {
  const msgs: Message[] = [userMessage("task: fix the failing build")];
  let id = 0;
  const steps = 2 + Math.floor(rand() * 12);
  for (let s = 0; s < steps; s++) {
    if (rand() < 0.3) {
      msgs.push(assistantMessage(`answer ${s}`), userMessage(`follow-up ${s}`));
      continue;
    }
    const uses = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => use(`t${++id}`, rand() < 0.5 ? "read" : "grep", { n: id }));
    msgs.push(assistantMessage([...(rand() < 0.5 ? [thinking(`plan ${s}`)] : []), ...uses]));
    const results = uses.map((u) => toolResult(u.id, `result of ${u.id} `.repeat(30)));
    msgs.push(userMessage(rand() < 0.2 ? [...results, text("note from the runner")] : results));
  }
  if (rand() < 0.3) msgs.push(assistantMessage("all done"));
  return msgs;
}

// ---------------------------------------------------------------------------
// truncateToolResults
// ---------------------------------------------------------------------------

describe("truncateToolResults", () => {
  const history = () => [userMessage("check the logs"), ...step("t1", "bash", { cmd: "make" }, logOutput("build", 2000)), assistantMessage("ok")];

  it("keeps head and tail of oversized results with a marker", () => {
    const before = history();
    const r = truncateToolResults(before, { maxTokens: 1000 });
    const content = resultsOf(r.messages)[0]?.content ?? "";
    expect(r.changed).toBe(1);
    expect(content).toMatch(/\n…\[truncated ~\d+ tokens\]…\n/);
    expect(content.startsWith("build line 0:")).toBe(true);
    expect(content.endsWith("build line 1999: some log output here")).toBe(true);
    expect(estimateTokens(content)).toBeLessThanOrEqual(1000);
    // Cuts snap to line boundaries.
    const [head = "", tail = ""] = content.split(/\n…\[truncated ~\d+ tokens\]…\n/);
    expect(head.endsWith("some log output here")).toBe(true);
    expect(tail.startsWith("build line")).toBe(true);
    // ~70% of the kept text comes from the head.
    expect(head.length / (head.length + tail.length)).toBeGreaterThan(0.6);
    expect(head.length / (head.length + tail.length)).toBeLessThan(0.8);
    expect(r.saved).toBe(estimateMessagesTokens(before) - estimateMessagesTokens(r.messages));
    expect(r.saved).toBeGreaterThan(3000);
  });

  it("is idempotent and leaves small results alone", () => {
    const once = truncateToolResults(history(), { maxTokens: 1000 });
    const twice = truncateToolResults(once.messages, { maxTokens: 500 });
    expect(twice.changed).toBe(0);
    expect(twice.saved).toBe(0);
    expect(twice.messages).toEqual(once.messages);
    const small = truncateToolResults(history(), { maxTokens: 100_000 });
    expect(small.changed).toBe(0);
    expect(truncateToolResults(history(), { maxTokens: 0 }).changed).toBe(0);
  });

  it("never mutates its input and preserves block fields", () => {
    const before = deepFreeze([
      userMessage("go"),
      assistantMessage([use("t1", "bash")]),
      userMessage([{ type: "tool_result", toolUseId: "t1", content: logOutput("err", 1000), isError: true, cacheControl: { type: "ephemeral" } }]),
    ]);
    const snapshot = structuredClone(before);
    const r = truncateToolResults(before, { maxTokens: 300, headRatio: 0.5 });
    expect(before).toEqual(snapshot);
    expect(r.messages).not.toBe(before);
    expect(r.messages[0]).toBe(before[0]); // unchanged messages are shared
    const block = resultsOf(r.messages)[0];
    expect(block?.isError).toBe(true);
    expect(block?.cacheControl).toEqual({ type: "ephemeral" });
    expect(block?.toolUseId).toBe("t1");
  });

  it("never splits a surrogate pair", () => {
    const out = truncateMiddle("😀".repeat(5000), 200);
    expect(out).toContain("…[truncated");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
    expect(truncateMiddle("short", 200)).toBe("short");
  });
});

// ---------------------------------------------------------------------------
// dedupeToolResults
// ---------------------------------------------------------------------------

describe("dedupeToolResults", () => {
  const file = logOutput("src/app.ts", 40);

  it("keeps the first identical result of the same call and replaces later copies (cache-friendly)", () => {
    const before = [
      userMessage("refactor app.ts"),
      ...step("t1", "read_file", { path: "src/app.ts", lines: 100 }, file),
      ...step("t2", "read_file", { path: "src/other.ts" }, file), // same content, different input
      ...step("t3", "read_file", { lines: 100, path: "src/app.ts" }, file), // same input, other key order
    ];
    const r = dedupeToolResults(before);
    const contents = resultsOf(r.messages).map((b) => b.content);
    expect(contents[0]).toBe(file);
    expect(contents[1]).toBe(file);
    expect(contents[2]).toBe("[duplicate: identical to an earlier read_file result above — refer to that one]");
    expect(r.changed).toBe(1);
    expect(r.saved).toBe(estimateMessagesTokens(before) - estimateMessagesTokens(r.messages));
    expect(resultsOf(r.messages).map((b) => b.toolUseId)).toEqual(["t1", "t2", "t3"]);
  });

  it("dedupes every later copy, is idempotent and skips tiny or different results", () => {
    const before = deepFreeze([
      userMessage("x"),
      ...step("t1", "ls", { dir: "." }, file),
      ...step("t2", "ls", { dir: "." }, file),
      ...step("t3", "ls", { dir: "." }, `${file}\nnew.ts`),
      ...step("t4", "ls", { dir: "." }, file),
      ...step("t5", "status", {}, "ok"),
      ...step("t6", "status", {}, "ok"),
    ]);
    const r = dedupeToolResults(before);
    expect(resultsOf(r.messages).map((b) => b.content.startsWith("[duplicate:"))).toEqual([false, true, false, true, false, false]);
    expect(dedupeToolResults(r.messages).changed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// clearOldToolResults
// ---------------------------------------------------------------------------

describe("clearOldToolResults", () => {
  /** Task + six tool steps with thinking; the last result has not been seen by the model yet. */
  const session = () => [
    userMessage("investigate the outage"),
    ...[1, 2, 3, 4, 5, 6].flatMap((i) => step(`t${i}`, "read_file", { path: `f${i}.log` }, logOutput(`f${i}`, 60), [thinking(`reasoning ${i}`)])),
  ];

  it("clears results older than the last keepLast and strips thinking from those turns", () => {
    const before = deepFreeze(session());
    const snapshot = structuredClone(before);
    const r = clearOldToolResults(before, { keepLast: 3 });
    expect(before).toEqual(snapshot);
    const contents = resultsOf(r.messages).map((b) => b.content);
    const tokens = estimateTokens(logOutput("f1", 60));
    expect(contents[0]).toBe(
      `[cleared to save context: read_file({"path":"f1.log"}) returned ~${tokens} tokens; call the tool again if you need it]`,
    );
    expect(contents.slice(0, 3).every((c) => c.startsWith("[cleared to save context:"))).toBe(true);
    expect(contents.slice(3)).toEqual([4, 5, 6].map((i) => logOutput(`f${i}`, 60)));
    const thinkingKept = r.messages.filter((m) => m.role === "assistant").map((m) => m.content.some((b) => b.type === "thinking"));
    expect(thinkingKept).toEqual([false, false, false, true, true, true]);
    expect(r.changed).toBe(6); // 3 results + 3 thinking blocks
    expect(r.saved).toBe(estimateMessagesTokens(before) - estimateMessagesTokens(r.messages));
    expectWellFormed(r.messages);
    expect(clearOldToolResults(r.messages, { keepLast: 3 }).changed).toBe(0);
  });

  it("never clears results the model has not seen yet", () => {
    const before = [
      userMessage("go"),
      ...step("t1", "read_file", { path: "a" }, logOutput("a", 60)),
      assistantMessage([thinking("fan out"), use("p1", "grep"), use("p2", "grep"), use("p3", "grep")]),
      userMessage(["p1", "p2", "p3"].map((id) => toolResult(id, logOutput(id, 60)))),
    ];
    const r = clearOldToolResults(before, { keepLast: 0 });
    const contents = resultsOf(r.messages).map((b) => b.content);
    expect(contents[0]?.startsWith("[cleared")).toBe(true);
    expect(contents.slice(1).every((c) => !c.startsWith("[cleared"))).toBe(true);
    // The final assistant message keeps its thinking.
    expect(r.messages[3]?.content[0]?.type).toBe("thinking");
  });

  it("honours minTokens, excludeTools and clearAtLeast", () => {
    const before = [
      userMessage("go"),
      ...step("t1", "status", {}, "fine"),
      ...step("t2", "memory_recall", { q: "x" }, logOutput("mem", 60)),
      ...step("t3", "read_file", { path: "b" }, logOutput("b", 60)),
      ...step("t4", "read_file", { path: "c" }, "tail"),
      assistantMessage("done"),
    ];
    const r = clearOldToolResults(before, { keepLast: 1, excludeTools: ["memory_recall"] });
    expect(resultsOf(r.messages).map((b) => b.content.startsWith("[cleared"))).toEqual([false, false, true, false]);
    expect(clearOldToolResults(before, { keepLast: 1, clearAtLeast: 100_000 })).toEqual({ messages: before, saved: 0, changed: 0 });
  });
});

// ---------------------------------------------------------------------------
// Transcript rendering and summaries
// ---------------------------------------------------------------------------

describe("renderTranscript / extractiveSummary", () => {
  const convo = [
    userMessage("Fix the failing test in src/math.ts\nIt fails on CI only."),
    assistantMessage([thinking("secret reasoning"), text("Let me look."), use("t1", "read_file", { path: "src/math.ts" })]),
    userMessage([toolResult("t1", "x".repeat(1000))]),
    assistantMessage([use("t2", "read_file", { path: "src/math.test.ts" }), use("t3", "grep", { q: "add" })]),
    userMessage([toolResult("t2", "test body"), toolResult("t3", "boom", true)]),
    assistantMessage("Found it: off-by-one in add()."),
  ];

  it("renders roles, tool calls and clipped results without thinking", () => {
    const t = renderTranscript(convo);
    expect(t).toContain("[user] Fix the failing test in src/math.ts\nIt fails on CI only.");
    expect(t).toContain('→ tool(read_file, {"path":"src/math.ts"})');
    expect(t).toContain(`[result read_file] ${"x".repeat(299)}…`);
    expect(t).not.toContain("x".repeat(301));
    expect(t).toContain("[error grep] boom");
    expect(t).not.toContain("secret reasoning");
  });

  it("extracts first lines, tool names and errors deterministically", () => {
    const s = extractiveSummary(renderTranscript(convo));
    expect(s).toContain("- user: Fix the failing test in src/math.ts");
    expect(s).not.toContain("It fails on CI only.");
    expect(s).toContain("- assistant: Let me look. [tools: read_file ×2, grep] [errors: grep]");
    expect(s).toContain("- assistant: Found it: off-by-one in add().");
    expect(extractiveSummary(renderTranscript(convo))).toBe(s);
  });

  it("caps long transcripts, keeping the first and the most recent entries", () => {
    const long = [userMessage("the original task")];
    for (let i = 0; i < 200; i++) long.push(assistantMessage(`step ${i} reasoning about the problem`), userMessage(`ok ${i}`));
    const s = extractiveSummary(renderTranscript(long));
    expect(s.length).toBeLessThanOrEqual(1500);
    expect(s).toContain("- user: the original task");
    expect(s).toContain("- user: ok 199");
    expect(s).toMatch(/entries omitted/);
    expect(extractiveSummary("free-form text that is not a transcript")).toBe("free-form text that is not a transcript");
  });
});

// ---------------------------------------------------------------------------
// summarizeOldTurns
// ---------------------------------------------------------------------------

describe("summarizeOldTurns", () => {
  const recorder = (reply = "SUMMARY: user wants a calculator; decided on TypeScript.") => {
    const transcripts: string[] = [];
    return { transcripts, summarize: async (t: string) => (transcripts.push(t), reply) };
  };

  it("summarizes old chat turns and merges the summary into the first kept user message", async () => {
    const before = deepFreeze([
      userMessage("u0 build me a calculator " + "with many details ".repeat(50)),
      assistantMessage("a1 sure " + "long answer ".repeat(80)),
      userMessage("u2 use TypeScript"),
      assistantMessage("a3 ok " + "long answer ".repeat(80)),
      userMessage("u4 add tests"),
      assistantMessage("a5 done"),
      userMessage("u6 now add docs"),
    ]);
    const snapshot = structuredClone(before);
    const { transcripts, summarize } = recorder();
    const r = await summarizeOldTurns(before, { summarize, keepLastTurns: 1 });
    expect(before).toEqual(snapshot);
    expect(r.messages).toHaveLength(3);
    const first = r.messages[0];
    expect(first?.role).toBe("user");
    expect(first?.content[0]).toEqual(
      text(
        "<conversation-summary>\nSUMMARY: user wants a calculator; decided on TypeScript.\n</conversation-summary>\n(Earlier turns were summarized to save context.)",
      ),
    );
    expect(first?.content[1]).toEqual(text("u4 add tests"));
    expect(r.messages.slice(1)).toEqual(before.slice(5));
    expect(transcripts[0]).toContain("[user] u0 build me a calculator");
    expect(transcripts[0]).toContain("[assistant] a3 ok");
    expect(transcripts[0]).not.toContain("u4 add tests");
    expect(r.saved).toBe(estimateMessagesTokens(before) - estimateMessagesTokens(r.messages));
    expect(r.saved).toBeGreaterThan(0);
    expect(r.changed).toBe(4);
  });

  it("cuts long single-task tool loops before an assistant turn without splitting tool pairs", async () => {
    const before = [
      userMessage("task: migrate the database"),
      ...[1, 2, 3, 4, 5, 6, 7, 8].flatMap((i) => step(`t${i}`, "bash", { cmd: `step ${i}` }, logOutput(`s${i}`, 40))),
    ];
    const { transcripts, summarize } = recorder();
    const r = await summarizeOldTurns(before, { summarize, keepLastTurns: 3 });
    expectWellFormed(r.messages);
    expect(r.messages[0]?.content).toHaveLength(1);
    expect(r.messages[0]?.content[0]).toMatchObject({ type: "text" });
    expect(r.messages.slice(1)).toEqual(before.slice(11)); // steps 6..8 verbatim
    expect(transcripts[0]).toContain("[user] task: migrate the database");
    expect(transcripts[0]).toContain('→ tool(bash, {"cmd":"step 5"})');
    expect(transcripts[0]).not.toContain("step 6");
  });

  it("never produces malformed histories (generated conversations)", async () => {
    const rand = rng(42);
    let summarized = 0;
    for (let n = 0; n < 60; n++) {
      const convo = deepFreeze(generateConversation(rand));
      expectWellFormed(convo);
      for (let keep = 1; keep <= 5; keep++) {
        const r = await summarizeOldTurns(convo, { summarize: () => "short summary", keepLastTurns: keep });
        if (r.changed === 0) {
          expect(r.messages).toEqual(convo);
          continue;
        }
        summarized++;
        expectWellFormed(r.messages);
        expect(r.messages[0]?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("short summary") });
        // The kept part is an unmodified suffix of the original.
        const tail = r.messages.slice(1);
        expect(convo.slice(convo.length - tail.length)).toEqual(tail);
        expect(r.messages.filter((m) => m.role === "assistant").length).toBeGreaterThanOrEqual(keep);
      }
    }
    expect(summarized).toBeGreaterThan(50);
  });

  it("returns the history unchanged when there is no safe cut or nothing to gain", async () => {
    const short = [userMessage("hi"), ...step("t1", "read", {}, "data")];
    const { transcripts, summarize } = recorder();
    expect(await summarizeOldTurns(short, { summarize, keepLastTurns: 4 })).toEqual({ messages: short, saved: 0, changed: 0 });
    expect(transcripts).toHaveLength(0);

    const chat = [userMessage("a"), assistantMessage("b"), userMessage("c"), assistantMessage("d"), userMessage("e")];
    expect((await summarizeOldTurns(chat, { summarize: () => "  ", keepLastTurns: 1 })).changed).toBe(0);
    expect((await summarizeOldTurns(chat, { summarize: () => "far longer ".repeat(100), keepLastTurns: 1 })).changed).toBe(0);
  });

  it("re-summarizes earlier summaries and passes the run context through", async () => {
    const seen: unknown[] = [];
    const summarize = (t: string, ctx?: unknown) => {
      seen.push(ctx);
      return t.includes("[earlier summary]\nFIRST SUMMARY") ? "SECOND SUMMARY" : "FIRST SUMMARY";
    };
    const pad = "detail ".repeat(60);
    let history: Message[] = [userMessage(`q0 ${pad}`), assistantMessage(`a0 ${pad}`), userMessage(`q1 ${pad}`), assistantMessage(`a1 ${pad}`), userMessage("q2")];
    history = (await summarizeOldTurns(history, { summarize, keepLastTurns: 1 })).messages;
    history = [...history, assistantMessage(`a2 ${pad}`), userMessage("q3"), assistantMessage(`a3 ${pad}`), userMessage("q4")];
    const ctx = { events: new EventBus().withContext({ agent: "x" }) };
    const r = await summarizeOldTurns(history, { summarize, keepLastTurns: 1, context: ctx });
    expect(r.changed).toBeGreaterThan(0);
    expect(JSON.stringify(r.messages[0])).toContain("SECOND SUMMARY");
    expect(JSON.stringify(r.messages)).not.toContain("FIRST SUMMARY");
    expect(seen[1]).toBe(ctx);
  });
});

describe("findSafeCut", () => {
  it("keeps the plain user message before the kept turns, and refuses to split delayed tool results", () => {
    const chat = [userMessage("a"), assistantMessage("b"), userMessage("c"), assistantMessage("d"), userMessage("e")];
    expect(findSafeCut(chat, 1)).toBe(2);
    expect(findSafeCut(chat, 2)).toBe(-1);
    // Malformed: t1's result arrives two messages later; no cut may separate the pair.
    const odd = [
      userMessage("go"),
      assistantMessage([use("t1", "slow")]),
      userMessage("still waiting"),
      assistantMessage("waiting"),
      userMessage([toolResult("t1", "late")]),
      assistantMessage("done"),
      userMessage("thanks"),
    ];
    expect(findSafeCut(odd, 1)).toBe(5); // the whole pair lands in the summarized part
    expect(findSafeCut(odd, 2)).toBe(-1); // cuts at 2 or 3 would orphan the late result
    expect(findSafeCut(odd, 0)).toBe(5); // keep is clamped to at least one turn
  });
});

// ---------------------------------------------------------------------------
// llmSummarizer
// ---------------------------------------------------------------------------

describe("llmSummarizer", () => {
  it("calls the provider with a summarization prompt and emits a compactor model.response", async () => {
    const provider = new ScriptedProvider([{ content: "- goal: fix add()\n- next: run tests", usage: { inputTokens: 1200, outputTokens: 40 } }]);
    const bus = new EventBus();
    const events: ForgeEvent[] = [];
    bus.on("*", (e) => events.push(e));
    const summarize = llmSummarizer({ provider, model: "claude-haiku-4-5", maxTokens: 512 });
    const out = await summarize("[user] fix add()", { events: bus.withContext({ traceId: "tr", runId: "r1", agent: "coder" }) });
    expect(out).toBe("- goal: fix add()\n- next: run tests");
    const req = provider.calls[0];
    expect(req?.model).toBe("claude-haiku-4-5");
    expect(req?.maxTokens).toBe(512);
    expect(req?.system[0]?.text).toBe(SUMMARY_SYSTEM_PROMPT);
    expect(JSON.stringify(req?.messages)).toContain("[user] fix add()");
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev).toMatchObject({ type: "model.response", agent: "coder:compactor", runId: "r1", traceId: "tr", turn: -1, stopReason: "end_turn" });
    if (ev?.type !== "model.response") throw new Error("expected model.response");
    expect(ev.usage.inputTokens).toBe(1200);
    expect(ev.costUsd).toBeCloseTo(costOf("claude-haiku-4-5", ev.usage), 12);
    expect(ev.costUsd).toBeGreaterThan(0);
    expect(ev.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("checks the run's budget first (over it: no call, the extractive summary) and books a provider-reported cost", async () => {
    // Like a CLI backend: it reports its own cost.
    const calls: unknown[] = [];
    const provider = {
      name: "cli",
      complete: async (req: unknown) => {
        calls.push(req);
        return { id: "m", model: "claude-code:some-model", content: [text("- summary")], stopReason: "end_turn" as const, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.123 };
      },
    };
    const summarize = llmSummarizer({ provider, model: "claude-code:haiku" });
    const asked: { est: number; model: string }[] = [];
    const refuse = (est: number, model: string) => {
      asked.push({ est, model });
      throw new BudgetExceededError("global:all", 1000, 1000 + est, "tokens");
    };
    const out = await summarize("[user] the task\n[assistant] working", { checkBudget: refuse });
    expect(out).toContain("- user: the task");
    expect(calls).toHaveLength(0);
    expect(asked[0]?.model).toBe("claude-code:haiku");
    expect(asked[0]?.est).toBeGreaterThan(estimateTokens(SUMMARY_SYSTEM_PROMPT));
    // Within budget: the call goes out, and the CLI's own cost figure is what gets booked.
    const bus = new EventBus();
    const events: ForgeEvent[] = [];
    bus.on("model.response", (e) => events.push(e));
    expect(await summarize("[user] x", { checkBudget: () => undefined, events: bus.withContext({ agent: "coder" }) })).toBe("- summary");
    expect(events[0]).toMatchObject({ costUsd: 0.123 });
    expect(events[0]).not.toHaveProperty("unpriced");
  });

  it("falls back to the configured emitter and to an extractive summary on empty replies", async () => {
    const bus = new EventBus();
    const events: ForgeEvent[] = [];
    bus.on("model.response", (e) => events.push(e));
    const summarize = llmSummarizer({ provider: new ScriptedProvider(["   "]), model: "claude-opus-5-5", events: bus.withContext({}) });
    const out = await summarize("[user] the task\n[assistant] working");
    expect(out).toContain("- user: the task");
    expect(events[0]).toMatchObject({ agent: "agent:compactor", model: "claude-opus-5-5" });
  });
});

describe("compaction edge cases", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("never cuts an emoji (a surrogate pair) in half when truncating a tool result", () => {
    // No newlines to snap to: every cut lands wherever the token budget says.
    for (const unit of ["😀", "a😀", "ab😀", "𠀋x"]) {
      const content = unit.repeat(3000);
      for (const maxTokens of [50, 101, 257, 500, 999]) {
        for (const headRatio of [0.3, 0.5, 0.7]) {
          const out = truncateMiddle(content, maxTokens, headRatio);
          expect(lone.test(out), `${unit} ${maxTokens} ${headRatio}`).toBe(false);
          expect(out).toContain("…[truncated ~");
        }
      }
    }
  });

  it("a conversation compacted twice keeps the first summary inside the second", async () => {
    const long = (s: string) => `${s} ${"detail ".repeat(120)}`;
    let messages: Message[] = [
      userMessage(long("u0 plan the migration to Postgres 16")),
      assistantMessage(long("a1 inventory done")),
      userMessage(long("u2 keep the read replicas")),
      assistantMessage(long("a3 replicas noted")),
      userMessage("u4 next"),
      assistantMessage("a5 ok"),
    ];
    const first = await summarizeOldTurns(messages, { summarize: async (t) => extractiveSummary(t), keepLastTurns: 1 });
    expect(first.saved).toBeGreaterThan(0);
    messages = [
      ...first.messages,
      assistantMessage(long("a6 cut-over plan written")),
      userMessage(long("u7 schedule it for Sunday")),
      assistantMessage(long("a8 scheduled")),
      userMessage("u9 thanks"),
      assistantMessage("a10 done"),
    ];
    const second = await summarizeOldTurns(messages, { summarize: async (t) => extractiveSummary(t), keepLastTurns: 1 });
    const summary = (second.messages[0]?.content[0] as { text?: string }).text ?? "";
    expect(summary).toMatch(/- earlier summary: Earlier conversation \(extractive summary; details omitted\): - user: u0 plan the migration to Postgres 16/);
    expect(summary).toContain("- assistant: a6 cut-over plan written");
    // Still one summary block, not one nested inside another's tags.
    expect(summary.match(/<conversation-summary>/g)).toHaveLength(1);
  });
});

