import type { Usage } from "../core/types.js";

/**
 * Per-model list prices in USD per million tokens. Update here only — nothing
 * else in the codebase hard-codes prices.
 *
 * - Anthropic (first-party API): Claude API reference, prices cached
 *   2026-11-03. Cache writes are 1.25x base input for the 5-minute TTL and 2x
 *   for the 1-hour TTL; cache reads are model-specific (0.025x–0.1x).
 * - OpenAI and Google: read on the vendors' official pricing pages on
 *   2026-12-03 (developers.openai.com/api/docs/pricing, Standard tier;
 *   aistudio.google.com/docs/pricing, paid tier, text input). They are here so
 *   agents run through Codex CLI / Gemini CLI count against USD budgets. Cache
 *   reads use the "cached input" price; there is no cache-write premium, so
 *   writes are billed as input. Context windows are not recorded for them (0).
 */
export interface ModelPricing {
  id: string;
  label: string;
  /** Who sells the model (default "anthropic"). */
  vendor?: "anthropic" | "openai" | "google";
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWrite5mPerMTok: number;
  cacheWrite1hPerMTok: number;
  contextWindow: number;
  maxOutputTokens: number;
  /** Price tier applied when a request's total input exceeds the threshold. */
  longContext?: {
    thresholdTokens: number;
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok: number;
  };
  /** false: the model takes no `effort` parameter (Claude Haiku 4.5); requests leave it out. */
  effort?: false;
  /** Registered from the workspace's `.forge/pricing.json`, not forge's own table. */
  custom?: true;
  /** Cache rates a pricing file left out (filled with defaults; an override of a known model scales the model's own instead). */
  defaulted?: ("cacheReadPerMTok" | "cacheWrite5mPerMTok" | "cacheWrite1hPerMTok")[];
  /** A published price change: these prices apply up to (excluding) this ISO date… */
  until?: string;
  /** …and these from that date on. */
  then?: Pick<ModelPricing, "inputPerMTok" | "outputPerMTok" | "cacheReadPerMTok" | "cacheWrite5mPerMTok" | "cacheWrite1hPerMTok">;
}

function model(
  id: string,
  label: string,
  input: number,
  output: number,
  cacheRead: number,
  contextWindow = 1_000_000,
  maxOutputTokens = 128_000,
): ModelPricing {
  return {
    id,
    label,
    inputPerMTok: input,
    outputPerMTok: output,
    cacheReadPerMTok: cacheRead,
    cacheWrite5mPerMTok: round6(input * 1.25),
    cacheWrite1hPerMTok: round6(input * 2),
    contextWindow,
    maxOutputTokens,
  };
}

/** OpenAI / Google list price: cached-input reads, no cache-write premium (writes billed as input). */
function vendorModel(
  vendor: "openai" | "google",
  id: string,
  label: string,
  input: number,
  output: number,
  cacheRead: number,
  extra: Pick<ModelPricing, "longContext" | "until" | "then"> = {},
): ModelPricing {
  return { id, label, vendor, inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: cacheRead, cacheWrite5mPerMTok: input, cacheWrite1hPerMTok: input, contextWindow: 0, maxOutputTokens: 0, ...extra };
}

/** OpenAI's long-context tier: input over 272K tokens. */
const openaiLong = (input: number, cacheRead: number, output: number) => ({ longContext: { thresholdTokens: 272_000, inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: cacheRead } });

/** Prices Google announced for 2027-01-01 (Gemini 3.6/3.8 Flash). */
const flash2027 = { until: "2027-01-01", then: { inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.15, cacheWrite5mPerMTok: 1.5, cacheWrite1hPerMTok: 1.5 } };

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

const BUILTIN: ModelPricing[] = [
  model("claude-fable-5-2", "Claude Fable 5.2", 8, 40, 0.2),
  model("claude-mythos-5-2", "Claude Mythos 5.2", 8, 40, 0.2),
  model("claude-fable-5-1", "Claude Fable 5.1", 10, 50, 0.25),
  model("claude-mythos-5-1", "Claude Mythos 5.1", 10, 50, 0.25),
  model("claude-fable-5", "Claude Fable 5", 10, 50, 1.0),
  model("claude-opus-5-5", "Claude Opus 5.5", 4, 20, 0.2),
  model("claude-opus-5", "Claude Opus 5", 5, 25, 0.5),
  model("claude-opus-4-8", "Claude Opus 4.8", 5, 25, 0.5),
  model("claude-opus-4-7", "Claude Opus 4.7", 5, 25, 0.5),
  model("claude-opus-4-6", "Claude Opus 4.6", 5, 25, 0.5),
  model("claude-sonnet-5-5", "Claude Sonnet 5.5", 2, 10, 0.1),
  model("claude-sonnet-5", "Claude Sonnet 5", 2, 10, 0.2),
  model("claude-sonnet-4-6", "Claude Sonnet 4.6", 3, 15, 0.3),
  {
    ...model("claude-haiku-5-5", "Claude Haiku 5.5", 0.1, 0.5, 0.01),
    longContext: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05 },
  },
  { ...model("claude-haiku-4-5", "Claude Haiku 4.5", 1, 5, 0.1, 200_000, 64_000), effort: false },

  // OpenAI (Standard tier; long context = more than 272K input tokens)
  vendorModel("openai", "gpt-5", "GPT-5", 1.25, 10, 0.125),
  vendorModel("openai", "gpt-5-mini", "GPT-5 mini", 0.25, 2, 0.025),
  vendorModel("openai", "gpt-5.2", "GPT-5.2", 1.75, 14, 0.175),
  vendorModel("openai", "gpt-5.3-codex", "GPT-5.3-Codex", 1.75, 14, 0.175),
  vendorModel("openai", "gpt-5.4", "GPT-5.4", 2.5, 15, 0.25, openaiLong(5, 0.5, 22.5)),
  vendorModel("openai", "gpt-5.4-mini", "GPT-5.4 mini", 0.75, 4.5, 0.075),
  vendorModel("openai", "gpt-5.4-nano", "GPT-5.4 nano", 0.2, 1.25, 0.02),
  vendorModel("openai", "gpt-5.5", "GPT-5.5", 5, 30, 0.5, openaiLong(10, 1, 45)),
  vendorModel("openai", "gpt-5.6-sol", "GPT-5.6 Sol", 5, 30, 0.5, openaiLong(10, 1, 45)),
  vendorModel("openai", "gpt-5.6-terra", "GPT-5.6 Terra", 2, 12, 0.2, openaiLong(4, 0.4, 18)),
  vendorModel("openai", "gpt-5.6-luna", "GPT-5.6 Luna", 0.2, 1.2, 0.02, openaiLong(0.4, 0.04, 1.8)),
  vendorModel("openai", "gpt-6-sol", "GPT-6 Sol", 2, 10, 0.2, openaiLong(4, 0.4, 15)),
  vendorModel("openai", "gpt-6-astra", "GPT-6 Astra", 10, 50, 1, openaiLong(20, 2, 75)),
  vendorModel("openai", "gpt-6-luna", "GPT-6 Luna", 0.1, 0.5, 0.01, openaiLong(0.2, 0.02, 0.75)),
  vendorModel("openai", "gpt-6.1-sol", "GPT-6.1 Sol", 2, 10, 0.1, openaiLong(4, 0.2, 15)),
  vendorModel("openai", "gpt-6.1-terra", "GPT-6.1 Terra", 1, 5, 0.05, openaiLong(2, 0.1, 7.5)),
  vendorModel("openai", "gpt-6.2-sol", "GPT-6.2 Sol", 2, 10, 0.1, openaiLong(4, 0.2, 15)),
  vendorModel("openai", "gpt-6.2-astra", "GPT-6.2 Astra", 8, 40, 0.4, openaiLong(16, 0.8, 60)),

  // Google (paid tier, text input; output prices include thinking tokens)
  vendorModel("google", "gemini-3.1-pro", "Gemini 3.1 Pro", 2, 12, 0.2, { longContext: { thresholdTokens: 200_000, inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 } }),
  vendorModel("google", "gemini-3-flash", "Gemini 3 Flash", 0.5, 3, 0.05),
  vendorModel("google", "gemini-3.6-flash", "Gemini 3.6 Flash", 0.75, 3.75, 0.075, flash2027),
  vendorModel("google", "gemini-3.8-flash", "Gemini 3.8 Flash", 0.75, 3.75, 0.075, flash2027),
  vendorModel("google", "gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", 0.3, 2.5, 0.03),
  vendorModel("google", "gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite", 0.25, 1.5, 0.025),
  vendorModel("google", "gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", 0.1, 0.4, 0.01),
  vendorModel("google", "gemini-4-carbon", "Gemini 4 Carbon", 4, 20, 0.2),
  vendorModel("google", "gemini-4-neon", "Gemini 4 Neon", 3, 15, 0.15),
  vendorModel("google", "gemini-4-hydrogen", "Gemini 4 Hydrogen", 1.5, 7.5, 0.075),
];

export const DEFAULT_MODEL = "claude-opus-5-5";

/**
 * Family aliases as Claude Code subagents write them (`model: sonnet`), mapped
 * to the newest model of that family. Used when importing subagents and plugins.
 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

/** `sonnet` → `claude-sonnet-5-5`; anything else unchanged. */
export function resolveModelAlias(model: string): string {
  return MODEL_ALIASES[model.trim().toLowerCase()] ?? model;
}

/** Built-in prices plus registerPricing() calls: permanent for the process. */
const base = new Map<string, ModelPricing>(BUILTIN.map((p) => [p.id, p]));
/** Prices from open workspaces' `.forge/pricing.json`, oldest first; the newest one applies. */
const installed: { token: number; prices: Map<string, ModelPricing> }[] = [];
let nextToken = 1;
/** What lookups read: `base` overlaid with the newest installed workspace prices. */
const registry = new Map<string, ModelPricing>(base);

function rebuild(): void {
  registry.clear();
  for (const [id, p] of base) registry.set(id, p);
  for (const [id, p] of installed.at(-1)?.prices ?? []) registry.set(id, p);
}

/** Routing prefixes of model ids (`openai:gpt-x`, `codex:o4`) that are not part of the priced id. */
const ROUTING_PREFIX = /^(?:openai|codex|gemini|claude-code):/;

/**
 * The model id a call is priced by: a `.forge/pricing.json` price for the
 * requested id first (e.g. an Azure deployment name, whose server reports the
 * underlying model), then the id the provider reported, then — only when the
 * provider reported no other model — the requested id (routing prefix
 * removed). A server that answers with a model forge cannot price (a local
 * model behind an OpenAI-style endpoint that ignores `model`) is unpriced, not
 * billed as whatever was asked for. Undefined when there is no price.
 */
export function pricedModelId(reported: string | undefined, requested: string): string | undefined {
  const asked = requested.replace(ROUTING_PREFIX, "");
  if (getPricing(asked)?.custom) return asked;
  if (reported && getPricing(reported)) return reported;
  const sameModel = !reported || reported.replace(ROUTING_PREFIX, "") === asked;
  if (sameModel && getPricing(asked)) return asked;
  return undefined;
}

/**
 * Whether forge can price this model id now: the built-in table (and
 * registerPricing), or the given workspace prices (`.forge/pricing.json` as it
 * is on disk), whatever workspace prices are installed in this process.
 */
export function hasPrice(modelId: string, workspace: readonly ModelPricing[] = []): boolean {
  const id = modelId.replace(ROUTING_PREFIX, "");
  const prices = (p: ModelPricing) => p.id === id || isVariantOf(id, p.id);
  return [...base.values()].some(prices) || workspace.some(prices);
}

/** The built-in (or registerPricing) entry for exactly this id, ignoring workspace prices. */
export function basePricing(id: string): ModelPricing | undefined {
  return base.get(id);
}

/**
 * What one model call cost: the provider's own figure when it reports one (a
 * CLI backend), else priced by `pricedModelId`. `unpriced` when neither works
 * (the cost is then 0, i.e. unknown).
 */
export function callCost(res: { model?: string; costUsd?: number; usage: Usage }, requested: string): { costUsd: number; unpriced: boolean } {
  if (res.costUsd !== undefined) return { costUsd: res.costUsd, unpriced: false };
  const id = pricedModelId(res.model, requested);
  return id ? { costUsd: costOf(id, res.usage), unpriced: false } : { costUsd: 0, unpriced: true };
}

/** Register or override pricing (custom / fine-tuned / proxy model ids) for the rest of the process. */
export function registerPricing(p: ModelPricing): void {
  base.set(p.id, p);
  rebuild();
}

/**
 * A workspace price for a model forge already knows changes its prices, not
 * what it is: the vendor, effort support (`effort: false`), context window and
 * output limit (unless given) and label stay, and a long-context tier keeps
 * its threshold with its rates scaled like the base rates. A scheduled price
 * change (`until`/`then`) no longer applies — the workspace's price is the price.
 */
export function overridePricing(known: ModelPricing | undefined, p: ModelPricing): ModelPricing {
  if (!known) return p;
  const now = effective(known, new Date());
  const scaled = (tier: number, was: number, is: number) => (was > 0 ? (tier * is) / was : tier);
  const { until: _until, then: _then, longContext: _lc, effort: _effort, vendor: _vendor, defaulted, ...rest } = p;
  // Cache rates the file left out keep the model's own discount/premium, scaled like the input rate.
  const cache = Object.fromEntries(
    (defaulted ?? []).map((k) => [k, scaled(now[k], now.inputPerMTok, p.inputPerMTok)]),
  ) as Partial<Pick<ModelPricing, "cacheReadPerMTok" | "cacheWrite5mPerMTok" | "cacheWrite1hPerMTok">>;
  return {
    ...rest,
    ...cache,
    label: p.label && p.label !== p.id ? p.label : known.label,
    contextWindow: p.contextWindow || known.contextWindow,
    maxOutputTokens: p.maxOutputTokens || known.maxOutputTokens,
    ...(known.vendor ? { vendor: known.vendor } : {}),
    ...(known.effort === false ? { effort: false as const } : {}),
    ...(known.longContext
      ? {
          longContext: {
            thresholdTokens: known.longContext.thresholdTokens,
            inputPerMTok: scaled(known.longContext.inputPerMTok, now.inputPerMTok, p.inputPerMTok),
            outputPerMTok: scaled(known.longContext.outputPerMTok, now.outputPerMTok, p.outputPerMTok),
            // The cache read rate this override ends up with (a left-out one is the scaled default, not `input`).
            cacheReadPerMTok: scaled(known.longContext.cacheReadPerMTok, now.cacheReadPerMTok, cache.cacheReadPerMTok ?? p.cacheReadPerMTok),
          },
        }
      : {}),
  };
}

/**
 * Apply a workspace's `.forge/pricing.json` prices (overrides of known models
 * keep their traits, see overridePricing) on top of the built-in table. The
 * newest installation applies — another workspace opened later in the same
 * process replaces them — until it is cleared with the returned token, when
 * the previous one (if still installed) applies again.
 */
export function setWorkspacePricing(models: readonly ModelPricing[]): number {
  const token = nextToken++;
  installed.push({ token, prices: new Map(models.map((m) => [m.id, overridePricing(base.get(m.id), m)])) });
  rebuild();
  return token;
}

/** Remove the prices installed with `token` (e.g. when its workspace closes). */
export function clearWorkspacePricing(token: number): void {
  const at = installed.findIndex((x) => x.token === token);
  if (at < 0) return;
  installed.splice(at, 1);
  rebuild();
}

export function listPricing(): ModelPricing[] {
  return [...registry.values()];
}

/**
 * Resolve pricing for a model id. Accepts platform prefixes and suffixes such
 * as `anthropic.claude-opus-5-5`, `us.anthropic.claude-opus-5-5` or
 * `claude-opus-5-5@20260101` / `claude-opus-5-5-fast` by longest-id match.
 */
export function getPricing(modelId: string, at: Date = new Date()): ModelPricing | undefined {
  let best = registry.get(modelId);
  if (!best) {
    for (const p of registry.values()) {
      if (isVariantOf(modelId, p.id) && (!best || p.id.length > best.id.length)) best = p;
    }
  }
  return best ? effective(best, at) : undefined;
}

/**
 * Suffixes that name the same model (date, version, deployment), as opposed to
 * a sibling with its own price: `gpt-5-pro`, `gpt-5-nano` or `gpt-5.2-codex`
 * must not be billed as `gpt-5` / `gpt-5.2`.
 */
const VARIANT_SUFFIX = /^(?:-\d{8}|-\d{4}-\d{2}-\d{2}|@[\w.-]+|-v\d+(?::\d+)?|-fast|-latest|-preview(?:-\d[\w.]*)*)*$/;

/** `us.anthropic.claude-opus-5-5-v1:0` or `codex:gpt-5.4@2026-11` is a variant of the registered id; `gpt-5-pro` is not one of `gpt-5`. */
function isVariantOf(modelId: string, id: string): boolean {
  const at = modelId.indexOf(id);
  if (at < 0) return false;
  const before = modelId.slice(0, at);
  return (before === "" || /[.:/]$/.test(before)) && VARIANT_SUFFIX.test(modelId.slice(at + id.length));
}

/** Apply a published price change once its date has come. */
function effective(p: ModelPricing, at: Date): ModelPricing {
  if (!p.until || !p.then || at.getTime() < Date.parse(p.until)) return p;
  const { until: _until, then, ...rest } = p;
  return { ...rest, ...then };
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  /** False when the model has no known price (cost reported as 0). */
  priced: boolean;
}

export interface CostOptions {
  cacheTtl?: "5m" | "1h";
}

export function costBreakdown(modelId: string, usage: Usage, opts: CostOptions = {}): CostBreakdown {
  const p = getPricing(modelId);
  if (!p) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, priced: false };
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const long = p.longContext && promptTokens > p.longContext.thresholdTokens ? p.longContext : undefined;
  const inRate = long?.inputPerMTok ?? p.inputPerMTok;
  const outRate = long?.outputPerMTok ?? p.outputPerMTok;
  const readRate = long?.cacheReadPerMTok ?? p.cacheReadPerMTok;
  // Cache writes are a multiple of the input rate (long-context tier included):
  // Anthropic 1.25x for 5m and 2x for 1h; vendors without a write premium 1x.
  // Use the provider's 5m/1h split when present.
  const m5 = p.inputPerMTok > 0 ? p.cacheWrite5mPerMTok / p.inputPerMTok : 1.25;
  const m1h = p.inputPerMTok > 0 ? p.cacheWrite1hPerMTok / p.inputPerMTok : 2;
  const writes1h = opts.cacheTtl === "1h" ? usage.cacheWriteTokens : Math.min(usage.cacheWriteTokens, usage.cacheWrite1hTokens ?? 0);
  const writes5m = usage.cacheWriteTokens - writes1h;
  const input = (usage.inputTokens * inRate) / 1e6;
  const output = (usage.outputTokens * outRate) / 1e6;
  const cacheRead = (usage.cacheReadTokens * readRate) / 1e6;
  const cacheWrite = (writes5m * inRate * m5 + writes1h * inRate * m1h) / 1e6;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite, priced: true };
}

/** USD cost of one call's usage at list price. Unknown models cost 0. */
/** Whether a request for this model may carry an `effort` level (models not in the table: yes). */
export function acceptsEffort(modelId: string): boolean {
  return getPricing(modelId)?.effort !== false;
}

export function costOf(modelId: string, usage: Usage, opts: CostOptions = {}): number {
  return costBreakdown(modelId, usage, opts).total;
}

/** Format USD with adaptive precision ($0.0012, $1.23). */
export function formatUsd(n: number): string {
  if (n === 0) return "$0";
  if (Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  if (Math.abs(n) < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}
