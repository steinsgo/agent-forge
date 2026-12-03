import { BudgetExceededError, errorMessage } from "../core/errors.js";
import { extractMemories, type MemoryExtractionOptions } from "./extract.js";
import type { AgentPlugin, RunInfo } from "../core/plugin.js";
import { clip, oneLine, uniqueStrings } from "./normalize.js";
import { DEFAULT_MEMORY_TOKENS, renderMemoryBlock } from "./render.js";
import { memoryTools } from "./tools.js";
import { agentMemoryScope } from "./types.js";
import type { MemoryStore } from "./types.js";

export interface MemoryPluginOptions {
  /**
   * Scopes read by auto-recall and the `recall` tool. Default
   * ["global", "project", "agent:<run.agent>"]; the write scope is always added.
   */
  readScopes?: string[] | ((run: RunInfo) => string[]);
  /** Scope written by `remember` and episodes (and `forget`'s limit). Default "agent:<run.agent>". */
  writeScope?: string | ((run: RunInfo) => string);
  /** How many memories to recall for the run's task into the system prompt. Default 5; 0 disables. */
  autoRecall?: number;
  /** Estimated-token budget of the injected block and of recall results. Default 800. */
  maxTokens?: number;
  /** Expose the remember / recall / forget tools. Default true. */
  tools?: boolean;
  /** After a run ends with status "ok", store an "episode" memory (task → outcome). Default false. */
  recordEpisodes?: boolean;
  /**
   * Mem0-style automatic extraction: after a successful run, one model call
   * pulls durable facts/preferences out of the conversation into memory.
   * Off by default (it costs one extra call per run).
   */
  extract?: MemoryExtractionOptions;
}

/**
 * Letta-style memory for a run: relevant memories are recalled once at run
 * start into a `memory` system block (cache-stable for the whole run), the
 * agent manages its own memory through tools, and successful runs can be
 * logged as episodes. Store failures never fail the run; they are reported as
 * `log` warn events instead.
 */
export function memoryPlugin(store: MemoryStore, opts: MemoryPluginOptions = {}): AgentPlugin {
  const autoRecall = opts.autoRecall ?? 5;
  const maxTokens = opts.maxTokens ?? DEFAULT_MEMORY_TOKENS;
  const writeScopeOf = (run: RunInfo): string =>
    typeof opts.writeScope === "function" ? opts.writeScope(run) : (opts.writeScope ?? agentMemoryScope(run.agent));
  const readScopesOf = (run: RunInfo): string[] => {
    const base =
      typeof opts.readScopes === "function"
        ? opts.readScopes(run)
        : (opts.readScopes ?? ["global", "project", agentMemoryScope(run.agent)]);
    return uniqueStrings([...base, writeScopeOf(run)]);
  };

  return {
    name: "memory",

    async systemBlocks(run) {
      if (!(autoRecall > 0)) return [];
      try {
        const hits = await store.search({ query: run.task, scopes: readScopesOf(run), k: autoRecall });
        const rendered = renderMemoryBlock(hits, { maxTokens });
        run.events.emit({
          type: "memory.recall",
          query: clip(oneLine(run.task), 200),
          hits: rendered.included,
          estTokens: rendered.estTokens,
        });
        return rendered.text ? [{ label: "memory", text: rendered.text }] : [];
      } catch (err) {
        run.events.emit({ type: "log", level: "warn", message: `memory auto-recall failed: ${errorMessage(err)}` });
        return [];
      }
    },

    tools(run) {
      if (opts.tools === false) return [];
      return memoryTools(store, { writeScope: writeScopeOf(run), readScopes: readScopesOf(run), maxTokens });
    },

    async onRunEnd(run, outcome) {
      if (opts.extract && outcome.status === "ok") {
        try {
          for (const input of await extractMemories(run, outcome, opts.extract)) {
            const { record } = await store.add({ ...input, scope: writeScopeOf(run), source: { runId: run.runId, agent: run.agent } });
            run.events.emit({ type: "memory.write", memoryId: record.id, scope: record.scope });
          }
        } catch (err) {
          const skipped = err instanceof BudgetExceededError;
          run.events.emit({ type: "log", level: "warn", message: `memory extraction ${skipped ? "skipped" : "failed"}: ${errorMessage(err)}` });
        }
      }
      if (!opts.recordEpisodes || outcome.status !== "ok") return;
      try {
        const { record } = await store.add({
          text: `Task: ${clip(oneLine(run.task), 200)} → Outcome: ${clip(oneLine(outcome.output), 300) || "(no output)"}`,
          kind: "episode",
          scope: writeScopeOf(run),
          source: { runId: run.runId, agent: run.agent },
        });
        run.events.emit({ type: "memory.write", memoryId: record.id, scope: record.scope });
      } catch (err) {
        run.events.emit({ type: "log", level: "warn", message: `memory episode not recorded: ${errorMessage(err)}` });
      }
    },
  };
}
