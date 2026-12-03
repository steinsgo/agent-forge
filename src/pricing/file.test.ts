import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../cli/main.js";
import type { ForgeEvent } from "../core/events.js";
import { Forge } from "../forge.js";
import { loadPricingFile, parsePricingText } from "./file.js";
import { costOf, getPricing } from "./models.js";

let dir: string;
let server: Server | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-pricing-"));
  await mkdir(join(dir, ".forge"), { recursive: true });
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("pricing file", () => {
  it("parses prices with defaults and keeps valid entries next to bad ones", () => {
    const r = parsePricingText(
      JSON.stringify({
        models: [
          { id: "meta-llama/llama-3.3-70b-instruct", inputPerMTok: 0.12, outputPerMTok: 0.3 },
          { id: "qwen3:8b", label: "Qwen3 8B (local)", inputPerMTok: 0, outputPerMTok: 0, contextWindow: 32768 },
          { id: "azure-gpt", inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 4 },
          { id: "has space", inputPerMTok: 1, outputPerMTok: 1 },
          { id: "neg", inputPerMTok: -1, outputPerMTok: 1 },
          { id: "half", inputPerMTok: 1 },
          { id: "typo", inputPerMTok: 1, outputPerMTok: 1, outputPerMtok: 2 },
          { id: "qwen3:8b", inputPerMTok: 1, outputPerMTok: 1 },
          "nope",
        ],
      }),
      "pricing.json",
    );
    expect(r.models.map((m) => m.id)).toEqual(["meta-llama/llama-3.3-70b-instruct", "qwen3:8b", "azure-gpt"]);
    expect(r.models[0]).toEqual({
      id: "meta-llama/llama-3.3-70b-instruct", label: "meta-llama/llama-3.3-70b-instruct", inputPerMTok: 0.12, outputPerMTok: 0.3, cacheReadPerMTok: 0.12, cacheWrite5mPerMTok: 0.12, cacheWrite1hPerMTok: 0.12, contextWindow: 0, maxOutputTokens: 0, custom: true,
      defaulted: ["cacheReadPerMTok", "cacheWrite5mPerMTok", "cacheWrite1hPerMTok"],
    });
    expect(r.models[1]).toMatchObject({ label: "Qwen3 8B (local)", contextWindow: 32768 });
    expect(r.models[2]).toMatchObject({ cacheReadPerMTok: 0.5, cacheWrite5mPerMTok: 2.5, cacheWrite1hPerMTok: 4 });
    expect(r.errors).toEqual([
      "pricing.json: models[3].id must be a model id (no spaces, at most 200 characters)",
      "pricing.json: models[4] (neg): inputPerMTok must be a number from 0 to 10000 (USD per million tokens)",
      "pricing.json: models[5] (half): inputPerMTok and outputPerMTok are required",
      "pricing.json: models[6] (typo): unknown field(s) outputPerMtok",
      'pricing.json: models[7]: "qwen3:8b" is listed twice',
      "pricing.json: models[8] must be an object",
    ]);
    expect(parsePricingText("{").errors[0]).toMatch(/invalid JSON/);
    expect(parsePricingText("[]").errors).toEqual(['pricing.json: expected { "models": [ … ] }']);
  });

  it("reports bad optional fields but keeps the price, and prices openai:-prefixed ids without the prefix", () => {
    const r = parsePricingText(
      JSON.stringify({
        models: [
          { id: "cw", inputPerMTok: 1, outputPerMTok: 1, contextWindow: "big" },
          { id: "mo", inputPerMTok: 1, outputPerMTok: 1, maxOutputTokens: 0.5 },
          { id: "lbl", inputPerMTok: 1, outputPerMTok: 1, label: 5 },
          { id: "unknown-window", inputPerMTok: 1, outputPerMTok: 1, contextWindow: 0, label: "" },
          { id: "openai:routed-r1", inputPerMTok: 1, outputPerMTok: 1, contextWindow: 32768 },
          { id: "routed-r1", inputPerMTok: 2, outputPerMTok: 2 },
        ],
      }),
    );
    // A bad optional field never costs a model its price (the model would turn "unpriced").
    expect(r.models.map((m) => [m.id, m.label, m.contextWindow, m.inputPerMTok])).toEqual([
      ["cw", "cw", 0, 1],
      ["mo", "mo", 0, 1],
      ["lbl", "lbl", 0, 1],
      ["unknown-window", "unknown-window", 0, 1],
      ["routed-r1", "routed-r1", 32768, 1],
    ]);
    expect(r.errors).toEqual([
      "pricing.json: models[0] (cw): contextWindow ignored: it must be a whole number of tokens",
      "pricing.json: models[1] (mo): maxOutputTokens ignored: it must be a whole number of tokens",
      "pricing.json: models[2] (lbl): label ignored: it must be a string",
      'pricing.json: models[5]: "routed-r1" is listed twice',
    ]);
  });

  it("treats a missing file as no prices and reports an unreadable one", async () => {
    expect(await loadPricingFile(join(dir, "none.json"))).toEqual({ models: [], errors: [] });
    const r = await loadPricingFile(dir); // a directory
    expect(r.models).toEqual([]);
    expect(r.errors[0]).toContain(dir);
  });

  it("prices OpenAI-compatible calls from .forge/pricing.json and warns once about unpriced models", async () => {
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "proxy-model-x1", inputPerMTok: 1, outputPerMTok: 2 }] }));
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        const model = (JSON.parse(raw) as { model: string }).model;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } }));
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const forge = await Forge.open({ root: dir, provider: "openai", openai: { baseUrl }, userSkills: false, bundledSkills: false });
    expect(forge.pricingErrors).toEqual([]);
    const warnings: string[] = [];
    forge.bus.on("log", (e: Extract<ForgeEvent, { type: "log" }>) => {
      if (e.level === "warn") warnings.push(e.message);
    });
    const priced = await forge.run({ name: "a", instructions: "x", model: "proxy-model-x1" }, "hi");
    // 1M input at $1 + 0.5M output at $2
    expect(priced.costUsd).toBeCloseTo(2, 6);
    expect(getPricing("proxy-model-x1")?.custom).toBe(true);
    const free = await forge.run({ name: "a", instructions: "x", model: "unpriced-model-y1" }, "hi");
    await forge.run({ name: "a", instructions: "x", model: "unpriced-model-y1" }, "again");
    expect(costOf("proxy-model-x1-20260101", { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(1, 6);
    await forge.close();
    expect(free.costUsd).toBe(0);
    expect(warnings).toEqual([expect.stringContaining('no price for model "unpriced-model-y1" (not in forge\'s table or .forge/pricing.json)')]);
    // The workspace's prices apply while it is open, not to whatever the process opens next.
    expect(getPricing("proxy-model-x1")).toBeUndefined();
  });

  it("prices a deployment by its configured id when the server reports the underlying model, and flags unpriced calls", async () => {
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "my-deploy-d1", inputPerMTok: 1, outputPerMTok: 2 }] }));
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        // Like an Azure deployment: the reply names the underlying model, not the id asked for.
        const asked = (JSON.parse(raw) as { model: string }).model;
        // gpt-5.4-mini: a local server that ignores `model` and answers with its own.
        const model = asked.startsWith("anon-") ? "underlying-u1" : asked === "gpt-5.4-mini" ? "llama-local-l1" : "gpt-5";
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c", model, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } }));
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/v1`;
    const forge = await Forge.open({ root: dir, provider: "openai", openai: { baseUrl }, userSkills: false, bundledSkills: false });
    const responses: Extract<ForgeEvent, { type: "model.response" }>[] = [];
    forge.bus.on("model.response", (e) => responses.push(e));
    // The workspace's price for the deployment wins over the built-in price of what the server reports.
    expect((await forge.run({ name: "a", instructions: "x", model: "openai:my-deploy-d1" }, "hi")).costUsd).toBeCloseTo(2, 6);
    // Otherwise the reported model's price applies (gpt-5: 1M × $1.25 + 0.5M × $10).
    expect((await forge.run({ name: "a", instructions: "x", model: "other-deploy" }, "hi")).costUsd).toBeCloseTo(6.25, 6);
    const unknown = await forge.run({ name: "a", instructions: "x", model: "anon-deploy" }, "hi");
    // Asked for a priced model, answered by one forge cannot price: unpriced, not billed at gpt-5.4-mini's list price.
    const local = await forge.run({ name: "a", instructions: "x", model: "gpt-5.4-mini" }, "hi");
    await forge.close();
    expect(unknown.costUsd).toBe(0);
    expect(local.costUsd).toBe(0);
    expect(responses.map((e) => [e.model, e.unpriced ?? false])).toEqual([["gpt-5", false], ["gpt-5", false], ["underlying-u1", true], ["llama-local-l1", true]]);
  });

  it("forge models lists the workspace's prices; forge doctor validates the file", async () => {
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "doc-model-z1", label: "Doc model", inputPerMTok: 3, outputPerMTok: 9 }] }));
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), cwd: dir, env: {}, color: false };
    expect(await main(["models", "--root", dir], io)).toBe(0);
    expect(out.join("\n")).toMatch(/doc-model-z1\s+custom\s+\$3\s+\$9/);
    const doctor = async () => {
      const lines: string[] = [];
      await main(["doctor", "--json", "--root", dir], { ...io, out: (s: string) => lines.push(s) });
      return (JSON.parse(lines.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "pricing");
    };
    expect(await doctor()).toMatchObject({ status: "ok", detail: ".forge/pricing.json: 1 model price(s) (doc-model-z1)" });
    await writeFile(join(dir, ".forge", "pricing.json"), JSON.stringify({ models: [{ id: "bad", inputPerMTok: "cheap", outputPerMTok: 1 }] }));
    expect(await doctor()).toMatchObject({ status: "fail", detail: expect.stringContaining("(bad): inputPerMTok must be a number") });
  });
});
