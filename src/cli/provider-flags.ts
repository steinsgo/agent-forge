import { ACCESS_MODES, BACKEND_IDS, isAccessMode, isBackendId, type AccessMode, type BackendId } from "../backends/index.js";
import { ValidationError } from "../core/errors.js";

export type ProviderChoice = "anthropic" | "echo" | "openai" | BackendId;

const PROVIDERS: readonly string[] = ["anthropic", "openai", "echo", ...BACKEND_IDS];

/** For usage lines. */
export const PROVIDER_USAGE = `--provider ${PROVIDERS.join("|")}`;
export const ACCESS_USAGE = `--access ${ACCESS_MODES.join("|")}`;

export const PROVIDER_HELP =
  "--provider openai uses an OpenAI-compatible API (FORGE_OPENAI_API_KEY or OPENAI_API_KEY; FORGE_OPENAI_BASE_URL for Ollama, vLLM, LM Studio, OpenRouter …; models: --model, or openai:<model> in agent definitions).\n" +
  "Without --provider, the FORGE_PROVIDER environment variable picks the default (e.g. export FORGE_PROVIDER=claude-code).\n" +
  "--provider claude-code, codex or gemini runs agents through that vendor's CLI with its own login (no API key needed); " +
  "an agent whose model is claude-code[:model], codex[:model] or gemini[:model] is routed to that CLI whatever the default provider.\n" +
  "--access is the most a vendor CLI agent may do: read-only (default), workspace-write, or full (no sandbox and no approval prompts — only in a throwaway environment).";

/** Shared option declarations for commands that start runs. */
export const providerOptions = { provider: { type: "string" }, access: { type: "string" } } as const;

/**
 * Validate --provider and --access. Without --provider, the FORGE_PROVIDER
 * environment variable sets the default (e.g. claude-code for people who use
 * their Claude Code login): the user's environment, never repository content.
 */
export function parseProviderFlags(values: Record<string, unknown>, env: NodeJS.ProcessEnv = {}): { provider?: ProviderChoice; cliAccess?: AccessMode } {
  const out: { provider?: ProviderChoice; cliAccess?: AccessMode } = {};
  const fromEnv = values["provider"] === undefined ? env["FORGE_PROVIDER"]?.trim() || undefined : undefined;
  const provider = fromEnv ?? values["provider"];
  if (provider !== undefined) {
    if (provider !== "anthropic" && provider !== "echo" && provider !== "openai" && !isBackendId(provider)) {
      throw new ValidationError(`${fromEnv !== undefined ? "FORGE_PROVIDER" : "--provider"} must be one of ${PROVIDERS.join(", ")}`);
    }
    out.provider = provider;
  }
  const access = values["access"];
  if (access !== undefined) {
    if (!isAccessMode(access)) throw new ValidationError(`--access must be one of ${ACCESS_MODES.join(", ")}`);
    out.cliAccess = access;
  }
  return out;
}
