import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ValidationError, errorMessage } from "../core/errors.js";

/**
 * Budget policies (LiteLLM-style): hard USD / token caps per run, per trace
 * (a root run and all its sub-agents), per agent and globally, the last two
 * optionally per UTC calendar day or month. Stored in `.forge/budgets.json`.
 */

export const BUDGET_SCOPES = ["run", "trace", "agent", "global"] as const;
export type BudgetLimitScope = (typeof BUDGET_SCOPES)[number];

export const BUDGET_WINDOWS = ["all", "day", "month"] as const;
/** Calendar window (UTC) for agent/global limits; "all" never resets. */
export type BudgetWindow = (typeof BUDGET_WINDOWS)[number];

export const DEFAULT_WARN_AT = 0.8;

export interface BudgetLimit {
  /** Stable name shown in status rows; defaults to `<scope>#<index>`. */
  id?: string;
  scope: BudgetLimitScope;
  /** Scope "agent" only: the agent this limit applies to; omit = every agent separately. */
  agent?: string;
  maxUsd?: number;
  maxTokens?: number;
  /** Agent/global limits only (default "all"); run and trace limits ignore it. */
  window?: BudgetWindow;
  /** Fraction of a limit at which `budget.warn` is emitted (default 0.8). */
  warnAt?: number;
}

export interface BudgetPolicy {
  limits: BudgetLimit[];
}

const LIMIT_FIELDS = ["id", "scope", "agent", "maxUsd", "maxTokens", "window", "warnAt"] as const;

/**
 * Validate untrusted policy data (e.g. parsed JSON) and return a normalized
 * copy. Unknown fields are rejected rather than ignored: a typo such as
 * `maxUSD` would otherwise silently disable a spending cap.
 */
export function validateBudgetPolicy(value: unknown): BudgetPolicy {
  if (!isRecord(value)) throw invalid("policy", `must be an object like {"limits": [...]} (got ${show(value)})`);
  for (const key of Object.keys(value)) {
    if (key !== "limits") throw invalid(key, "is not a known field (allowed: limits)");
  }
  if (!Array.isArray(value.limits)) throw invalid("limits", `must be an array (got ${show(value.limits)})`);
  const ids = new Set<string>();
  return { limits: value.limits.map((raw: unknown, i) => validateLimit(raw, `limits[${i}]`, ids)) };
}

function validateLimit(raw: unknown, path: string, ids: Set<string>): BudgetLimit {
  if (!isRecord(raw)) throw invalid(path, `must be an object (got ${show(raw)})`);
  for (const key of Object.keys(raw)) {
    if (!(LIMIT_FIELDS as readonly string[]).includes(key)) {
      throw invalid(`${path}.${key}`, `is not a known field (allowed: ${LIMIT_FIELDS.join(", ")})`);
    }
  }
  const { id, scope, agent, maxUsd, maxTokens, window, warnAt } = raw;
  if (!isOneOf(scope, BUDGET_SCOPES)) {
    throw invalid(`${path}.scope`, `must be one of ${BUDGET_SCOPES.join(", ")} (got ${show(scope)})`);
  }
  const limit: BudgetLimit = { scope };
  if (id !== undefined) {
    if (typeof id !== "string" || id.trim() === "") throw invalid(`${path}.id`, `must be a non-empty string (got ${show(id)})`);
    if (ids.has(id)) throw invalid(`${path}.id`, `${show(id)} is already used by another limit`);
    ids.add(id);
  }
  if (agent !== undefined) {
    if (scope !== "agent") throw invalid(`${path}.agent`, `is only valid with scope "agent" (scope is "${scope}")`);
    if (typeof agent !== "string" || agent === "") throw invalid(`${path}.agent`, `must be a non-empty string (got ${show(agent)})`);
    limit.agent = agent;
  }
  if (maxUsd !== undefined) {
    if (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || maxUsd <= 0) {
      throw invalid(`${path}.maxUsd`, `must be a positive number (got ${show(maxUsd)})`);
    }
    limit.maxUsd = maxUsd;
  }
  if (maxTokens !== undefined) {
    if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      throw invalid(`${path}.maxTokens`, `must be a positive integer (got ${show(maxTokens)})`);
    }
    limit.maxTokens = maxTokens;
  }
  if (limit.maxUsd === undefined && limit.maxTokens === undefined) throw invalid(path, "needs maxUsd and/or maxTokens");
  if (window !== undefined) {
    if (!isOneOf(window, BUDGET_WINDOWS)) {
      throw invalid(`${path}.window`, `must be one of ${BUDGET_WINDOWS.join(", ")} (got ${show(window)})`);
    }
    limit.window = window;
  }
  if (warnAt !== undefined) {
    if (typeof warnAt !== "number" || !(warnAt > 0 && warnAt <= 1)) {
      throw invalid(`${path}.warnAt`, `must be a fraction in (0, 1] (got ${show(warnAt)})`);
    }
    limit.warnAt = warnAt;
  }
  return typeof id === "string" ? { id, ...limit } : limit;
}

/** Load `.forge/budgets.json`. A missing (or blank) file means no limits. */
export async function loadBudgetPolicy(file: string): Promise<BudgetPolicy> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { limits: [] };
    throw err;
  }
  if (text.trim() === "") return { limits: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ValidationError(`${file}: invalid JSON (${errorMessage(err)})`);
  }
  try {
    return validateBudgetPolicy(parsed);
  } catch (err) {
    if (err instanceof ValidationError) throw new ValidationError(`${file}: ${err.message}`);
    throw err;
  }
}

/** Validate, then write pretty JSON atomically (temp file + rename), creating parent dirs. */
export async function saveBudgetPolicy(file: string, policy: BudgetPolicy): Promise<void> {
  const valid = validateBudgetPolicy(policy);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(valid, null, 2) + "\n", "utf8");
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function invalid(path: string, problem: string): ValidationError {
  return new ValidationError(`invalid budget policy: ${path} ${problem}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === "string" && (options as readonly string[]).includes(value);
}

function show(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  if (typeof value === "object") return "an object";
  return String(value);
}
