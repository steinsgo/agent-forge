import { describe, expect, it } from "vitest";
import {
  ToolInputError,
  defineTool,
  normalizeToolOutput,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString,
} from "./tool.js";

describe("tool helpers", () => {
  it("defines tools with a default schema", () => {
    const t = defineTool({ name: "noop", description: "does nothing" }, () => "ok");
    expect(t.spec.inputSchema).toEqual({ type: "object", properties: {} });
  });

  it("validates inputs", () => {
    expect(requireString({ a: "x" }, "a")).toBe("x");
    expect(() => requireString({ a: 1 }, "a")).toThrow(ToolInputError);
    expect(() => requireString({}, "a")).toThrow(/non-empty string/);
    expect(optionalString({}, "a")).toBeUndefined();
    expect(() => optionalString({ a: 2 }, "a")).toThrow();
    expect(optionalNumber({ n: 3 }, "n")).toBe(3);
    expect(() => optionalNumber({ n: "3" }, "n")).toThrow();
    expect(optionalStringArray({ l: ["a"] }, "l")).toEqual(["a"]);
    expect(() => optionalStringArray({ l: [1] }, "l")).toThrow();
  });

  it("normalizes outputs", () => {
    expect(normalizeToolOutput("x")).toEqual({ content: "x" });
    expect(normalizeToolOutput({ content: "y", isError: true })).toEqual({ content: "y", isError: true });
  });
});
