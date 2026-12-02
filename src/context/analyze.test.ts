import { describe, expect, it } from "vitest";
import type { Message, SystemBlock, ToolSpec } from "../core/types.js";
import { assistantMessage, toolResult, userMessage } from "../core/types.js";
import { estimatePrompt } from "../tokens/estimate.js";
import { analyzeContext } from "./index.js";

const logOutput = (label: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${label} line ${i}: some log output here`).join("\n");

function call(id: string, name: string, input: Record<string, unknown>, content: string): Message[] {
  return [assistantMessage([{ type: "tool_use", id, name, input }]), userMessage([toolResult(id, content)])];
}

const tools: ToolSpec[] = [{ name: "bash", description: "Run a shell command", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } }];
const sys: SystemBlock[] = [{ text: "You are an agent.", label: "base" }];

describe("analyzeContext", () => {
  it("breaks the prompt down and flags tool-result-heavy history", () => {
    const messages = [
      userMessage("audit the services"),
      ...[1, 2, 3, 4, 5, 6].flatMap((i) => call(`t${i}`, "bash", { cmd: `cat s${i}.log` }, logOutput(`s${i}`, 20 * i))),
      ...call("big", "read_file", { path: "dump.json" }, logOutput("dump", 800)),
    ];
    const a = analyzeContext({ system: sys, messages, tools });
    const est = estimatePrompt({ system: sys, messages, tools });
    expect(a.total).toBe(est.total);
    expect(a.segments).toEqual(est.segments);
    expect(Object.values(a.shares).reduce((x, y) => x + y, 0)).toBeCloseTo(100, 0);
    expect(a.largestToolResults.map((r) => r.toolUseId)).toEqual(["big", "t6", "t5", "t4", "t3"]);
    expect(a.largestToolResults[0]).toMatchObject({ tool: "read_file" });
    expect(a.largestToolResults[1]).toMatchObject({ tool: "bash" });
    expect(a.suggestions).toContainEqual(expect.stringMatching(/^tool results are \d+% of context — enable clearOldToolResults/));
    expect(a.suggestions).toContainEqual(expect.stringMatching(/^1 tool result\(s\) exceed 4,000 tokens \(largest: read_file ~[\d,]+\) — enable truncateToolResults$/));
  });

  it("flags duplicates, skill bodies, missing cache breakpoints and the context limit", () => {
    const skillBody = "When editing PDFs, always check the form fields first. ".repeat(200);
    const system: SystemBlock[] = [
      { text: "You are an agent. ".repeat(300), label: "base" },
      { text: skillBody, label: "skill:pdf" },
      { text: "pdf, xlsx, docx ".repeat(200), label: "skills-index" },
    ];
    const listing = logOutput("ls", 30);
    const messages = [userMessage("tidy up"), ...call("a", "ls", { dir: "." }, listing), ...call("b", "ls", { dir: "." }, listing)];
    const a = analyzeContext({ system, messages }, { maxContextTokens: 6000 });
    const text = a.suggestions.join("\n");
    expect(text).toMatch(/1 tool result\(s\) repeat a later identical call .* enable dedupeToolResults/);
    expect(text).toMatch(/system prompt has ~[\d,]+ tokens of skill bodies — use progressive skills/);
    expect(text).toMatch(/has no cache breakpoint — use planPromptCache/);
    expect(text).toMatch(/context is at \d+% of the 6,000-token limit|exceeds the 6,000-token limit/);

    const cached = system.map((b, i) => (i === 0 ? { ...b, cacheControl: { type: "ephemeral" as const } } : b));
    expect(analyzeContext({ system: cached, messages }).suggestions.join("\n")).not.toMatch(/cache breakpoint/);
    expect(analyzeContext({ system, messages }, { maxContextTokens: 1000 }).suggestions[0]).toMatch(/exceeds the 1,000-token limit/);
  });

  it("stays quiet for a small, clean prompt", () => {
    const a = analyzeContext({ system: sys, messages: [userMessage("hi"), assistantMessage("hello")] }, { maxContextTokens: 100_000 });
    expect(a.suggestions).toEqual([]);
    expect(a.largestToolResults).toEqual([]);
    expect(analyzeContext({ messages: [] })).toEqual({ total: 0, segments: {}, shares: {}, largestToolResults: [], suggestions: [] });
  });
});
