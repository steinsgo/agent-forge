import type { RunInfo, RunOutcome } from "../core/plugin.js";
import { textOf, type Message } from "../core/types.js";
import { callCost } from "../pricing/models.js";
import { estimateTokens } from "../tokens/estimate.js";
import type { ModelProvider } from "../providers/provider.js";
import { isMemoryKind, type MemoryInput, type MemoryKind } from "./types.js";

export interface MemoryExtractionOptions {
  provider: ModelProvider;
  /** Model for the extraction call (default: the run's model). */
  model?: string;
  /** Max memories stored per run (default 5). */
  maxFacts?: number;
}

export const EXTRACTION_SYSTEM_PROMPT = [
  "You extract durable memories from a finished agent conversation: facts about the user's project,",
  "environment or decisions, and the user's stated preferences, that will still be useful in future sessions.",
  "Rules: only information that was stated or established in the conversation; no guesses; no transient",
  "details (one-off file contents, intermediate tool output); never secrets, credentials, tokens or personal",
  "data beyond names needed for work. Write each memory as one self-contained sentence.",
  'Output JSON Lines only, one object per line: {"text": "...", "kind": "fact" | "preference", "importance": 1-5}.',
  "Output nothing if there is nothing worth remembering.",
].join(" ");

/** Plain-text view of the conversation for extraction (user/assistant text only, clipped). */
export function conversationText(task: string, messages: readonly Message[], maxChars = 12_000): string {
  const parts: string[] = [`USER TASK: ${task}`];
  for (const m of messages) {
    const t = textOf(m).trim();
    if (!t) continue;
    parts.push(`${m.role.toUpperCase()}: ${t}`);
  }
  const all = parts.join("\n\n");
  return all.length <= maxChars ? all : `${all.slice(0, maxChars / 2)}\n…\n${all.slice(all.length - maxChars / 2)}`;
}

/** Parse JSON Lines output from the extraction call, keeping only well-formed entries. */
export function parseExtractedMemories(output: string, maxFacts = 5): MemoryInput[] {
  const out: MemoryInput[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim().replace(/^[-*]\s*/, "");
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const o = parsed as Record<string, unknown>;
    const text = typeof o["text"] === "string" ? o["text"].trim() : "";
    if (!text || text.length > 500) continue;
    const kind: MemoryKind = typeof o["kind"] === "string" && isMemoryKind(o["kind"]) ? o["kind"] : "fact";
    const importance = typeof o["importance"] === "number" ? Math.min(5, Math.max(1, Math.round(o["importance"]))) : 3;
    out.push({ text, kind, importance, tags: ["auto"] });
    if (out.length >= maxFacts) break;
  }
  return out;
}

/** Run the extraction model call; emits a model.response event (agent "<agent>:memory") for cost tracking. */
export async function extractMemories(run: RunInfo, outcome: RunOutcome, opts: MemoryExtractionOptions): Promise<MemoryInput[]> {
  const model = opts.model ?? run.model;
  const transcript = conversationText(run.task, outcome.messages);
  // Like every model call of the run: refused (BudgetExceededError) once a budget is reached.
  run.budget?.check({ traceId: run.traceId, runId: run.runId, agent: run.agent }, estimateTokens(EXTRACTION_SYSTEM_PROMPT) + estimateTokens(transcript), model);
  const res = await opts.provider.complete({
    model,
    system: [{ text: EXTRACTION_SYSTEM_PROMPT, label: "memory-extraction" }],
    messages: [{ role: "user", content: [{ type: "text", text: transcript }] }],
    maxTokens: 1024,
    // Reads a transcript and writes nothing: a CLI backend runs it read-only.
    metadata: { purpose: "memory-extraction", access: "read-only" },
    ...(run.signal ? { signal: run.signal } : {}),
  });
  const priced = callCost(res, model);
  run.events.child({ agent: `${run.agent}:memory` }).emit({
    type: "model.response",
    model: res.model || model,
    turn: -1,
    usage: res.usage,
    costUsd: priced.costUsd,
    stopReason: res.stopReason,
    latencyMs: res.latencyMs ?? 0,
    ...(priced.unpriced ? { unpriced: true as const } : {}),
    ...(res.simulated ? { simulated: true as const } : {}),
  });
  return parseExtractedMemories(textOf(res.content), opts.maxFacts ?? 5);
}
