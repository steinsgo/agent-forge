import type { Message } from "./types.js";

export interface ConversationIssue {
  index: number;
  message: string;
}

/**
 * Structural checks the Claude Messages API enforces on a conversation:
 * starts with a user message, no empty content or empty text blocks, every
 * assistant tool_use is answered by exactly one tool_result in the next
 * (user) message, and no tool_result without a matching tool_use. Returns an
 * empty list when the conversation is valid.
 */
export function validateConversation(messages: readonly Message[]): ConversationIssue[] {
  // Note: a request may legitimately end with an assistant message (pause_turn
  // continuation), so "must end with user" is deliberately not checked here.
  const issues: ConversationIssue[] = [];
  if (messages.length === 0) return [{ index: 0, message: "conversation is empty" }];
  if (messages[0]?.role !== "user") issues.push({ index: 0, message: "first message must be from the user" });
  messages.forEach((m, i) => {
    if (m.content.length === 0) issues.push({ index: i, message: "message has no content blocks" });
    for (const b of m.content) {
      if (b.type === "text" && b.text.length === 0) issues.push({ index: i, message: "empty text block" });
      if (b.type === "tool_use" && m.role !== "assistant") issues.push({ index: i, message: "tool_use outside an assistant message" });
      if (b.type === "tool_result" && m.role !== "user") issues.push({ index: i, message: "tool_result outside a user message" });
      if (b.type === "thinking" && m.role !== "assistant") issues.push({ index: i, message: "thinking block outside an assistant message" });
    }
    const prev = messages[i - 1];
    const results = m.content.filter((b) => b.type === "tool_result");
    if (results.length > 0) {
      const expected = new Set(prev?.role === "assistant" ? prev.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : []);
      for (const r of results) {
        if (r.type === "tool_result" && !expected.has(r.toolUseId)) issues.push({ index: i, message: `tool_result ${r.toolUseId} has no matching tool_use in the previous message` });
      }
    }
    if (m.role === "assistant") {
      const uses = m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
      if (uses.length === 0) return;
      const next = messages[i + 1];
      if (!next) return; // pending: the caller is about to add results
      const answered = next.role === "user" ? next.content.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : [])) : [];
      for (const id of uses) {
        const n = answered.filter((x) => x === id).length;
        if (n !== 1) issues.push({ index: i, message: `tool_use ${id} has ${n} tool_result(s) in the next message (expected 1)` });
      }
    }
  });
  return issues;
}
