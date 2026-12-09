import { describe, expect, it } from "vitest";
import { defineAgent } from "../agents/index.js";
import { effortTable, NO_EFFORT, type ModelRoute } from "../providers/provider.js";
import { applyNodeSettings, checkNodeSettings, modelSuggestions, parseNodeSettings, resolveNodeSettings } from "./node-settings.js";

const nodes = [{ id: "implement", agent: "implementer" }, { id: "review", agent: "reviewer" }, { id: "figure", agent: "illustrator" }, { id: "cover" }];
const agents: Record<string, { model: string; effort?: "low" | "high" }> = {
  implementer: { model: "claude-opus-5-5", effort: "high" },
  reviewer: { model: "claude-sonnet-5-5" },
  illustrator: { model: "claude-haiku-5-5", effort: "low" },
};
const defaults = (a: string) => agents[a] ?? { model: "claude-opus-5-5" };

describe("per-node model settings", () => {
  it("parse what a run asks for; empty values keep the agent's", () => {
    expect(parseNodeSettings(undefined, "w", nodes)).toEqual({});
    expect(parseNodeSettings({ implement: { model: " codex:gpt-5.5 ", effort: "max" }, review: { model: "", effort: "" } }, "w", nodes)).toEqual({ implement: { model: "codex:gpt-5.5", effort: "max" } });
    expect(() => parseNodeSettings([], "w", nodes)).toThrow(/must be an object/);
    expect(() => parseNodeSettings({ deploy: { model: "x" } }, "w", nodes)).toThrow(/workflow w has no node "deploy"/);
    expect(() => parseNodeSettings({ cover: { model: "x" } }, "w", nodes)).toThrow(/not an agent step/);
    expect(() => parseNodeSettings({ implement: { temperature: 1 } }, "w", nodes)).toThrow(/unknown key "temperature"/);
    expect(() => parseNodeSettings({ implement: { effort: "extreme" } }, "w", nodes)).toThrow(/low, medium, high, xhigh, max/);
    expect(() => parseNodeSettings({ implement: { model: "--yolo" } }, "w", nodes)).toThrow(/not a model id/);
    expect(() => parseNodeSettings({ implement: { model: "gpt 5" } }, "w", nodes)).toThrow(/not a model id/);
    // Node ids such as "constructor" do not reach inherited properties.
    expect(() => parseNodeSettings({ constructor: { model: "x" } }, "w", nodes)).toThrow(/no node "constructor"/);
  });

  it("resolve: agents' settings, this run's overrides on top, and only agent nodes", () => {
    const s = resolveNodeSettings(nodes, defaults, { implement: { model: "claude-fable-5-2", effort: "max" } });
    expect(s).toEqual({
      implement: { model: "claude-fable-5-2", effort: "max", overridden: ["effort", "model"] },
      review: { model: "claude-sonnet-5-5" },
      figure: { model: "claude-haiku-5-5", effort: "low" },
    });
  });

  it("resolve a resume: the settings the run started with win over edited agent files; malformed saved entries are ignored", () => {
    const saved = { implement: { model: "claude-fable-5-2", effort: "max", overridden: ["model", "effort"] }, review: { model: "claude-sonnet-5-5" }, figure: { model: "claude-haiku-5-5", effort: "low" } };
    const edited = (a: string) => (a === "illustrator" ? { model: "claude-sonnet-5" } : defaults(a));
    const s = resolveNodeSettings(nodes, edited, {}, saved);
    expect(s["figure"]).toEqual({ model: "claude-haiku-5-5", effort: "low", saved: true });
    expect(s["implement"]).toEqual({ model: "claude-fable-5-2", effort: "max", overridden: ["effort", "model"], saved: true });
    // Settings given with the resume apply on top.
    expect(resolveNodeSettings(nodes, edited, { review: { effort: "high" } }, saved)["review"]).toEqual({ model: "claude-sonnet-5-5", effort: "high", overridden: ["effort"], saved: true });
    const broken = resolveNodeSettings(nodes, edited, {}, { figure: { model: "--yolo" }, review: "x" });
    expect(broken["figure"]).toEqual({ model: "claude-sonnet-5" });
    expect(broken["review"]).toEqual({ model: "claude-sonnet-5-5" });
  });

  it("check settings set for this run against the route: unknown-to-run models and unsent efforts are refused", () => {
    const identity = effortTable((e) => e);
    const routes: Record<string, ModelRoute> = {
      "gemini:gemini-3.1-pro": { backend: "gemini", label: "Gemini CLI", model: "gemini-3.1-pro", known: true, efforts: NO_EFFORT, effortNote: "Gemini CLI has no effort setting: none is sent" },
      "codex:gpt-5.5": { backend: "codex", label: "Codex CLI", model: "gpt-5.5", known: true, efforts: identity },
      "claude-opus-5-5": { backend: "codex", label: "Codex CLI", known: false, rejects: "Codex CLI does not take claude-opus-5-5", efforts: identity },
      "echo-model": { backend: "echo", label: "offline (echo)", known: false, efforts: NO_EFFORT, offline: true },
    };
    const describe = (m: string) => routes[m];
    const problems = (o: Parameters<typeof resolveNodeSettings>[2]) => checkNodeSettings(resolveNodeSettings(nodes, (a) => (a === "reviewer" ? { model: "claude-opus-5-5" } : defaults(a)), o), describe);
    expect(problems({ implement: { model: "gemini:gemini-3.1-pro", effort: "max" } })).toEqual(["implement: effort max would not be sent — Gemini CLI has no effort setting: none is sent"]);
    // The agent's own effort riding along to a backend without effort is not refused (nothing set for it).
    expect(problems({ implement: { model: "gemini:gemini-3.1-pro" } })).toEqual([]);
    expect(problems({ implement: { model: "codex:gpt-5.5", effort: "max" } })).toEqual([]);
    // The agent's own model is not refused, a model set for this run is.
    expect(problems({ review: { effort: "low" } })).toEqual([]);
    expect(problems({ review: { model: "claude-opus-5-5" } })).toEqual(["review: Codex CLI does not take claude-opus-5-5"]);
    // Offline providers record the level without sending it.
    expect(problems({ implement: { model: "echo-model", effort: "max" } })).toEqual([]);
  });

  it("apply to an agent spec without touching the agent's own", () => {
    const spec = defineAgent({ name: "implementer", instructions: "x", model: "claude-opus-5-5", effort: "high" });
    expect(applyNodeSettings(spec, { model: "codex:gpt-5.5", effort: "max" })).toMatchObject({ model: "codex:gpt-5.5", effort: "max" });
    expect(applyNodeSettings(spec, { model: "claude-opus-5-5" }).effort).toBeUndefined();
    expect(spec).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
  });

  it("suggest models the ways forge runs them", () => {
    const m = modelSuggestions();
    for (const id of ["claude-opus-5-5", "claude-code", "claude-code:opus", "codex", "codex:gpt-5.5", "openai:gpt-5.5", "gemini", "gemini:gemini-3.1-pro"]) expect(m).toContain(id);
    expect(m).not.toContain("codex:claude-opus-5-5");
  });
});
