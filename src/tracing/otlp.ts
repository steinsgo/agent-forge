import { createHash } from "node:crypto";
import { parseBackendModel } from "../backends/provider.js";
import type { ForgeEvent } from "../core/events.js";
import { getPricing } from "../pricing/models.js";

/**
 * Convert an agent-forge trace (its event stream) into OTLP/JSON spans so it
 * can be sent to any OpenTelemetry backend (Jaeger, Tempo, Honeycomb,
 * Langfuse…). Span tree: one span per run (nested by parentRunId), with child
 * spans per model call ("chat <model>") and tool call ("execute_tool <name>").
 * Attributes follow the OpenTelemetry gen_ai semantic conventions where they
 * exist, plus `forge.*` extras. Other events become span events on the run.
 */

type AttrValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
export interface OtlpAttribute {
  key: string;
  value: AttrValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  events: { timeUnixNano: string; name: string; attributes: OtlpAttribute[] }[];
  status: { code: number; message?: string };
}

export interface OtlpExport {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: { scope: { name: string; version: string }; spans: OtlpSpan[] }[];
  }[];
}

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const STATUS_OK = 1;
const STATUS_ERROR = 2;

function hexId(input: string, bytes: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, bytes * 2);
}

function nanos(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${BigInt(ms) * 1_000_000n}` : "0";
}

function attr(key: string, v: string | number | boolean | undefined): OtlpAttribute[] {
  if (v === undefined) return [];
  if (typeof v === "string") return [{ key, value: { stringValue: v } }];
  if (typeof v === "boolean") return [{ key, value: { boolValue: v } }];
  return Number.isInteger(v) ? [{ key, value: { intValue: String(v) } }] : [{ key, value: { doubleValue: v } }];
}

/** The vendor behind an agent CLI (`codex:…`), as OpenTelemetry names GenAI providers. */
const CLI_PROVIDER = { "claude-code": "anthropic", codex: "openai", gemini: "gcp.gemini" } as const;

/**
 * `gen_ai.provider.name` for a model id: the agent CLI's vendor, else the
 * priced model's vendor. Undefined when forge cannot tell (a local model
 * behind an OpenAI-style server): no attribute beats a wrong one.
 */
export function genAiProvider(model: string): string | undefined {
  const cli = parseBackendModel(model);
  if (cli) return CLI_PROVIDER[cli.backend];
  const priced = getPricing(model.replace(/^openai:/, ""));
  if (!priced) return model.startsWith("openai:") ? "openai" : undefined;
  const vendor = priced.vendor ?? "anthropic";
  return vendor === "google" ? "gcp.gemini" : vendor;
}

export function traceToOtlp(traceId: string, events: readonly ForgeEvent[], opts: { serviceName?: string; version?: string } = {}): OtlpExport {
  const otTrace = hexId(traceId, 16);
  const spans: OtlpSpan[] = [];
  const runSpans = new Map<string, OtlpSpan>();
  const modelStarts = new Map<string, ForgeEvent>();
  const toolStarts = new Map<string, Extract<ForgeEvent, { type: "tool.call" }>>();
  const lastTs = events.at(-1)?.ts ?? new Date().toISOString();

  const runSpanFor = (e: ForgeEvent): OtlpSpan | undefined => (e.runId ? runSpans.get(e.runId) : undefined);
  // Per run, the cost of its own calls (turn ≥ 1) that an offline provider made up: simulated, not spent.
  const simulatedByRun = new Map<string, number>();
  for (const e of events) {
    if (e.type === "model.response" && e.simulated && e.runId && e.turn >= 1) simulatedByRun.set(e.runId, (simulatedByRun.get(e.runId) ?? 0) + e.costUsd);
  }

  for (const e of events) {
    switch (e.type) {
      case "run.start": {
        if (!e.runId) break;
        const span: OtlpSpan = {
          traceId: otTrace,
          spanId: hexId(`run:${e.runId}`, 8),
          ...(e.parentRunId ? { parentSpanId: hexId(`run:${e.parentRunId}`, 8) } : {}),
          name: `invoke_agent ${e.agent ?? "agent"}`,
          kind: SPAN_KIND_INTERNAL,
          startTimeUnixNano: nanos(e.ts),
          endTimeUnixNano: nanos(lastTs),
          attributes: [
            ...attr("gen_ai.operation.name", "invoke_agent"),
            ...attr("gen_ai.agent.name", e.agent),
            ...attr("gen_ai.request.model", e.model),
            ...attr("forge.run_id", e.runId),
            ...attr("forge.task", e.task.slice(0, 1000)),
          ],
          events: [],
          status: { code: 0 },
        };
        runSpans.set(e.runId, span);
        spans.push(span);
        break;
      }
      case "run.end": {
        const span = runSpanFor(e);
        if (!span) break;
        span.endTimeUnixNano = nanos(e.ts);
        span.attributes.push(
          ...attr("forge.status", e.status),
          ...attr("forge.turns", e.turns),
          ...attr("forge.cost_usd", e.costUsd),
          ...(e.runId && simulatedByRun.has(e.runId) ? attr("forge.simulated_cost_usd", Math.min(simulatedByRun.get(e.runId) as number, e.costUsd)) : []),
          ...attr("gen_ai.usage.input_tokens", e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens),
          ...attr("gen_ai.usage.output_tokens", e.usage.outputTokens),
        );
        span.status = e.status === "ok" ? { code: STATUS_OK } : { code: STATUS_ERROR, message: e.error ?? e.status };
        break;
      }
      case "model.request":
        if (e.runId) modelStarts.set(`${e.runId}:${e.turn}`, e);
        break;
      case "model.response": {
        const key = `${e.runId}:${e.turn}`;
        const start = modelStarts.get(key);
        const parent = runSpanFor(e);
        spans.push({
          traceId: otTrace,
          spanId: hexId(`model:${key}:${e.ts}`, 8),
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          name: `chat ${e.model}`,
          kind: SPAN_KIND_CLIENT,
          startTimeUnixNano: nanos(start?.ts ?? e.ts),
          endTimeUnixNano: nanos(e.ts),
          attributes: [
            ...attr("gen_ai.operation.name", "chat"),
            // Both names: gen_ai.system (older semantic conventions, still read by many tools) and its successor.
            ...attr("gen_ai.system", genAiProvider(e.model)),
            ...attr("gen_ai.provider.name", genAiProvider(e.model)),
            ...attr("gen_ai.request.model", e.model),
            ...attr("gen_ai.response.finish_reasons", e.stopReason),
            ...attr("gen_ai.usage.input_tokens", e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens),
            ...attr("gen_ai.usage.output_tokens", e.usage.outputTokens),
            ...attr("forge.usage.cache_read_tokens", e.usage.cacheReadTokens),
            ...attr("forge.usage.cache_write_tokens", e.usage.cacheWriteTokens),
            ...attr("forge.cost_usd", e.costUsd),
            // Made up by an offline provider (echo, scripted): its usage and cost are simulated, not spent.
            ...(e.simulated ? attr("forge.simulated", true) : []),
            ...attr("forge.turn", e.turn),
            ...(start && start.type === "model.request" ? attr("forge.est_input_tokens", start.estInputTokens) : []),
          ],
          events: [],
          status: { code: e.stopReason === "refusal" ? STATUS_ERROR : STATUS_OK },
        });
        break;
      }
      case "tool.call":
        toolStarts.set(e.toolUseId, e);
        break;
      case "tool.result": {
        const start = toolStarts.get(e.toolUseId);
        const parent = runSpanFor(e);
        spans.push({
          traceId: otTrace,
          spanId: hexId(`tool:${e.toolUseId}`, 8),
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          name: `execute_tool ${e.tool}`,
          kind: SPAN_KIND_INTERNAL,
          startTimeUnixNano: nanos(start?.ts ?? e.ts),
          endTimeUnixNano: nanos(e.ts),
          attributes: [
            ...attr("gen_ai.operation.name", "execute_tool"),
            ...attr("gen_ai.tool.name", e.tool),
            ...attr("gen_ai.tool.call.id", e.toolUseId),
            ...attr("forge.est_tokens", e.estTokens),
          ],
          events: [],
          status: e.isError ? { code: STATUS_ERROR, message: e.preview.slice(0, 200) } : { code: STATUS_OK },
        });
        break;
      }
      default: {
        const span = runSpanFor(e) ?? spans[0];
        if (!span) break;
        const { type, ts, traceId: _t, runId: _r, parentRunId: _p, agent: _a, ...rest } = e as ForgeEvent & Record<string, unknown>;
        const attributes: OtlpAttribute[] = [];
        for (const [k, v] of Object.entries(rest)) {
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") attributes.push(...attr(`forge.${k}`, v));
        }
        span.events.push({ timeUnixNano: nanos(ts), name: type, attributes });
      }
    }
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: [...attr("service.name", opts.serviceName ?? "agent-forge"), ...attr("forge.trace_id", traceId)] },
        scopeSpans: [{ scope: { name: "agent-forge", version: opts.version ?? "0.1.0" }, spans }],
      },
    ],
  };
}

/** POST an export to an OTLP/HTTP JSON endpoint (e.g. http://localhost:4318/v1/traces). */
export async function sendOtlp(endpoint: string, payload: OtlpExport, headers: Record<string, string> = {}): Promise<void> {
  const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`OTLP endpoint answered ${res.status} ${res.statusText}`);
}
