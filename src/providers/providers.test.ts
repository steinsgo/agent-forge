import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../core/types.js";
import { userMessage } from "../core/types.js";
import {
  AnthropicProvider,
  AnthropicTokenCounter,
  EchoProvider,
  PromptCacheSimulator,
  ScriptedProvider,
  fromAnthropicMessage,
  hasAnthropicCredentials,
  toAnthropicParams,
} from "./index.js";

const baseReq = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "claude-opus-5-5",
  system: [{ text: "You are a test agent." }],
  messages: [userMessage("hello")],
  maxTokens: 1000,
  ...over,
});

describe("ScriptedProvider", () => {
  it("plays steps in order, infers stop reasons and records calls", async () => {
    const p = new ScriptedProvider([
      { content: [{ type: "tool_use", id: "t1", name: "calc", input: { a: 1 } }] },
      "done",
    ]);
    const r1 = await p.complete(baseReq());
    const r2 = await p.complete(baseReq());
    expect(r1.stopReason).toBe("tool_use");
    expect(r2.stopReason).toBe("end_turn");
    expect(r2.content).toEqual([{ type: "text", text: "done" }]);
    expect(p.calls).toHaveLength(2);
    expect(r1.usage.inputTokens + r1.usage.cacheWriteTokens + r1.usage.cacheReadTokens).toBeGreaterThan(0);
    expect(r1.usage.outputTokens).toBeGreaterThan(0);
    expect(r1.model).toBe("claude-opus-5-5");
  });

  it("supports function steps, exhaustion policies and usage overrides", async () => {
    const fn = new ScriptedProvider((req, i) => `call ${i} with ${req.messages.length} msgs`);
    expect((await fn.complete(baseReq())).content[0]).toEqual({ type: "text", text: "call 0 with 1 msgs" });
    expect((await fn.complete(baseReq())).content[0]).toEqual({ type: "text", text: "call 1 with 1 msgs" });

    const err = new ScriptedProvider(["a"], { onExhausted: "error" });
    await err.complete(baseReq());
    await expect(err.complete(baseReq())).rejects.toThrow(/exhausted/);

    const loop = new ScriptedProvider(["a", "b"], { onExhausted: "loop" });
    const texts = [];
    for (let i = 0; i < 3; i++) texts.push((await loop.complete(baseReq())).content[0]);
    expect(texts).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b" }, { type: "text", text: "a" }]);

    const fixed = new ScriptedProvider([{ content: "x", usage: { inputTokens: 7, outputTokens: 3 } }]);
    const u = (await fixed.complete(baseReq())).usage;
    expect(u.inputTokens).toBe(7);
    expect(u.outputTokens).toBe(3);
  });

  it("streams text through onText and echo works", async () => {
    const chunks: string[] = [];
    await new EchoProvider().complete(baseReq({ messages: [userMessage("ping")] }), { onText: (d) => chunks.push(d) });
    expect(chunks.join("")).toBe("echo: ping");
  });
});

describe("PromptCacheSimulator", () => {
  it("writes a cached prefix once, then reads it", () => {
    const sim = new PromptCacheSimulator(10);
    const big = "stable system prompt ".repeat(200);
    const req = baseReq({ system: [{ text: big, cacheControl: { type: "ephemeral" } }] });
    const first = sim.usageFor(req, 5);
    expect(first.cacheWriteTokens).toBeGreaterThan(0);
    expect(first.cacheReadTokens).toBe(0);
    const second = sim.usageFor({ ...req, messages: [userMessage("a different question")] }, 5);
    expect(second.cacheReadTokens).toBe(first.cacheWriteTokens);
    expect(second.cacheWriteTokens).toBe(0);
  });

  it("does not cache below the minimum and expires entries", () => {
    let now = 0;
    const sim = new PromptCacheSimulator(100_000, 1000, () => now);
    const req = baseReq({ system: [{ text: "short", cacheControl: { type: "ephemeral" } }] });
    expect(sim.usageFor(req, 1).cacheWriteTokens).toBe(0);
    const sim2 = new PromptCacheSimulator(10, 1000, () => now);
    const req2 = baseReq({ system: [{ text: "x".repeat(400), cacheControl: { type: "ephemeral" } }] });
    sim2.usageFor(req2, 1);
    now = 5000;
    expect(sim2.usageFor(req2, 1).cacheReadTokens).toBe(0);
  });

  it("caches the growing tail when cacheTail is set", () => {
    const sim = new PromptCacheSimulator(10);
    const msgs = [userMessage("q1 ".repeat(100))];
    const r1 = sim.usageFor(baseReq({ messages: msgs, cacheTail: true }), 1);
    expect(r1.cacheWriteTokens).toBeGreaterThan(0);
    const msgs2 = [...msgs, { role: "assistant" as const, content: [{ type: "text" as const, text: "a1" }] }, userMessage("q2")];
    const r2 = sim.usageFor(baseReq({ messages: msgs2, cacheTail: true }), 1);
    expect(r2.cacheReadTokens).toBe(r1.cacheWriteTokens);
    expect(r2.cacheWriteTokens).toBeGreaterThan(0);
  });
});

describe("Anthropic mapping", () => {
  it("maps requests to SDK params", () => {
    const params = toAnthropicParams({
      model: "claude-opus-5-5",
      maxTokens: 2000,
      effort: "high",
      cacheTail: true,
      stopSequences: ["STOP"],
      system: [{ text: "sys", cacheControl: { type: "ephemeral" } }, { text: "dyn" }],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object", properties: {} } }],
      messages: [
        userMessage("hi"),
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "thinking", thinking: "", redactedData: "opaque" },
            { type: "tool_use", id: "tu1", name: "t", input: { q: 1 } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", toolUseId: "tu1", content: "bad", isError: true }] },
      ],
    });
    expect(params.system).toEqual([
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
      { type: "text", text: "dyn" },
    ]);
    expect(params.output_config).toEqual({ effort: "high" });
    expect(params.cache_control).toEqual({ type: "ephemeral" });
    expect(params.stop_sequences).toEqual(["STOP"]);
    expect(params.tools?.[0]).toMatchObject({ name: "t", input_schema: { type: "object" } });
    expect(params.messages[1]?.content).toEqual([
      { type: "thinking", thinking: "hmm", signature: "sig" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "tool_use", id: "tu1", name: "t", input: { q: 1 } },
    ]);
    expect(params.messages[2]?.content).toEqual([{ type: "tool_result", tool_use_id: "tu1", content: "bad", is_error: true }]);
  });

  it("sends effort only to models that take it", () => {
    const base = { maxTokens: 10, system: [], messages: [userMessage("x")], effort: "low" as const };
    expect(toAnthropicParams({ ...base, model: "claude-opus-5-5" }).output_config).toEqual({ effort: "low" });
    expect(toAnthropicParams({ ...base, model: "claude-sonnet-4-6" }).output_config).toEqual({ effort: "low" });
    // Claude Haiku 4.5 has no effort parameter: sending one fails the request.
    expect(toAnthropicParams({ ...base, model: "claude-haiku-4-5" }).output_config).toBeUndefined();
    expect(toAnthropicParams({ ...base, model: "claude-haiku-4-5-20251001" }).output_config).toBeUndefined();
    // Unknown (newer) models get it.
    expect(toAnthropicParams({ ...base, model: "claude-future-9" }).output_config).toEqual({ effort: "low" });
  });

  it("maps 1h TTL tail caching and the 1h write split", () => {
    const params = toAnthropicParams({ model: "m", maxTokens: 10, system: [], messages: [userMessage("x")], cacheTail: true, cacheTtl: "1h" });
    expect(params.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    const msg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: "x" }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 } },
    } as unknown as Anthropic.Message;
    expect(fromAnthropicMessage(msg).usage).toMatchObject({ cacheWriteTokens: 100, cacheWrite1hTokens: 60 });
  });

  it("keeps 1h simulated cache entries alive across a 10 minute gap", () => {
    let now = 0;
    const sim = new PromptCacheSimulator(10, 5 * 60_000, () => now);
    const req = baseReq({ system: [{ text: "stable ".repeat(300), cacheControl: { type: "ephemeral", ttl: "1h" } }], cacheTtl: "1h" });
    expect(sim.usageFor(req, 1).cacheWrite1hTokens).toBeGreaterThan(0);
    now = 10 * 60_000;
    expect(sim.usageFor(req, 1).cacheReadTokens).toBeGreaterThan(0);
  });

  it("maps SDK messages back, including usage and cache fields", () => {
    const msg = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      stop_reason: "tool_use",
      stop_sequence: null,
      content: [
        { type: "text", text: "hi", citations: null },
        { type: "tool_use", id: "tu", name: "x", input: { a: 1 } },
      ],
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: null },
    } as unknown as Anthropic.Message;
    const r = fromAnthropicMessage(msg, 42);
    expect(r.stopReason).toBe("tool_use");
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 });
    expect(r.latencyMs).toBe(42);
    expect(r.content[1]).toEqual({ type: "tool_use", id: "tu", name: "x", input: { a: 1 } });
  });

  it("streams through an injected client and counts tokens", async () => {
    const finalMsg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: "streamed" }],
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const seen: unknown[] = [];
    const fake = {
      messages: {
        stream: (params: unknown) => {
          seen.push(params);
          let cb: ((d: string) => void) | undefined;
          return {
            on: (_ev: string, f: (d: string) => void) => { cb = f; },
            finalMessage: async () => { cb?.("streamed"); return finalMsg; },
          };
        },
        create: async () => finalMsg,
        countTokens: async () => ({ input_tokens: 123 }),
      },
    } as unknown as Anthropic;
    const p = new AnthropicProvider({ client: fake, refusalFallback: false });
    const deltas: string[] = [];
    const r = await p.complete(baseReq(), { onText: (d) => deltas.push(d) });
    expect(deltas).toEqual(["streamed"]);
    expect(r.content).toEqual([{ type: "text", text: "streamed" }]);
    expect(seen).toHaveLength(1);
    const counter = new AnthropicTokenCounter(p);
    expect(counter.exact).toBe(true);
    expect(await counter.countText("abc")).toBe(123);

    const nonStream = new AnthropicProvider({ client: fake, stream: false, refusalFallback: false });
    expect((await nonStream.complete(baseReq())).stopReason).toBe("end_turn");
  });

  it("enables server-side refusal fallback through the beta endpoint by default", async () => {
    const finalMsg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-4-8", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } }, { type: "text", text: "rescued" }],
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const sent: Record<string, unknown>[] = [];
    const fake = {
      beta: {
        messages: {
          stream: (params: Record<string, unknown>) => {
            sent.push(params);
            return { on: () => undefined, finalMessage: async () => finalMsg };
          },
          create: async (params: Record<string, unknown>) => {
            sent.push(params);
            return finalMsg;
          },
        },
      },
      messages: { stream: () => { throw new Error("non-beta path must not be used"); } },
    } as unknown as Anthropic;
    const r = await new AnthropicProvider({ client: fake }).complete(baseReq());
    expect(sent[0]).toMatchObject({ betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", model: "claude-opus-5-5" });
    expect(r.model).toBe("claude-opus-4-8");
    expect(r.content).toEqual([
      { type: "opaque", provider: "anthropic", data: { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } } },
      { type: "text", text: "rescued" },
    ]);
    await new AnthropicProvider({ client: fake, stream: false }).complete(baseReq());
    expect(sent[1]).toMatchObject({ fallbacks: "default", stream: false });
  });

  it("adds server-side context editing to beta requests when configured", async () => {
    const sent: Record<string, unknown>[] = [];
    const finalMsg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
    const fake = {
      beta: { messages: { stream: (params: Record<string, unknown>) => (sent.push(params), { on: () => undefined, finalMessage: async () => finalMsg }) } },
    } as unknown as Anthropic;
    const p = new AnthropicProvider({ client: fake, contextEditing: { triggerTokens: 50_000, keepToolUses: 2, clearAtLeastTokens: 10_000, excludeTools: ["load_skill"] } });
    await p.complete(baseReq());
    expect(sent[0]?.["betas"]).toEqual(["server-side-fallback-2026-07-01", "context-management-2025-06-27"]);
    expect(sent[0]?.["context_management"]).toEqual({
      edits: [{
        type: "clear_tool_uses_20250919",
        trigger: { type: "input_tokens", value: 50_000 },
        keep: { type: "tool_uses", value: 2 },
        clear_at_least: { type: "input_tokens", value: 10_000 },
        exclude_tools: ["load_skill"],
      }],
    });
    const plain = new AnthropicProvider({ client: fake, refusalFallback: false, contextEditing: {} });
    expect(plain.betaExtras().betas).toEqual(["context-management-2025-06-27"]);
  });

  it("drops the declined attempt, echoes the fallback marker and prices every attempt", () => {
    const msg = {
      id: "m1", type: "message", role: "assistant", model: "claude-opus-4-8", stop_reason: "tool_use", stop_sequence: null,
      content: [
        { type: "thinking", thinking: "", signature: "sig_primary" },
        { type: "tool_use", id: "declined", name: "write_file", input: {} },
        { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" } },
        { type: "thinking", thinking: "", signature: "sig_fallback" },
        { type: "tool_use", id: "kept", name: "read_file", input: { path: "a" } },
      ],
      usage: {
        input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        iterations: [
          { type: "message", model: "claude-opus-5-5", input_tokens: 50_000, output_tokens: 4000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      },
    } as unknown as Anthropic.Message;
    const r = fromAnthropicMessage(msg);
    expect(r.content.map((b) => (b.type === "tool_use" ? `tool_use:${b.id}` : b.type))).toEqual(["opaque", "thinking", "tool_use:kept"]);
    expect(r.usage).toMatchObject({ inputTokens: 51_000, outputTokens: 4050 });
    // 50k*$4 + 4k*$20 on Opus 5.5, plus 1k*$5 + 50*$25 on Opus 4.8
    expect(r.costUsd).toBeCloseTo(0.2 + 0.08 + 0.005 + 0.00125, 6);
    const echoed = toAnthropicParams({ model: "claude-opus-5-5", maxTokens: 10, system: [], messages: [userMessage("q"), { role: "assistant", content: r.content }] });
    expect((echoed.messages[1]?.content as { type: string }[]).map((b) => b.type)).toEqual(["fallback", "thinking", "tool_use"]);
  });

  it("forwards streamed text on the default (beta) path and maps thinking and stop reasons both ways", async () => {
    const apiContent = [
      { type: "thinking", thinking: "let me see", signature: "sig-1" },
      { type: "redacted_thinking", data: "opaque-bytes" },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "tu_1", name: "search_text", input: { pattern: "x" } },
    ];
    const finalMsg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "model_context_window_exceeded", stop_sequence: null,
      content: apiContent,
      usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    };
    const fake = {
      beta: {
        messages: {
          stream: () => {
            let cb: ((d: string) => void) | undefined;
            return { on: (_e: string, f: (d: string) => void) => void (cb = f), finalMessage: async () => (cb?.("Check"), cb?.("ing."), finalMsg) };
          },
          create: async () => finalMsg,
        },
      },
      messages: { create: async () => finalMsg },
    } as unknown as Anthropic;
    const deltas: string[] = [];
    const r = await new AnthropicProvider({ client: fake }).complete(baseReq(), { onText: (d) => deltas.push(d) });
    expect(deltas).toEqual(["Check", "ing."]);
    expect(r.stopReason).toBe("model_context_window_exceeded");
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0 });
    // Without streaming (beta and plain endpoints), onText gets each text block once.
    for (const opts of [{ stream: false }, { stream: false, refusalFallback: false }]) {
      const once: string[] = [];
      await new AnthropicProvider({ client: fake, ...opts }).complete(baseReq(), { onText: (d) => once.push(d) });
      expect(once).toEqual(["Checking."]);
    }
    // The assistant turn goes back to the API exactly as it came: thinking (signed and redacted) unchanged.
    const params = toAnthropicParams({ ...baseReq(), messages: [userMessage("q"), { role: "assistant", content: r.content }, { role: "user", content: [{ type: "tool_result", toolUseId: "tu_1", content: "found", cacheControl: { type: "ephemeral" } }] }] });
    expect(params.messages[1]?.content).toEqual(apiContent);
    expect(params.messages[2]?.content).toEqual([{ type: "tool_result", tool_use_id: "tu_1", content: "found", cache_control: { type: "ephemeral" } }]);
    // A stop reason forge does not know yet ends the turn normally.
    expect(fromAnthropicMessage({ ...finalMsg, stop_reason: "something_new" } as unknown as Anthropic.Message).stopReason).toBe("end_turn");
  });

  it("rejects structurally invalid conversations before calling the API", async () => {
    const fake = { messages: { stream: () => { throw new Error("must not be called"); } } } as unknown as Anthropic;
    const bad = baseReq({ messages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }] });
    await expect(new AnthropicProvider({ client: fake, refusalFallback: false }).complete(bad)).rejects.toThrow(/first message must be from the user/);
    await expect(new ScriptedProvider(["x"]).complete(bad)).rejects.toThrow(/invalid conversation/);
    await expect(new ScriptedProvider(["x"], { validate: false }).complete(bad)).resolves.toBeDefined();
  });

  it("detects credentials from env", () => {
    expect(hasAnthropicCredentials({})).toBe(false);
    expect(hasAnthropicCredentials({ ANTHROPIC_API_KEY: "x" })).toBe(true);
  });
});

describe("review fixes (fallback pricing)", () => {
  it("prices each fallback attempt with its own 1h cache-write split", async () => {
    const { costOf } = await import("../pricing/models.js");
    const write = { cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 } };
    const declined = { type: "message", model: "claude-fable-5-2", input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, ...write };
    const served = { type: "fallback_message", model: "claude-opus-5-5", input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, ...write };
    const msg = {
      id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "fallback", from: { model: "claude-fable-5-2" }, to: { model: "claude-opus-5-5" } }, { type: "text", text: "ok" }],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, ...write, iterations: [declined, served] },
    };
    const res = fromAnthropicMessage(msg as unknown as Anthropic.Message);
    const expected =
      costOf("claude-fable-5-2", { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 10_000, cacheWrite1hTokens: 10_000 }) +
      costOf("claude-opus-5-5", { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 10_000, cacheWrite1hTokens: 10_000 });
    expect(res.costUsd).toBeCloseTo(expected, 9);
    expect(res.usage.cacheWrite1hTokens).toBe(20_000);
    expect(res.usage.cacheWriteTokens).toBe(20_000);
  });
});
