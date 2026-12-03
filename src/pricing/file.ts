import { readFile } from "node:fs/promises";
import { errorMessage } from "../core/errors.js";
import type { ModelPricing } from "./models.js";

/**
 * Prices for models forge's table does not know — OpenRouter or Azure
 * deployments, self-hosted models, fine-tunes — from `.forge/pricing.json`:
 *
 * {
 *   "models": [
 *     { "id": "meta-llama/llama-3.3-70b-instruct", "inputPerMTok": 0.12, "outputPerMTok": 0.3 },
 *     { "id": "qwen3:8b", "label": "Qwen3 8B (local)", "inputPerMTok": 0, "outputPerMTok": 0 }
 *   ]
 * }
 *
 * USD per million tokens. `cacheReadPerMTok` and `cacheWritePerMTok` default
 * to the input price (no cache discount or premium); `cacheWrite1hPerMTok`
 * defaults to `cacheWritePerMTok`. An entry with the id of a built-in model
 * replaces its price. Variants match as for built-ins (`my-model-20260101`).
 */
export interface PricingFileResult {
  models: ModelPricing[];
  errors: string[];
}

const PRICE_KEYS = ["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok", "cacheWrite1hPerMTok"] as const;
const KNOWN = new Set<string>(["id", "label", "contextWindow", "maxOutputTokens", ...PRICE_KEYS]);
const MAX_PRICE = 10_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function parsePricingText(text: string, file = "pricing.json"): PricingFileResult {
  const out: PricingFileResult = { models: [], errors: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    out.errors.push(`${file}: invalid JSON: ${errorMessage(err)}`);
    return out;
  }
  if (!isObj(raw) || !Array.isArray(raw["models"])) {
    out.errors.push(`${file}: expected { "models": [ … ] }`);
    return out;
  }
  const seen = new Set<string>();
  raw["models"].forEach((m: unknown, i: number) => {
    const at = `${file}: models[${i}]`;
    if (!isObj(m)) return void out.errors.push(`${at} must be an object`);
    const rawId = m["id"];
    if (typeof rawId !== "string" || !/^\S{1,200}$/.test(rawId)) return void out.errors.push(`${at}.id must be a model id (no spaces, at most 200 characters)`);
    // `openai:qwen3:8b` is how the model is asked for; it is priced (and listed) without the routing prefix.
    const id = rawId.replace(/^openai:/, "");
    if (!id) return void out.errors.push(`${at}.id must be a model id (no spaces, at most 200 characters)`);
    if (seen.has(id)) return void out.errors.push(`${at}: "${id}" is listed twice`);
    const unknown = Object.keys(m).filter((k) => !KNOWN.has(k));
    if (unknown.length) return void out.errors.push(`${at} (${id}): unknown field(s) ${unknown.join(", ")}`);
    const price = (k: (typeof PRICE_KEYS)[number]): number | undefined | null => {
      const v = m[k];
      if (v === undefined) return undefined;
      return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PRICE ? v : null;
    };
    const values = Object.fromEntries(PRICE_KEYS.map((k) => [k, price(k)])) as Record<(typeof PRICE_KEYS)[number], number | undefined | null>;
    const bad = PRICE_KEYS.filter((k) => values[k] === null);
    if (bad.length) return void out.errors.push(`${at} (${id}): ${bad.join(", ")} must be a number from 0 to ${MAX_PRICE} (USD per million tokens)`);
    const input = values.inputPerMTok;
    const output = values.outputPerMTok;
    if (input === undefined || output === undefined || input === null || output === null) return void out.errors.push(`${at} (${id}): inputPerMTok and outputPerMTok are required`);
    // Optional fields: a bad value is reported and ignored; it never costs the model its price.
    const int = (k: string): number | undefined => {
      const v = m[k];
      if (v === undefined || v === 0) return undefined; // 0 = unknown, as in forge's own table
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
      out.errors.push(`${at} (${id}): ${k} ignored: it must be a whole number of tokens`);
      return undefined;
    };
    const rawLabel = m["label"];
    if (rawLabel !== undefined && typeof rawLabel !== "string") out.errors.push(`${at} (${id}): label ignored: it must be a string`);
    const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim().slice(0, 200) : undefined;
    const write5m = values.cacheWritePerMTok ?? input;
    const defaulted = [
      ...(values.cacheReadPerMTok === undefined ? (["cacheReadPerMTok"] as const) : []),
      ...(values.cacheWritePerMTok === undefined ? (["cacheWrite5mPerMTok"] as const) : []),
      ...(values.cacheWrite1hPerMTok === undefined && values.cacheWritePerMTok === undefined ? (["cacheWrite1hPerMTok"] as const) : []),
    ];
    seen.add(id);
    out.models.push({
      id,
      label: label ?? id,
      inputPerMTok: input,
      outputPerMTok: output,
      cacheReadPerMTok: values.cacheReadPerMTok ?? input,
      cacheWrite5mPerMTok: write5m,
      cacheWrite1hPerMTok: values.cacheWrite1hPerMTok ?? write5m,
      contextWindow: int("contextWindow") ?? 0,
      maxOutputTokens: int("maxOutputTokens") ?? 0,
      custom: true,
      ...(defaulted.length ? { defaulted } : {}),
    });
  });
  return out;
}

/** Read `.forge/pricing.json`; a missing file is no models and no errors. */
export async function loadPricingFile(file: string): Promise<PricingFileResult> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { models: [], errors: [] };
    return { models: [], errors: [`${file}: ${errorMessage(err)}`] };
  }
  return parsePricingText(text, file);
}
