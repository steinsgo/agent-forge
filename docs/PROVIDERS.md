# Model providers

forge runs the agent loop itself — tools, skills, memory, delegation, MCP,
context policy, budgets, traces, evals — and asks a *provider* for one model
reply at a time. Pick one per command with `--provider`, or per agent with its
`model:` id. Without `--provider`, the `FORGE_PROVIDER` environment variable sets
the default (e.g. `export FORGE_PROVIDER=claude-code`); it is read from your
environment only, never from the repository.

| Provider | Select with | Credentials | Notes |
|----------|-------------|-------------|-------|
| Anthropic API (default) | `--provider anthropic`, or nothing when a key is set | `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | prompt caching, server-side context editing (`--context server`), refusal fallback, exact `count_tokens` |
| OpenAI-compatible API | `--provider openai`, or `model: openai:<model>` | `FORGE_OPENAI_API_KEY` / `OPENAI_API_KEY`, `FORGE_OPENAI_BASE_URL` / `OPENAI_BASE_URL` | OpenAI, Ollama, vLLM, LM Studio, llama.cpp server, OpenRouter, Together, Groq … (this page) |
| Vendor agent CLIs | `--provider claude-code\|codex\|gemini`, or `model: codex[:model]` … | the CLI's own login | the CLI runs a whole agent per call — see [BACKENDS.md](BACKENDS.md) |
| Offline | `--provider echo`, `ScriptedProvider` in code | none | replies with the task / a script; tests, demos, benchmarks. Usage and cost are simulated at list prices and marked `simulated` (not spent) |

## OpenAI-compatible APIs

Any server that implements the Chat Completions API
(`POST <base>/chat/completions`). forge sends the conversation, the agent's
tools as functions, and runs the tool calls that come back through its own
tool path (approvals, hooks, traces), exactly as it does for Claude.

```bash
# OpenAI
export OPENAI_API_KEY=sk-...
forge run "Summarize README.md" --provider openai --model gpt-5.4-mini

# Ollama (or any local server): no key needed, point the base URL at it
export FORGE_OPENAI_BASE_URL=http://localhost:11434/v1
forge run "Summarize README.md" --provider openai --model qwen3:8b

# OpenRouter
export FORGE_OPENAI_BASE_URL=https://openrouter.ai/api/v1 FORGE_OPENAI_API_KEY=sk-or-...
forge chat --provider openai --model meta-llama/llama-3.3-70b-instruct
```

- **Configuration.** `FORGE_OPENAI_BASE_URL` and `FORGE_OPENAI_API_KEY` win
  over the standard `OPENAI_BASE_URL` / `OPENAI_API_KEY`. Prefer the `FORGE_`
  names for anything but OpenAI itself: the Codex CLI reads the standard
  names too, so `OPENAI_BASE_URL=http://localhost:11434/v1` would also send
  your `codex` agents to Ollama.

- **Model.** `--model`, else `FORGE_OPENAI_MODEL`, else `gpt-5.4-mini`.
- **Mixing vendors.** With any default provider, an agent definition with
  `model: openai:<model>` (e.g. `openai:gpt-5.4`, `openai:llama3.3:70b`) is
  sent to the OpenAI-compatible API, prefix stripped; the rest of the team
  stays on Claude. In evals: `forge eval run s --model claude-haiku-5-5,openai:gpt-5.4-mini`.
- **Streaming.** `forge run` / `forge chat` stream text (`stream: true`, with
  `stream_options.include_usage`); tool calls split across chunks are
  reassembled.
- **Usage and cost.** `prompt_tokens` (minus `cached_tokens`, which count as
  cache reads), `completion_tokens`. Costs use forge's price table
  (`forge models`), matched on the model id the server reports — OpenAI models
  are priced, local models cost $0 (token budgets still apply). When a server
  reports no usage, tokens are estimated like the offline provider does.
- **Output limit.** `max_completion_tokens` for OpenAI's own hosts
  (api.openai.com, regional hosts such as eu.api.openai.com, Azure OpenAI
  `*.openai.azure.com`), `max_tokens` elsewhere; `FORGE_OPENAI_MAX_TOKENS_PARAM`
  picks one explicitly (e.g. for a gateway in front of OpenAI). Agents ask for
  up to 16,000 output tokens by default; servers that reject a request whose
  prompt plus output limit exceeds the context (vLLM) need a cap:
  `FORGE_OPENAI_MAX_OUTPUT_TOKENS=2048`, or `maxTokens:` in the agent definition.
- **Retries.** 408, 409, 429 and 5xx (except 501/505) and connection
  failures are retried twice with backoff (honouring `Retry-After`, at most
  20 s; an abort stops the wait); other errors fail with the server's message.
  Requests time out after 10 minutes, also while the body is still arriving.
- **Effort.** An agent's `effort` is sent as `reasoning_effort` only to
  OpenAI's own hosts and only for reasoning models (GPT-5 family, o-series —
  not chat-tuned ones like `gpt-5-chat-latest` or `gpt-4.1`), `xhigh`/`max` →
  `high`; other servers may reject unknown fields, so they get none. The trace
  says which: each response's `effortSent` is the value sent (`high` for a `max`
  request) or `null`, and the dashboard shows `effort max → sent as high`.
- **Strict streams.** A stream that stops without a finish reason or
  `[DONE]` is an error, not a short answer; error events (OpenAI's, or
  llama.cpp's `error:` lines) fail the call with their message; events split
  over several `data:` lines are joined; a server that answers a streaming
  request with one JSON body is read as such. A reply cut off by the output
  limit (`finish_reason: length`) is `max_tokens` even when it carries tool
  calls, so the runtime does not run half-written ones.
- **Safety.** The base URL and key come from the environment (or
  `ForgeOptions.openai` in code), never from repository files; the key is only
  sent as the `Authorization` header, a key with spaces or line breaks in it is
  refused up front, and error messages have the key replaced by `[redacted]`
  (some servers echo it back). A base URL with credentials in it is refused.
- **Not supported here.** Prompt-cache breakpoints (OpenAI caches
  automatically), thinking blocks (dropped from the history sent), the
  `server` context preset, exact token counting (estimates are used).
- `forge doctor` applies the same checks to the base URL and key and shows
  whether a key is set (it does not contact the server).

## Prices for other models

forge prices every call from its own table (`forge models`): Anthropic, OpenAI
and Google list prices. A model it does not know — an OpenRouter or Azure
deployment, a self-hosted or fine-tuned model — is recorded as $0 with a
one-time warning, and USD budgets cannot limit it. Give it a price in
`.forge/pricing.json` (USD per million tokens; commit it with the workspace):

```json
{
  "models": [
    { "id": "meta-llama/llama-3.3-70b-instruct", "inputPerMTok": 0.12, "outputPerMTok": 0.3 },
    { "id": "my-azure-gpt", "inputPerMTok": 2, "outputPerMTok": 8, "cacheReadPerMTok": 0.5 },
    { "id": "qwen3:8b", "label": "Qwen3 8B (local)", "inputPerMTok": 0, "outputPerMTok": 0 }
  ]
}
```

- `cacheReadPerMTok` and `cacheWritePerMTok` default to the input price;
  `cacheWrite1hPerMTok` defaults to `cacheWritePerMTok`. Optional: `label`,
  `contextWindow`, `maxOutputTokens` (whole numbers; 0 = unknown). Unknown
  fields and bad prices are errors and skip the entry (a typo must not silently
  price a model at $0); a bad optional field is reported and ignored, the price
  still applies.
- Ids match like built-in ones, including dated or versioned variants
  (`my-model-20260101`, `…@2026-11`); an `openai:` prefix is dropped (the id is
  priced as `qwen3:8b`, however it is asked for). An entry with a built-in id
  replaces that model's prices (e.g. a negotiated rate) but not what it is:
  effort support, context window, output limit and label stay; cache rates you
  leave out keep the model's own discount and premiums, scaled like the input
  rate (Claude Opus 5.5 at $3.60 input reads cache at $0.18); and a
  long-context tier keeps its threshold with its rates scaled like the base
  rates (gpt-5.4 at $2/$12 instead of $2.50/$15 costs $4/$18 above 272k tokens).
- A call is priced by the id you asked for when this file prices it (an Azure
  deployment name, although the server reports the underlying model), else by
  the model the server reports, else — only when the server reports no other
  model — by the id you asked for (`openai:` prefix removed). A local server
  that ignores `model` and answers as `llama-…` is unpriced, not billed as the
  `gpt-…` you asked for.
- A price of 0 marks a model as free on purpose (a local model) and silences
  the warning.
- A model with no price at all is not free: its calls are flagged as unpriced,
  and the runtime warns once per model, whatever the provider (Anthropic API,
  OpenAI-compatible, a CLI that reports no cost). `forge run`, `chat`,
  `workflow` and `eval` print the warning and the file's errors; in evals a `maxCostUsd` check on such a case fails ("cost unknown"),
  a cost gate fails, and the run's cost is marked incomplete (also on the
  dashboard) — a $0 → $0 comparison would vouch for nothing. The ledger marks
  such calls too: `forge ledger` ends with `costs incomplete: N call(s) had no
  price …` and the dashboard's first page lists the models.
- Loaded when a workspace opens (`forge run`, `chat`, `workflow`, `eval`,
  `dashboard --allow-runs`) and applied until it closes — another workspace
  opened later in the same process (a library user, the dashboard's eval
  jobs) brings its own prices, not these; a running dashboard picks up edits
  for new eval jobs, its own agent runs after a restart. Shown by `forge models`
  (vendor `custom`); `forge doctor` reports errors in the file. Costs already in
  the ledger are not recomputed. In code: `registerPricing({ … })` (for the
  whole process) or `setWorkspacePricing([…])` / `clearWorkspacePricing(token)`.

In code:

```ts
const forge = await Forge.open({ provider: "openai", openai: { baseUrl: "http://localhost:11434/v1" }, defaultModel: "qwen3:8b" });
// or a provider directly:
new OpenAICompatibleProvider({ baseUrl, apiKey, maxTokensParam: "max_tokens", headers: { "HTTP-Referer": "…" } });
```

**Verification status.** Covered by offline tests against a local stand-in
server (request mapping, tool loop, streaming with split tool calls, cached
tokens, retries, errors, timeouts, the CLI flags and `forge doctor`), and by an
independent review whose 11 findings were fixed with regression tests. Not yet
run against a real OpenAI, Ollama or vLLM server: the build environment has
no OpenAI key and could not install a local model server. Real servers differ
in small ways (tool-call ids, streaming chunk shapes, usage reporting);
please report what you find.
