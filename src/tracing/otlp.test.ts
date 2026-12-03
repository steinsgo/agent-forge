import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent } from "../agents/index.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { defineTool } from "../core/tool.js";
import { delegateTool } from "../orchestration/patterns.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { genAiProvider, sendOtlp, traceToOtlp } from "./otlp.js";

async function sampleTrace() {
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  const ping = defineTool({ name: "ping", description: "p" }, () => "pong");
  const provider = new ScriptedProvider((req) => {
    const who = /^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1];
    const n = req.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result").length;
    if (who === "lead") return n === 0 ? { content: [{ type: "tool_use", id: "d1", name: "delegate", input: { agent: "worker", task: "ping it" } }] } : "lead done";
    return n === 0 ? { content: [{ type: "tool_use", id: "p1", name: "ping", input: {} }] } : "worker done";
  });
  const runtime = new AgentRuntime({ provider, bus });
  const worker = defineAgent({ name: "worker", instructions: "[worker] w", tools: [ping] });
  const r = await runtime.run(defineAgent({ name: "lead", instructions: "[lead] l", tools: [delegateTool(runtime, [worker])] }), "go");
  return { r, events };
}

describe("traceToOtlp", () => {
  it("builds a nested span tree with gen_ai attributes", async () => {
    const { r, events } = await sampleTrace();
    const otlp = traceToOtlp(r.traceId, events);
    const spans = otlp.resourceSpans[0]!.scopeSpans[0]!.spans;
    const byName = (prefix: string) => spans.filter((s) => s.name.startsWith(prefix));
    expect(byName("invoke_agent")).toHaveLength(2);
    expect(byName("chat ")).toHaveLength(4);
    expect(byName("execute_tool").map((s) => s.name).sort()).toEqual(["execute_tool delegate", "execute_tool ping"]);
    const lead = spans.find((s) => s.name === "invoke_agent lead")!;
    const worker = spans.find((s) => s.name === "invoke_agent worker")!;
    expect(worker.parentSpanId).toBe(lead.spanId);
    expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
    expect(lead.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(lead.spanId).toMatch(/^[0-9a-f]{16}$/);
    const chat = byName("chat ")[0]!;
    expect(chat.attributes.find((a) => a.key === "gen_ai.usage.output_tokens")).toBeDefined();
    expect(lead.status.code).toBe(1);
    expect(lead.events.some((e) => e.name === "agent.delegate")).toBe(true);
    expect(BigInt(lead.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(lead.startTimeUnixNano));
  });

  it("posts to an OTLP/HTTP endpoint", async () => {
    const { r, events } = await sampleTrace();
    let received = "";
    const server = createServer((req, res) => {
      req.on("data", (c) => (received += c));
      req.on("end", () => res.writeHead(200).end("{}"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    await sendOtlp(`http://127.0.0.1:${port}/v1/traces`, traceToOtlp(r.traceId, events));
    server.close();
    expect(JSON.parse(received).resourceSpans[0].scopeSpans[0].spans.length).toBeGreaterThan(5);
  });
});

describe("OTLP details", () => {
  it("names each call's provider from its model (agent CLIs, priced models), and leaves unknown ones out", () => {
    expect(genAiProvider("claude-opus-5-5")).toBe("anthropic");
    expect(genAiProvider("claude-code:haiku")).toBe("anthropic");
    expect(genAiProvider("codex:gpt-5.2-codex")).toBe("openai");
    expect(genAiProvider("gemini")).toBe("gcp.gemini");
    expect(genAiProvider("gpt-5.4")).toBe("openai");
    expect(genAiProvider("gemini-3.1-pro")).toBe("gcp.gemini");
    expect(genAiProvider("openai:qwen3:8b")).toBe("openai");
    expect(genAiProvider("qwen3:8b")).toBeUndefined();
    const ts = "2026-12-04T00:00:00.000Z";
    const response = (model: string, runId: string): ForgeEvent =>
      ({ type: "model.response", ts, traceId: "t", runId, agent: "a", model, turn: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.5, stopReason: "refusal", latencyMs: 1 }) as ForgeEvent;
    const spans = traceToOtlp("t", [response("codex:gpt-5.2-codex", "r1"), response("qwen3:8b", "r2")]).resourceSpans[0]!.scopeSpans[0]!.spans;
    const attrs = (i: number) => Object.fromEntries(spans[i]!.attributes.map((a) => [a.key, a.value]));
    expect(attrs(0)["gen_ai.system"]).toEqual({ stringValue: "openai" });
    expect(attrs(0)["gen_ai.provider.name"]).toEqual({ stringValue: "openai" });
    expect(attrs(0)["forge.cost_usd"]).toEqual({ doubleValue: 0.5 });
    expect(attrs(1)["gen_ai.system"]).toBeUndefined();
    expect(spans[0]!.status.code).toBe(2); // a refusal is an error
    expect(spans[0]!.parentSpanId).toBeUndefined(); // no run.start in this trace
  });

  it("marks failed runs and tool errors, keeps orphan events on the first span, and survives bad timestamps", () => {
    const base = { traceId: "t", agent: "a" };
    const events = [
      { ...base, type: "log", ts: "2026-12-04T00:00:00.000Z", level: "info", message: "before any run" },
      { ...base, type: "run.start", ts: "2026-12-04T00:00:01.000Z", runId: "r1", task: "x", model: "m" },
      { ...base, type: "run.start", ts: "2026-12-04T00:00:01.000Z", task: "no run id" },
      { ...base, type: "tool.call", ts: "2026-12-04T00:00:02.000Z", runId: "r1", tool: "read_file", toolUseId: "u1", input: {} },
      { ...base, type: "tool.result", ts: "2026-12-04T00:00:03.000Z", runId: "r1", tool: "read_file", toolUseId: "u1", isError: true, executed: true, preview: "no such file", estTokens: 3 },
      { ...base, type: "log", ts: "not a date", runId: "r1", level: "warn", message: "odd", ok: false },
      { ...base, type: "run.end", ts: "2026-12-04T00:00:04.000Z", runId: "r1", status: "budget_exceeded", turns: 1, costUsd: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { ...base, type: "run.end", ts: "2026-12-04T00:00:04.000Z", runId: "nope", status: "ok", turns: 1, costUsd: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    ] as unknown as ForgeEvent[];
    const spans = traceToOtlp("t", events).resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans.map((s) => s.name)).toEqual(["invoke_agent a", "execute_tool read_file"]);
    expect(spans[0]!.status).toEqual({ code: 2, message: "budget_exceeded" });
    expect(spans[1]!.status).toEqual({ code: 2, message: "no such file" });
    const odd = spans[0]!.events.find((e) => e.name === "log");
    expect(odd?.timeUnixNano).toBe("0");
    expect(odd?.attributes).toContainEqual({ key: "forge.ok", value: { boolValue: false } });
    // An event before any run has no span to sit on and is dropped, not thrown.
    expect(JSON.stringify(spans)).not.toContain("before any run");
  });

  it("reports an endpoint that refuses the export", async () => {
    const server = createServer((_req, res) => void res.writeHead(401, "Unauthorized").end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      await expect(sendOtlp(`http://127.0.0.1:${port}/v1/traces`, traceToOtlp("t", []))).rejects.toThrow(/OTLP endpoint answered 401 Unauthorized/);
    } finally {
      server.close();
    }
  });
});
