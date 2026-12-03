import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Forge } from "../forge.js";
import { main } from "../cli/main.js";
import { ForgeError, ValidationError } from "../core/errors.js";
import type { ModelRequest } from "../core/types.js";
import { OpenAICompatibleProvider, openAIOptionsFromEnv, stripOpenAIPrefix, toChatMessages } from "./openai-compatible.js";

type Json = Record<string, unknown>;
interface Seen {
  headers: IncomingMessage["headers"];
  body: Json;
}

/** A local stand-in for a Chat Completions server: replies are scripted per request. */
async function fakeServer(reply: (body: Json, n: number, res: ServerResponse) => void): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString("utf8")));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Json;
      seen.push({ headers: req.headers, body });
      reply(body, seen.length, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}/v1`, seen, server };
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
const completion = (message: Json, finish: string, usage?: Json, model = "gpt-5.4-mini-2026-03-17") => ({ id: "chatcmpl-1", object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], ...(usage ? { usage } : {}) });

let dir: string;
let servers: Server[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-openai-"));
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
  await rm(dir, { recursive: true, force: true });
});

const req = (o: Partial<ModelRequest> = {}): ModelRequest => ({ model: "openai:gpt-5.4-mini", system: [{ text: "You help." }], messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], maxTokens: 1000, ...o });

describe("Chat Completions mapping", () => {
  it("maps a forge conversation: tool results follow the tool calls, thinking is dropped", () => {
    const msgs = toChatMessages({
      system: [{ text: "Base." }, { text: "Skills index." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "s" }, { type: "text", text: "Reading." }, { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } }, { type: "tool_use", id: "call_2", name: "list_files", input: {} }] },
        { role: "user", content: [{ type: "tool_result", toolUseId: "call_1", content: "alpha" }, { type: "tool_result", toolUseId: "call_2", content: "no such dir", isError: true }, { type: "text", text: "Also check b." }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "only thinking" }] },
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
      ],
    });
    expect(msgs).toEqual([
      { role: "system", content: "Base.\n\nSkills index." },
      { role: "user", content: "Read a.txt" },
      { role: "assistant", content: "Reading.", tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }, { id: "call_2", type: "function", function: { name: "list_files", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "alpha" },
      { role: "tool", tool_call_id: "call_2", content: "Error: no such dir" },
      { role: "user", content: "Also check b." },
      { role: "assistant", content: "Done." },
    ]);
  });

  it("builds the request for OpenAI and for other servers", () => {
    const openai = new OpenAICompatibleProvider({ apiKey: "k" });
    const tools = [{ name: "read_file", description: "Read", inputSchema: { type: "object" as const, properties: { path: { type: "string" } } } }];
    const body = openai.requestBody(req({ tools, effort: "xhigh", stopSequences: ["a", "b", "c", "d", "e"] }), true);
    expect(body).toMatchObject({ model: "gpt-5.4-mini", max_completion_tokens: 1000, reasoning_effort: "high", stop: ["a", "b", "c", "d"], stream: true, stream_options: { include_usage: true } });
    expect(body["tools"]).toEqual([{ type: "function", function: { name: "read_file", description: "Read", parameters: tools[0]?.inputSchema } }]);
    const local = new OpenAICompatibleProvider({ baseUrl: "http://localhost:11434/v1/" });
    const lb = local.requestBody(req({ model: "llama3.3", effort: "low" }), false);
    expect(lb).toMatchObject({ model: "llama3.3", max_tokens: 1000 });
    expect(lb).not.toHaveProperty("reasoning_effort");
    expect(lb).not.toHaveProperty("stream");
    expect(local.baseUrl).toBe("http://localhost:11434/v1");
    expect(stripOpenAIPrefix("openai:gpt-5.4")).toBe("gpt-5.4");
    expect(openAIOptionsFromEnv({ OPENAI_BASE_URL: " http://x/v1 ", OPENAI_API_KEY: "sk" })).toEqual({ baseUrl: "http://x/v1", apiKey: "sk" });
    expect(openAIOptionsFromEnv({})).toEqual({});
  });

  it("rejects unusable base URLs and a missing OpenAI key before any request", async () => {
    expect(() => new OpenAICompatibleProvider({ baseUrl: "ftp://x" })).toThrow(/must start with http:\/\/ or https:\/\//);
    expect(() => new OpenAICompatibleProvider({ baseUrl: "localhost:11434/v1" })).toThrow(/must start with http:\/\/ or https:\/\/ \(got localhost:\)/);
    expect(() => new OpenAICompatibleProvider({ baseUrl: "not a url" })).toThrow(/invalid OpenAI-compatible base URL/);
    expect(() => new OpenAICompatibleProvider({ baseUrl: "https://user:hunter2@example.com/v1" })).toThrow(/contains credentials/);
    expect(() => new OpenAICompatibleProvider({ baseUrl: "https://user:hunter2@example.com/v1" })).not.toThrow(/hunter2/);
    // A key with a line break inside would end up quoted in fetch's error (and so in traces).
    expect(() => new OpenAICompatibleProvider({ apiKey: "sk-abc\ndef" })).toThrow(/contains spaces or line breaks/);
    expect(() => new OpenAICompatibleProvider({ apiKey: "sk-abc\ndef" })).not.toThrow(/sk-abc/);
    let called = false;
    const p = new OpenAICompatibleProvider({ fetch: (async () => ((called = true), new Response("{}"))) as typeof fetch });
    await expect(p.complete(req())).rejects.toThrow(ValidationError);
    await expect(p.complete(req())).rejects.toThrow(/OPENAI_API_KEY is not set/);
    expect(called).toBe(false);
  });
});

describe("OpenAICompatibleProvider against a local server", () => {
  it("runs forge's tool loop: tool calls, tool results, usage with cached tokens, cost", async () => {
    await writeFile(join(dir, "notes.txt"), "The launch is on Friday.");
    const fake = await fakeServer((body, n, res) => {
      if (n === 1) return json(res, 200, completion({ content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":"notes.txt"}' } }] }, "tool_calls", { prompt_tokens: 1200, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1000 } }));
      const tool = (body["messages"] as Json[]).find((m) => m["role"] === "tool");
      return json(res, 200, completion({ content: `It says: ${String(tool?.["content"])}` }, "stop", { prompt_tokens: 1300, completion_tokens: 12 }));
    });
    servers.push(fake.server);
    const forge = await Forge.open({ root: dir, provider: "openai", openai: { baseUrl: fake.url, apiKey: "sk-test-123" }, userSkills: false, bundledSkills: false });
    const r = await forge.run({ name: "reader", instructions: "Read files.", tools: forge.builtinTools().has("read_file") ? [forge.builtinTools().get("read_file")!] : [] }, "What does notes.txt say?");
    await forge.close();
    expect(r.status).toBe("ok");
    expect(r.output).toMatch(/^It says: .*The launch is on Friday\./s);
    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[0]?.headers["authorization"]).toBe("Bearer sk-test-123");
    // Default model for --provider openai; unprefixed ids are sent as they are.
    expect(fake.seen[0]?.body["model"]).toBe("gpt-5.4-mini");
    expect(fake.seen[0]?.body["max_tokens"]).toBeGreaterThan(0);
    expect((fake.seen[0]?.body["tools"] as Json[]).map((t) => (t["function"] as Json)["name"])).toEqual(["read_file"]);
    const second = fake.seen[1]?.body["messages"] as Json[];
    expect(second.map((m) => m["role"])).toEqual(["system", "user", "assistant", "tool"]);
    expect(second[3]).toEqual({ role: "tool", tool_call_id: "call_a", content: expect.stringContaining("The launch is on Friday.") });
    // Cached prompt tokens are cache reads; the served model id prices the call.
    expect(r.usage).toEqual({ inputTokens: 200 + 1300, outputTokens: 42, cacheReadTokens: 1000, cacheWriteTokens: 0 });
    expect(r.costUsd).toBeGreaterThan(0);
    const ledger = (await readFile(join(dir, ".forge", "ledger.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { model: string });
    expect(ledger.map((e) => e.model)).toEqual(["gpt-5.4-mini-2026-03-17", "gpt-5.4-mini-2026-03-17"]);
  });

  it("streams text and assembles tool calls split across chunks", async () => {
    const chunks = (lines: unknown[]) => lines.map((l) => `data: ${typeof l === "string" ? l : JSON.stringify(l)}\n\n`).join("");
    const fake = await fakeServer((_body, n, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (n === 1) {
        res.end(
          chunks([
            { id: "c1", model: "local-model", choices: [{ index: 0, delta: { role: "assistant", content: "Let me " } }] },
            { choices: [{ index: 0, delta: { content: "look." } }] },
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_s", type: "function", function: { name: "list_", arguments: '{"pa' } }] } }] },
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "files", arguments: 'th":"."}' } }] } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
            { choices: [], usage: { prompt_tokens: 50, completion_tokens: 9 } },
            "[DONE]",
          ]),
        );
      } else {
        res.write(chunks([{ id: "c2", model: "local-model", choices: [{ index: 0, delta: { content: "Two " } }] }]));
        res.end(chunks([{ choices: [{ index: 0, delta: { content: "files." }, finish_reason: "stop" }] }, "[DONE]"]));
      }
    });
    servers.push(fake.server);
    const forge = await Forge.open({ root: dir, provider: "echo", openai: { baseUrl: fake.url }, userSkills: false, bundledSkills: false });
    const deltas: string[] = [];
    const tools = forge.builtinTools();
    const r = await forge.run({ name: "lister", instructions: "List.", model: "openai:local-model", tools: [tools.get("list_files")!] }, "How many files?", { onText: (d) => deltas.push(d) });
    await forge.close();
    expect(r.status).toBe("ok");
    expect(deltas).toEqual(["Let me ", "look.", "Two ", "files."]);
    expect(fake.seen[0]?.body).toMatchObject({ model: "local-model", stream: true, stream_options: { include_usage: true } });
    expect(fake.seen[0]?.headers["authorization"]).toBeUndefined();
    const call = r.messages.flatMap((m) => m.content).find((b) => b.type === "tool_use");
    expect(call).toEqual({ type: "tool_use", id: "call_s", name: "list_files", input: { path: "." } });
    // No usage in the second stream: estimated, never zero.
    expect(r.usage.inputTokens).toBeGreaterThan(50);
    expect(r.usage.outputTokens).toBeGreaterThan(9);
    // A local model has no list price.
    expect(r.costUsd).toBe(0);
  });

  it("retries rate limits and server errors, then reports API errors without the key", async () => {
    const fake = await fakeServer((body, n, res) => {
      if (n === 1) return json(res, 429, { error: { message: "slow down" } }, { "retry-after": "0" });
      if (n === 2) return json(res, 503, { error: "overloaded" }, { "retry-after": "0" });
      if (body["model"] === "bad") return json(res, 400, { error: { message: "The model `bad` does not exist", type: "invalid_request_error" } });
      if (body["model"] === "html") return res.writeHead(200, { "content-type": "text/html" }).end("<html>gateway</html>");
      return json(res, 200, completion({ content: "ok" }, "stop", { prompt_tokens: 5, completion_tokens: 1 }));
    });
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url, apiKey: "sk-secret-xyz" });
    const ok = await p.complete(req({ model: "m" }));
    expect(ok.content).toEqual([{ type: "text", text: "ok" }]);
    expect(fake.seen).toHaveLength(3);
    const err = await p.complete(req({ model: "bad" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForgeError);
    expect((err as Error).message).toBe("openai: HTTP 400: The model `bad` does not exist");
    expect((err as Error).message).not.toContain("sk-secret");
    await expect(p.complete(req({ model: "html" }))).rejects.toThrow(/response is not JSON: <html>gateway/);
    const fresh = await fakeServer((_b, _n, res) => json(res, 500, { error: { message: "boom" } }));
    servers.push(fresh.server);
    await expect(new OpenAICompatibleProvider({ baseUrl: fresh.url, maxRetries: 0 }).complete(req())).rejects.toThrow("openai: HTTP 500: boom");
    expect(fresh.seen).toHaveLength(1);
  });

  it("maps finish reasons and keeps unparseable tool arguments for the tool to reject", async () => {
    const fake = await fakeServer((body, _n, res) => {
      const m = body["model"];
      if (m === "len") return json(res, 200, completion({ content: "cut" }, "length"));
      if (m === "filter") return json(res, 200, completion({ content: "" }, "content_filter"));
      return json(res, 200, completion({ content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read_file", arguments: "{path: oops" } }] }, "tool_calls"));
    });
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url });
    expect((await p.complete(req({ model: "len" }))).stopReason).toBe("max_tokens");
    expect((await p.complete(req({ model: "filter" }))).stopReason).toBe("refusal");
    const bad = await p.complete(req({ model: "args" }));
    expect(bad.stopReason).toBe("tool_use");
    expect(bad.content).toEqual([{ type: "tool_use", id: "c", name: "read_file", input: { _invalidArguments: "{path: oops" } }]);
  });

  it("gives up after the timeout and stops when the run is aborted", async () => {
    const fake = await fakeServer(() => undefined); // never answers
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url, timeoutMs: 150, maxRetries: 0 });
    await expect(p.complete(req())).rejects.toThrow(/request to .* failed: timed out/);
    const ctrl = new AbortController();
    const slow = new OpenAICompatibleProvider({ baseUrl: fake.url, maxRetries: 3 });
    setTimeout(() => ctrl.abort(new Error("stop")), 50);
    await expect(slow.complete(req({ signal: ctrl.signal }))).rejects.toThrow();
    expect(fake.seen.length).toBeLessThanOrEqual(2);
  });

  it("forge run --provider openai reads OPENAI_BASE_URL / OPENAI_API_KEY / FORGE_OPENAI_MODEL", async () => {
    const fake = await fakeServer((_b, _n, res) => json(res, 200, completion({ content: "Hello from the local model." }, "stop", { prompt_tokens: 20, completion_tokens: 6 }, "qwen3:8b")));
    servers.push(fake.server);
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), cwd: dir, env: { OPENAI_BASE_URL: fake.url, OPENAI_API_KEY: "ollama", FORGE_OPENAI_MODEL: "qwen3:8b" }, color: false };
    expect(await main(["run", "--provider", "openai", "--json", "say hello"], io)).toBe(0);
    const r = JSON.parse(out.join("\n")) as { status: string; output: string; model?: string };
    expect(r).toMatchObject({ status: "ok", output: "Hello from the local model." });
    // stdout stays JSON; the unpriced-model warning goes to stderr, also with --json.
    expect(err.join("\n")).toContain('warning: openai: "qwen3:8b" has no price');
    expect(fake.seen[0]?.body["model"]).toBe("qwen3:8b");
    expect(fake.seen[0]?.headers["authorization"]).toBe("Bearer ollama");
    const bad: string[] = [];
    expect(await main(["run", "--provider", "openia", "x"], { ...io, err: (s: string) => bad.push(s) })).toBe(1);
    expect(bad.join("\n")).toContain("--provider must be one of anthropic, openai, echo, claude-code, codex, gemini");
  });

  it("forge doctor reports the OpenAI-compatible setup only when it is configured or used", async () => {
    const doctor = async (env: Record<string, string>) => {
      const out: string[] = [];
      await main(["doctor", "--json", "--root", dir], { out: (s: string) => out.push(s), err: () => {}, cwd: dir, env, color: false });
      return (JSON.parse(out.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "openai");
    };
    expect(await doctor({})).toBeUndefined();
    expect(await doctor({ OPENAI_BASE_URL: "http://localhost:11434/v1" })).toEqual({ name: "openai", status: "ok", detail: "http://localhost:11434/v1 (no key; not contacted)" });
    await main(["init", "--root", dir], { out: () => {}, err: () => {}, cwd: dir, env: {}, color: false });
    await writeFile(join(dir, ".forge", "agents", "local.md"), "---\nname: local\nmodel: openai:gpt-5.4-mini\n---\nYou help.\n");
    expect(await doctor({})).toMatchObject({ status: "fail", detail: expect.stringContaining("set OPENAI_API_KEY, or FORGE_OPENAI_BASE_URL for a local server; not contacted); used by local") });
    // What a run would refuse, doctor does not call ok — and never prints credentials.
    expect(await doctor({ OPENAI_BASE_URL: "localhost:11434/v1" })).toMatchObject({ status: "fail", detail: expect.stringContaining("must start with http") });
    expect(await doctor({ OPENAI_BASE_URL: "ftp://example.com/v1" })).toMatchObject({ status: "fail" });
    const creds = await doctor({ OPENAI_BASE_URL: "https://alice:hunter2@example.com/v1" });
    expect(creds).toMatchObject({ status: "fail" });
    expect(JSON.stringify(creds)).not.toContain("hunter2");
    expect(await doctor({ OPENAI_API_KEY: "sk-x" })).toMatchObject({ status: "ok", detail: "https://api.openai.com/v1 (key set; not contacted); used by local" });
  });
});

describe("OpenAICompatibleProvider edge cases (review)", () => {
  const sse = (lines: string[]) => lines.join("\n") + "\n";
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n`;

  it("keeps the key out of errors, says why a connection failed, and does not retry local errors", async () => {
    const fake = await fakeServer((_b, _n, res) => json(res, 401, { error: { message: "Invalid API key: sk-live-abcdef123456" } }));
    servers.push(fake.server);
    const err = (await new OpenAICompatibleProvider({ baseUrl: fake.url, apiKey: "sk-live-abcdef123456" }).complete(req()).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe("openai: HTTP 401: Invalid API key: [redacted]");
    // A port nothing listens on any more.
    const gone = await fakeServer(() => undefined);
    const port = new URL(gone.url).port;
    await new Promise((r) => gone.server.close(r));
    const refused = (await new OpenAICompatibleProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, maxRetries: 0 }).complete(req()).catch((e: unknown) => e)) as Error;
    expect(refused.message).toBe(`openai: request to http://127.0.0.1:${port}/v1 failed: fetch failed (ECONNREFUSED)`);
    let calls = 0;
    const local = new OpenAICompatibleProvider({
      baseUrl: "http://127.0.0.1:9/v1",
      maxRetries: 3,
      fetch: (async () => {
        calls++;
        throw new TypeError("Headers.append: invalid header value");
      }) as typeof fetch,
    });
    await expect(local.complete(req())).rejects.toThrow(/invalid header value/);
    expect(calls).toBe(1);
  });

  it("reads streams strictly: JSON answers, error events, multi-line events, cut-off streams", async () => {
    const fake = await fakeServer((body, _n, res) => {
      const m = body["model"];
      if (m === "json") return json(res, 200, completion({ content: "whole answer" }, "stop", { prompt_tokens: 3, completion_tokens: 2 }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (m === "llamacpp-error") return res.end(sse([chunk({ choices: [{ index: 0, delta: { content: "Hel" } }] }), 'error: {"code":500,"message":"context overflow","type":"server_error"}', ""]));
      if (m === "event-error") return res.end(sse(["event: error", 'data: {"message":"overloaded"}', ""]));
      if (m === "multiline") return res.end(sse(['data: {"choices":[{"index":0,', 'data: "delta":{"content":"joined"},"finish_reason":"stop"}]}', "", "data: [DONE]", ""]));
      if (m === "cut") return res.end(sse([chunk({ choices: [{ index: 0, delta: { content: "The answer is" } }] })]));
      return res.end(sse([chunk({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }), "data: [DONE]", ""]));
    });
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url });
    const deltas: string[] = [];
    const whole = await p.complete(req({ model: "json" }), { onText: (d) => deltas.push(d) });
    expect(whole.content).toEqual([{ type: "text", text: "whole answer" }]);
    expect(deltas).toEqual(["whole answer"]);
    await expect(p.complete(req({ model: "llamacpp-error" }), { onText: () => {} })).rejects.toThrow("openai: stream error: context overflow");
    await expect(p.complete(req({ model: "event-error" }), { onText: () => {} })).rejects.toThrow("openai: stream error: overloaded");
    expect((await p.complete(req({ model: "multiline" }), { onText: () => {} })).content).toEqual([{ type: "text", text: "joined" }]);
    await expect(p.complete(req({ model: "cut" }), { onText: () => {} })).rejects.toThrow("the stream ended before the reply was complete");
  });

  it("treats a reply cut off by the output limit as max_tokens, tool calls or not", async () => {
    const fake = await fakeServer((_b, _n, res) =>
      json(res, 200, completion({ content: null, tool_calls: [{ id: "a", type: "function", function: { name: "list_files", arguments: "{}" } }, { id: "b", type: "function", function: { name: "read_file", arguments: '{"pa' } }] }, "length")),
    );
    servers.push(fake.server);
    const r = await new OpenAICompatibleProvider({ baseUrl: fake.url }).complete(req());
    expect(r.stopReason).toBe("max_tokens");
  });

  it("recognizes OpenAI's other hosts, sends reasoning_effort only to reasoning models, and caps the output limit", () => {
    const body = (baseUrl: string, model: string, extra: object = {}) => new OpenAICompatibleProvider({ baseUrl, apiKey: "k", ...extra }).requestBody(req({ model, effort: "medium" }), false);
    expect(body("https://eu.api.openai.com/v1", "gpt-5.4-mini")).toMatchObject({ max_completion_tokens: 1000, reasoning_effort: "medium" });
    expect(body("https://my-res.openai.azure.com/openai/v1", "gpt-5.4")).toMatchObject({ max_completion_tokens: 1000, reasoning_effort: "medium" });
    expect(body("https://api.openai.com/v1", "o4-mini")).toHaveProperty("reasoning_effort", "medium");
    for (const m of ["gpt-4.1", "gpt-4o", "gpt-5-chat-latest", "chatgpt-4o-latest"]) expect(body("https://api.openai.com/v1", m), m).not.toHaveProperty("reasoning_effort");
    expect(body("http://vllm:8000/v1", "qwen", { maxOutputTokens: 512 })).toMatchObject({ max_tokens: 512 });
    expect(body("http://vllm:8000/v1", "qwen", { maxOutputTokens: 4096 })).toMatchObject({ max_tokens: 1000 });
    expect(body("https://gateway.example/v1", "gpt-5.4", { maxTokensParam: "max_completion_tokens" })).toMatchObject({ max_completion_tokens: 1000 });
    expect(openAIOptionsFromEnv({ OPENAI_BASE_URL: "http://std/v1", FORGE_OPENAI_BASE_URL: "http://forge/v1", OPENAI_API_KEY: "a", FORGE_OPENAI_API_KEY: "b", FORGE_OPENAI_MAX_TOKENS_PARAM: "max_completion_tokens", FORGE_OPENAI_MAX_OUTPUT_TOKENS: "2048" })).toEqual({
      baseUrl: "http://forge/v1",
      apiKey: "b",
      maxTokensParam: "max_completion_tokens",
      maxOutputTokens: 2048,
    });
    expect(openAIOptionsFromEnv({ FORGE_OPENAI_MAX_TOKENS_PARAM: "max", FORGE_OPENAI_MAX_OUTPUT_TOKENS: "-1" })).toEqual({});
  });

  it("assembles streamed tool calls without an index, and calls that reuse index 0", async () => {
    const fake = await fakeServer((body, _n, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const lines =
        body["model"] === "noindex"
          ? [chunk({ choices: [{ index: 0, delta: { tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "" } }] } }] }), chunk({ choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '{"path":"notes.txt"}' } }] } }] })]
          : [
              chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] } }] }),
              chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } }] } }] }),
            ];
      res.end(sse([...lines, chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }), "data: [DONE]", ""]));
    });
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url });
    expect((await p.complete(req({ model: "noindex" }), { onText: () => {} })).content).toEqual([{ type: "tool_use", id: "c1", name: "read_file", input: { path: "notes.txt" } }]);
    expect((await p.complete(req({ model: "reused" }), { onText: () => {} })).content).toEqual([
      { type: "tool_use", id: "c1", name: "read_file", input: { path: "a" } },
      { type: "tool_use", id: "c2", name: "read_file", input: { path: "b" } },
    ]);
  });

  it("retries 5xx such as 524, reports error bodies on 200, times out while reading, and stops backing off on abort", async () => {
    const fake = await fakeServer((body, n, res) => {
      if (body["model"] === "flaky" && n === 1) return json(res, 524, { error: "timeout" }, { "retry-after": "0" });
      if (body["model"] === "err200") return json(res, 200, { error: { message: "model overloaded" } });
      if (body["model"] === "stall") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.write("{"); // headers sent, body never finishes
      }
      if (body["model"] === "slow-retry") return json(res, 503, { error: "busy" }, { "retry-after": "20" });
      return json(res, 200, completion({ content: "ok" }, "stop"));
    });
    servers.push(fake.server);
    const p = new OpenAICompatibleProvider({ baseUrl: fake.url });
    expect((await p.complete(req({ model: "flaky" }))).content).toEqual([{ type: "text", text: "ok" }]);
    await expect(p.complete(req({ model: "err200" }))).rejects.toThrow("openai: error: model overloaded");
    await expect(new OpenAICompatibleProvider({ baseUrl: fake.url, timeoutMs: 200, maxRetries: 0 }).complete(req({ model: "stall" }))).rejects.toThrow(/openai: no complete reply from http:\/\/127\.0\.0\.1:\d+\/v1 within 0s/);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new Error("stop now")), 100);
    const t0 = Date.now();
    await expect(p.complete(req({ model: "slow-retry", signal: ctrl.signal }))).rejects.toThrow("stop now");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("joins assistant text blocks and trims the model id after the prefix", () => {
    const msgs = toChatMessages({ system: [], messages: [{ role: "assistant", content: [{ type: "text", text: "First I list the files." }, { type: "text", text: "Then I read them." }] }] });
    expect(msgs).toEqual([{ role: "assistant", content: "First I list the files.\nThen I read them." }]);
    expect(stripOpenAIPrefix("openai: gpt-5.4 ")).toBe("gpt-5.4");
  });
});
