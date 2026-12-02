import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent } from "../agents/index.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { defineTool } from "../core/tool.js";
import { delegateTool } from "../orchestration/patterns.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { sendOtlp, traceToOtlp } from "./otlp.js";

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
