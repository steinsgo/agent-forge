import { describe, expect, it } from "vitest";
import { estimateTokens } from "../tokens/estimate.js";
import { ContextBuilder } from "./index.js";

const para = (word: string, lines: number) =>
  Array.from({ length: lines }, (_, i) => `${word} sentence number ${i} with a few padding words.`).join("\n");

describe("ContextBuilder", () => {
  it("includes everything that fits, stable segments first, then insertion order", () => {
    const b = new ContextBuilder()
      .add({ label: "memory", text: "User prefers tabs.", stable: false, priority: 40 })
      .add({ label: "base", text: "You are an agent.", required: true })
      .add({ label: "skills-index", text: "pdf: read PDFs", priority: 60 });
    const r = b.build({ maxTokens: 10_000 });
    expect(r.blocks).toEqual([
      { text: "You are an agent.", label: "base" },
      { text: "pdf: read PDFs", label: "skills-index" },
      { text: "User prefers tabs.", label: "memory" },
    ]);
    expect(r.included).toEqual({
      memory: estimateTokens("User prefers tabs."),
      base: estimateTokens("You are an agent."),
      "skills-index": estimateTokens("pdf: read PDFs"),
    });
    expect(r.totalTokens).toBe(Object.values(r.included).reduce((a, n) => a + n, 0));
    expect(r).toMatchObject({ dropped: [], truncated: [], volatileLabels: ["memory"] });
  });

  it("drops the lowest-priority segments first and truncates one that partially fits", () => {
    const base = para("base", 10);
    const docs = para("docs", 50);
    const notes = para("notes", 30);
    const examples = para("examples", 50);
    const b = new ContextBuilder()
      .add({ label: "base", text: base, required: true })
      .add({ label: "examples", text: examples, priority: 30 })
      .add({ label: "notes", text: notes, priority: 50 })
      .add({ label: "docs", text: docs, priority: 70 });
    const budget = estimateTokens(base) + estimateTokens(docs) + Math.floor(estimateTokens(notes) / 2);
    const r = b.build({ maxTokens: budget });
    expect(r.blocks.map((x) => x.label)).toEqual(["base", "notes", "docs"]);
    expect(r.dropped).toEqual(["examples"]);
    expect(r.truncated).toEqual(["notes"]);
    const notesText = r.blocks[1]?.text ?? "";
    expect(notesText.endsWith("\n…[truncated]")).toBe(true);
    expect(notes.startsWith(notesText.replace("\n…[truncated]", ""))).toBe(true);
    expect(r.included["notes"]).toBe(estimateTokens(notesText));
    expect(r.included["docs"]).toBe(estimateTokens(docs));
    expect(r.totalTokens).toBeLessThanOrEqual(budget);
    expect(r.totalTokens).toBeGreaterThan(budget - 20);
  });

  it("always keeps required segments, even over budget", () => {
    const big = para("rules", 40);
    const r = new ContextBuilder()
      .add({ label: "rules", text: big, required: true })
      .add({ label: "extra", text: "nice to have", priority: 99 })
      .build({ maxTokens: 10 });
    expect(r.blocks).toEqual([{ text: big, label: "rules" }]);
    expect(r.dropped).toEqual(["extra"]);
    expect(r.totalTokens).toBeGreaterThan(10);
  });

  it("drops instead of truncating when too little room is left; replaces, removes and skips empty segments", () => {
    const b = new ContextBuilder()
      .add({ label: "a", text: para("a", 10) })
      .add({ label: "b", text: para("b", 10), priority: 10 })
      .add({ label: "empty", text: "   " });
    const room = estimateTokens(para("a", 10)) + 20;
    expect(b.build({ maxTokens: room })).toMatchObject({ dropped: ["b"], truncated: [] });
    expect(b.build({ maxTokens: room, minPartialTokens: 10 })).toMatchObject({ dropped: [], truncated: ["b"] });

    b.add({ label: "a", text: "replaced", priority: 5 });
    expect(b.labels).toEqual(["a", "b", "empty"]);
    expect(b.build({ maxTokens: 1000 }).blocks.map((x) => x.text)).toEqual(["replaced", para("b", 10)]);
    expect(b.remove("b")).toBe(true);
    expect(b.remove("b")).toBe(false);
    expect(b.build({ maxTokens: 1000 }).blocks).toEqual([{ text: "replaced", label: "a" }]);
    expect(() => b.add({ label: "", text: "x" })).toThrow(/label/);
  });
});
