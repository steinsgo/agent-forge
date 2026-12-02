import { describe, expect, it } from "vitest";
import { LineDecoder, classifyJsonRpc, encodeJsonRpc } from "./jsonrpc.js";

describe("LineDecoder", () => {
  it("reassembles lines split across chunks and splits many lines per chunk", () => {
    const d = new LineDecoder();
    expect(d.push('{"a":')).toEqual([]);
    expect(d.pending).toBe(5);
    expect(d.push('1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(d.push(":3}\r\n\n")).toEqual(['{"c":3}', ""]);
    expect(d.pending).toBe(0);
    expect(d.push("tail")).toEqual([]);
    expect(d.flush()).toBe("tail");
    expect(d.flush()).toBeUndefined();
  });

  it("handles a line delivered one character at a time", () => {
    const d = new LineDecoder();
    const out: string[] = [];
    for (const ch of '{"x":"héllo ✓"}\n') out.push(...d.push(ch));
    expect(out).toEqual(['{"x":"héllo ✓"}']);
  });

  it("drops over-long lines (reporting them once) and recovers at the next newline", () => {
    const dropped: number[] = [];
    const d = new LineDecoder(10, (n) => dropped.push(n));
    expect(d.push("0123456789ABC")).toEqual([]);
    expect(d.push("DEF")).toEqual([]);
    expect(d.push('XYZ\n{"ok":1}\n')).toEqual(['{"ok":1}']);
    expect(dropped).toEqual([19]);
    // A long line arriving complete in one chunk.
    expect(d.push("01234567890123\nshort\n")).toEqual(["short"]);
    expect(dropped).toEqual([19, 14]);
  });
});

describe("classifyJsonRpc", () => {
  it("classifies requests, notifications, results and errors", () => {
    expect(classifyJsonRpc({ jsonrpc: "2.0", id: 1, method: "ping" })).toEqual({ kind: "request", id: 1, method: "ping" });
    expect(classifyJsonRpc({ jsonrpc: "2.0", id: "a", method: "x", params: { p: 1 } })).toEqual({
      kind: "request",
      id: "a",
      method: "x",
      params: { p: 1 },
    });
    expect(classifyJsonRpc({ jsonrpc: "2.0", method: "notifications/x" })).toEqual({ kind: "notification", method: "notifications/x" });
    expect(classifyJsonRpc({ jsonrpc: "2.0", id: 3, result: { ok: true } })).toEqual({ kind: "result", id: 3, result: { ok: true } });
    expect(classifyJsonRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error", data: 1 } })).toEqual({
      kind: "error",
      id: null,
      error: { code: -32700, message: "Parse error", data: 1 },
    });
  });

  it("flags malformed messages", () => {
    expect(classifyJsonRpc([1]).kind).toBe("invalid");
    expect(classifyJsonRpc("x").kind).toBe("invalid");
    expect(classifyJsonRpc({ id: {}, method: "m" })).toMatchObject({ kind: "invalid", reason: expect.stringContaining("invalid id") });
    expect(classifyJsonRpc({ id: 1, error: "boom" })).toMatchObject({ kind: "invalid", reason: expect.stringContaining("malformed") });
    expect(classifyJsonRpc({ result: 1 })).toMatchObject({ kind: "invalid" });
    expect(classifyJsonRpc({ id: 1 })).toMatchObject({ kind: "invalid" });
  });
});

describe("encodeJsonRpc", () => {
  it("emits exactly one line even when strings contain newlines", () => {
    const encoded = encodeJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { text: "a\nb\r\nc" } });
    expect(encoded.endsWith("\n")).toBe(true);
    expect(encoded.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(JSON.parse(encoded)).toMatchObject({ params: { text: "a\nb\r\nc" } });
  });
});
