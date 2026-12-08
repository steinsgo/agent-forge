import { describe, expect, it } from "vitest";
import { CliAgentProvider, RouterProvider } from "../backends/provider.js";
import { claudeCodeBackend } from "../backends/claude-code.js";
import { codexBackend } from "../backends/codex.js";
import { geminiBackend } from "../backends/gemini.js";
import type { BackendId } from "../backends/types.js";
import { AnthropicProvider, toAnthropicParams } from "./anthropic.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";
import { EchoProvider } from "./scripted.js";

// Issue #3: before a run, forge says what each effort level is sent as on each backend, from the
// same mapping the adapters use when they send it; nothing is quietly lowered.

const cli = (id: BackendId) => new CliAgentProvider({ backend: id === "codex" ? codexBackend : id === "gemini" ? geminiBackend : claudeCodeBackend, cwd: "/work" });

describe("describeModel", () => {
  it("Anthropic API: levels as they are, none for a model without the parameter", () => {
    const api = new AnthropicProvider({ apiKey: "sk-ant-test" });
    const opus = api.describeModel("claude-opus-5-5");
    expect(opus).toMatchObject({ backend: "anthropic", label: "Anthropic API", model: "claude-opus-5-5", known: true });
    expect(opus.efforts).toEqual({ low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
    const haiku = api.describeModel("claude-haiku-4-5");
    expect(Object.values(haiku.efforts).every((v) => v === null)).toBe(true);
    expect(haiku.effortNote).toMatch(/takes no effort setting/);
    // The request itself follows the same rule.
    expect(toAnthropicParams({ model: "claude-haiku-4-5", system: [], messages: [], maxTokens: 10, effort: "max" }).output_config).toBeUndefined();
    expect(toAnthropicParams({ model: "claude-opus-5-5", system: [], messages: [], maxTokens: 10, effort: "max" }).output_config).toEqual({ effort: "max" });
    expect(api.describeModel("gpt-5.5").rejects).toMatch(/not a Claude model/);
    expect(api.describeModel("claude-opus-9-9").known).toBe(false);
  });

  it("OpenAI API: reasoning models get low/medium/high (xhigh and max sent as high), others none", () => {
    const openai = new OpenAICompatibleProvider({ apiKey: "sk-test" });
    const r = openai.describeModel("openai:gpt-5.5");
    expect(r).toMatchObject({ backend: "openai", label: "OpenAI API", model: "gpt-5.5", known: true });
    expect(r.efforts).toEqual({ low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" });
    expect(r.effortNote).toMatch(/xhigh and max are sent as high/);
    expect(openai.requestBody({ model: "openai:gpt-5.5", system: [], messages: [], maxTokens: 10, effort: "max" }, false)["reasoning_effort"]).toBe("high");
    expect(Object.values(openai.describeModel("openai:gpt-4.1-chat").efforts).every((v) => v === null)).toBe(true);
    const local = new OpenAICompatibleProvider({ baseUrl: "http://localhost:11434/v1", name: "ollama" });
    expect(Object.values(local.describeModel("llama3").efforts).every((v) => v === null)).toBe(true);
    expect(local.describeModel("llama3").known).toBe(false);
  });

  it("CLIs: Claude Code and Codex get every level as it is, Gemini none", () => {
    const identity = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
    expect(cli("claude-code").describeModel("claude-code:opus")).toMatchObject({ backend: "claude-code", label: "Claude Code", model: "opus", known: true, efforts: identity });
    expect(cli("claude-code").describeModel("claude-code")).toMatchObject({ known: false, efforts: identity });
    expect(cli("claude-code").describeModel("claude-code").model).toBeUndefined();
    const codex = cli("codex").describeModel("codex:gpt-5.5");
    expect(codex).toMatchObject({ backend: "codex", label: "Codex CLI", model: "gpt-5.5", known: true, efforts: identity });
    expect(codex.effortNote).toMatch(/up to Codex/);
    const gemini = cli("gemini").describeModel("gemini:gemini-3.1-pro");
    expect(gemini).toMatchObject({ backend: "gemini", model: "gemini-3.1-pro", known: true });
    expect(Object.values(gemini.efforts).every((v) => v === null)).toBe(true);
    expect(gemini.effortNote).toMatch(/no effort setting/);
  });

  it("CLIs: flag a model the CLI would not run, warn about an unusual one", () => {
    // The workspace default reaching Codex is not passed on: Codex would run its own default.
    expect(cli("codex").describeModel("claude-opus-5-5").rejects).toMatch(/Codex CLI does not take claude-opus-5-5/);
    expect(cli("codex").describeModel("codex:--yolo").rejects).toMatch(/invalid model id/);
    expect(cli("codex").describeModel("codex:claude-opus-5-5")).toMatchObject({ model: "claude-opus-5-5", warning: expect.stringMatching(/usually runs other models/) });
    expect(cli("codex").describeModel("codex:my-local-model").known).toBe(false);
  });

  it("the router describes the provider a model goes to; offline providers send nothing", () => {
    const router = new RouterProvider(new EchoProvider(), cli, { openai: () => new OpenAICompatibleProvider({ apiKey: "x" }) });
    expect(router.describeModel("codex:gpt-5.5")?.label).toBe("Codex CLI");
    expect(router.describeModel("gemini:gemini-3.1-pro")?.label).toBe("Gemini CLI");
    expect(router.describeModel("openai:gpt-5.5")?.label).toBe("OpenAI API");
    const offline = router.describeModel("claude-opus-5-5");
    expect(offline).toMatchObject({ backend: "echo", label: "offline (echo)", offline: true, known: true });
  });
});
