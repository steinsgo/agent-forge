import { describe, expect, it } from "vitest";
import { mulberry32 } from "../bench/synthetic.js";
import { presetContextPolicy } from "../context/index.js";
import { defineTool } from "../core/tool.js";
import { validateConversation } from "../core/validate.js";
import type { ContentBlock, ModelRequest } from "../core/types.js";
import { ScriptedProvider, type ScriptedReply } from "../providers/scripted.js";
import { approvalHooks } from "./approval.js";
import { AgentRuntime } from "./runtime.js";

/**
 * Seeded fuzzing of the run loop: random mixes of tool calls (known, unknown,
 * throwing, huge outputs, gated), thinking blocks, pause_turn, max_tokens and
 * refusals, under an aggressive context policy that rewrites history. Every
 * request the model would receive must be a structurally valid conversation.
 */
describe("runtime fuzz", () => {
  it("only ever sends valid conversations", async () => {
    const tools = [
      defineTool({ name: "ok", description: "ok" }, () => "fine"),
      defineTool({ name: "big", description: "big" }, () => "data ".repeat(3000)),
      defineTool({ name: "boom", description: "boom" }, () => {
        throw new Error("kaboom");
      }),
      defineTool({ name: "empty", description: "empty" }, () => ""),
      defineTool({ name: "write_file", description: "gated" }, () => "written"),
    ];
    let checked = 0;
    const violations: string[] = [];
    for (let seed = 1; seed <= 60; seed++) {
      const rand = mulberry32(seed);
      const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)] as T;
      let id = 0;
      const provider = new ScriptedProvider((req: ModelRequest): ScriptedReply => {
        const issues = validateConversation(req.messages);
        if (issues.length) violations.push(`seed ${seed}: ${JSON.stringify(issues)}`);
        checked++;
        const r = rand();
        if (r < 0.1) return { content: [{ type: "text", text: "final answer" }] };
        if (r < 0.15) return { content: [{ type: "text", text: "thinking out loud" }], stopReason: "pause_turn" };
        if (r < 0.18) return { content: [], stopReason: "refusal" };
        const blocks: ContentBlock[] = [];
        if (rand() < 0.5) blocks.push({ type: "thinking", thinking: "", signature: `sig${seed}-${id}` });
        if (rand() < 0.3) blocks.push({ type: "text", text: "let me check" });
        const n = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < n; i++) {
          blocks.push({ type: "tool_use", id: `t${seed}_${++id}`, name: pick(["ok", "big", "boom", "empty", "write_file", "nope"]), input: { i } });
        }
        return { content: blocks, ...(rand() < 0.08 ? { stopReason: "max_tokens" as const } : {}) };
      });
      const runtime = new AgentRuntime({
        provider,
        context: presetContextPolicy("aggressive", { maxContextTokens: 6000, truncateToolResultTokens: 800 }),
        hooks: approvalHooks({ tools: ["write_file"], ask: () => rand() < 0.5 }),
      });
      const r = await runtime.run({ name: `fuzz${seed}`, instructions: "fuzz", tools, maxTurns: 12 }, "go");
      expect(["ok", "error", "max_turns"]).toContain(r.status);
      if (r.error?.includes("invalid conversation")) violations.push(`seed ${seed}: provider rejected: ${r.error}`);
      // The final history must also be valid to continue the conversation.
      const tail = r.messages.at(-1);
      const pendingToolUse = tail?.role === "assistant" && tail.content.some((b) => b.type === "tool_use");
      if (!pendingToolUse) {
        const final = validateConversation(r.messages);
        if (final.length) violations.push(`seed ${seed} final history: ${JSON.stringify(final)}`);
      }
    }
    expect(violations).toEqual([]);
    expect(checked).toBeGreaterThan(200);
  });
});

describe("validateConversation", () => {
  it("reports structural problems", () => {
    expect(validateConversation([])).toHaveLength(1);
    const issues = validateConversation([
      { role: "assistant", content: [{ type: "text", text: "" }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "x", content: "r" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "text", text: "no results" }] },
    ]);
    expect(issues.map((i) => i.message)).toEqual([
      "first message must be from the user",
      "empty text block",
      "tool_result x has no matching tool_use in the previous message",
      "tool_use a has 0 tool_result(s) in the next message (expected 1)",
    ]);
  });
});
