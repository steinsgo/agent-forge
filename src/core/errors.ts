import type { Usage } from "./types.js";

/** Base class for all agent-forge errors. `code` is stable and machine-readable. */
export class ForgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ForgeError";
    this.code = code;
  }
}

/** What a failed model call had already consumed, as reported by the backend. */
export interface ModelSpend {
  /** Model id to bill (e.g. `claude-code:claude-haiku-5-5`). */
  model: string;
  usage: Usage;
  /** Cost reported by the backend; when absent it is priced from `usage`. */
  costUsd?: number;
  latencyMs?: number;
}

/**
 * A model call that failed after spending tokens (e.g. a CLI agent that hit its
 * turn limit or timed out). The runtime records the spend — ledger, budgets,
 * run totals — before failing the run, so failures are not free in the books.
 */
export class ModelCallError extends ForgeError {
  readonly spent: ModelSpend;
  constructor(code: string, message: string, spent: ModelSpend, options?: { cause?: unknown }) {
    super(code, message, options);
    this.name = "ModelCallError";
    this.spent = spent;
  }
}

/** Thrown when a hard budget limit is reached; the runner stops the run. */
export class BudgetExceededError extends ForgeError {
  readonly scope: string;
  readonly limit: number;
  readonly actual: number;
  constructor(scope: string, limit: number, actual: number, unit: string) {
    super(
      "budget_exceeded",
      `Budget exceeded for ${scope}: ${actual.toFixed(unit === "usd" ? 4 : 0)} ${unit} > limit ${limit} ${unit}`,
    );
    this.name = "BudgetExceededError";
    this.scope = scope;
    this.limit = limit;
    this.actual = actual;
  }
}

export class ValidationError extends ForgeError {
  constructor(message: string) {
    super("validation", message);
    this.name = "ValidationError";
  }
}

export class NotFoundError extends ForgeError {
  constructor(what: string) {
    super("not_found", `${what} not found`);
    this.name = "NotFoundError";
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
