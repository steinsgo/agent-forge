import { ForgeError } from "../core/errors.js";
import {
  ToolInputError,
  defineTool,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString,
} from "../core/tool.js";
import type { Tool } from "../core/tool.js";
import { estimateTokens } from "../tokens/estimate.js";
import { uniqueStrings } from "./normalize.js";
import { DEFAULT_MEMORY_TOKENS, renderMemoryBlock } from "./render.js";
import { MAX_MEMORY_CHARS, MEMORY_KINDS, isMemoryKind } from "./types.js";
import type { MemoryKind, MemoryStore } from "./types.js";

export interface MemoryToolsOptions {
  /** Scope `remember` writes to — and the only scope `forget` may delete from. */
  writeScope: string;
  /** Scopes `recall` searches; the write scope is always included. */
  readScopes: string[];
  /** Estimated-token budget of one recall result. Default 800. */
  maxTokens?: number;
}

const MAX_RECALL_K = 20;

/**
 * `remember` / `recall` / `forget` tools over a store, confined to the given
 * scopes (Claude-memory-tool style: the agent curates its own memory).
 * Invalid input throws; the runner turns that into an error tool result.
 */
export function memoryTools(store: MemoryStore, opts: MemoryToolsOptions): Tool[] {
  const { writeScope } = opts;
  const readScopes = uniqueStrings([...opts.readScopes, writeScope]);
  const maxTokens = opts.maxTokens ?? DEFAULT_MEMORY_TOKENS;

  const remember = defineTool(
    {
      name: "remember",
      description:
        "Save a durable memory for future runs: one self-contained fact, user preference or lesson learned. " +
        "Saving a near-duplicate updates the existing memory instead. Never store secrets.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: `The memory (max ${MAX_MEMORY_CHARS} characters).` },
          kind: { type: "string", enum: [...MEMORY_KINDS], description: "Default: note." },
          tags: { type: "array", items: { type: "string" }, description: "Optional keywords." },
          importance: { type: "integer", minimum: 1, maximum: 5, description: "1 = trivia … 5 = critical. Default 3." },
        },
        required: ["text"],
        additionalProperties: false,
      },
    },
    async (input, ctx) => {
      const text = requireString(input, "text");
      const kind = optionalKind(input);
      const tags = optionalStringArray(input, "tags");
      const importance = optionalNumber(input, "importance");
      if (importance !== undefined && (importance < 1 || importance > 5)) {
        throw new ToolInputError('"importance" must be between 1 and 5');
      }
      const { record, action } = await store.add({
        text,
        scope: writeScope,
        kind,
        tags,
        importance,
        source: { runId: ctx.runId, agent: ctx.agent },
      });
      ctx.events.emit({ type: "memory.write", memoryId: record.id, scope: record.scope });
      return action === "created"
        ? `Saved new memory ${record.id}.`
        : `Updated existing memory ${record.id} (near-duplicate of what you saved).`;
    },
  );

  const recall = defineTool(
    {
      name: "recall",
      description:
        "Search long-term memory by keywords. Returns the most relevant memories as `- [kind|scope|id] text` lines.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords to search for." },
          k: { type: "integer", minimum: 1, maximum: MAX_RECALL_K, description: "Max results. Default 5." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    async (input, ctx) => {
      const query = requireString(input, "query");
      const k = Math.min(MAX_RECALL_K, Math.max(1, Math.floor(optionalNumber(input, "k") ?? 5)));
      const hits = await store.search({ query, scopes: readScopes, k });
      const rendered = renderMemoryBlock(hits, { maxTokens });
      const content = rendered.text || "No relevant memories found.";
      ctx.events.emit({ type: "memory.recall", query, hits: rendered.included, estTokens: estimateTokens(content) });
      return content;
    },
  );

  const forget = defineTool(
    {
      name: "forget",
      description: "Delete one of your own memories by id (ids are shown by recall), e.g. when it is wrong or outdated.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", description: "Memory id, e.g. mem_…" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
    async (input, ctx) => {
      const id = requireString(input, "id");
      const record = await store.get(id);
      // Memories outside the readable scopes are reported as missing, not as forbidden.
      if (!record || !readScopes.includes(record.scope)) throw new ToolInputError(`no memory with id "${id}"`);
      if (record.scope !== writeScope) {
        throw new ForgeError(
          "forbidden",
          `memory ${id} is in scope "${record.scope}"; only memories in "${writeScope}" can be forgotten`,
        );
      }
      await store.delete(id);
      ctx.events.emit({ type: "log", level: "info", message: `memory ${id} forgotten (scope ${record.scope})` });
      return `Forgot memory ${id}.`;
    },
  );

  return [remember, recall, forget];
}

function optionalKind(input: Record<string, unknown>): MemoryKind | undefined {
  const kind = optionalString(input, "kind");
  if (kind === undefined) return undefined;
  if (!isMemoryKind(kind)) throw new ToolInputError(`"kind" must be one of: ${MEMORY_KINDS.join(", ")}`);
  return kind;
}
