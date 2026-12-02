import type { ContextEmitter } from "./events.js";
import type { JsonSchema, ToolSpec } from "./types.js";

/** Runtime context handed to every tool invocation. */
export interface ToolContext {
  traceId: string;
  runId: string;
  agent: string;
  /** Emits events stamped with this run's context. */
  events: ContextEmitter;
  signal?: AbortSignal;
}

/** Out-of-band signal from a tool to the runner (e.g. hand the conversation off). */
export type ToolControl = { type: "handoff"; to: string; reason?: string } | { type: "stop"; reason?: string };

export interface ToolResultValue {
  content: string;
  isError?: boolean;
  control?: ToolControl;
}

export type ToolOutput = string | ToolResultValue;

/**
 * A tool the model can call. `run` receives the raw (untrusted) JSON input the
 * model produced; validate it (see `requireString` & friends) before use.
 * Throwing is fine: the runner converts errors into `is_error` tool results.
 */
export interface Tool {
  spec: ToolSpec;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> | ToolOutput;
}

export function defineTool(
  spec: { name: string; description: string; inputSchema?: JsonSchema },
  run: Tool["run"],
): Tool {
  return {
    spec: {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema ?? { type: "object", properties: {} },
    },
    run,
  };
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export function requireString(input: Record<string, unknown>, key: string): string {
  const v = input[key];
  if (typeof v !== "string" || v.length === 0) throw new ToolInputError(`"${key}" must be a non-empty string`);
  return v;
}

export function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new ToolInputError(`"${key}" must be a string`);
  return v;
}

export function optionalNumber(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new ToolInputError(`"${key}" must be a number`);
  return v;
}

export function optionalStringArray(input: Record<string, unknown>, key: string): string[] | undefined {
  const v = input[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    throw new ToolInputError(`"${key}" must be an array of strings`);
  }
  return v as string[];
}

export function normalizeToolOutput(out: ToolOutput): ToolResultValue {
  return typeof out === "string" ? { content: out } : out;
}
