import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The compare page's text difference (static/app.js, a browser module): its functions, evaluated on their own.

type Piece = { op: "same" | "del" | "ins"; t: string };
const src = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");
const code = src.slice(src.indexOf("const DIFF_TOKEN"), src.indexOf("const compareHref"));
const { textDiff } = new Function(`${code}; return { textDiff };`)() as { textDiff: (a: string, b: string) => { a: Piece[]; b: Piece[]; same: boolean } };
const side = (pieces: Piece[], skip: Piece["op"]) => pieces.filter((p) => p.op !== skip).map((p) => p.t).join("");
const changed = (pieces: Piece[], op: Piece["op"]) => pieces.filter((p) => p.op === op).reduce((n, p) => n + [...p.t].length, 0);

describe("the compare page's text difference", () => {
  it("rebuilds both texts exactly (CJK, emoji, CRLF, empty and equal texts)", () => {
    let seed = 11;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const alphabet = ["a", "b", " ", "\n", "中", "文", "，", "😀", "👨‍👩‍👧", "\r\n", "x y", "。"];
    for (let n = 0; n < 3000; n++) {
      const gen = () => Array.from({ length: Math.floor(rnd() * 14) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
      const a = gen();
      const b = rnd() < 0.2 ? a : gen();
      const d = textDiff(a, b);
      expect(side(d.a, "ins")).toBe(a);
      expect(side(d.b, "del")).toBe(b);
      expect(d.a.some((p) => p.op === "ins") || d.b.some((p) => p.op === "del")).toBe(false);
    }
  });

  it("marks only what changed in a long text (the common head and tail are left out of the table)", () => {
    const report = Array.from({ length: 1300 }, (_, i) => `line ${i} of the long report with several words in it`).join("\n");
    const d = textDiff(report, report.replace("line 650 of", "line 650 in"));
    expect([changed(d.a, "del"), changed(d.b, "ins")]).toEqual([2, 2]);
    const zh = "每一步的花费都清清楚楚，预算会在失控之前停下运行。".repeat(52).slice(0, 1300);
    const one = textDiff(zh, `${zh.slice(0, 600)}改${zh.slice(601)}`);
    expect([changed(one.a, "del"), changed(one.b, "ins")]).toEqual([1, 1]);
    // Changed at both ends: the middle is too large for the table, and the O(ND) pass still finds the two lines.
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i}: ${"words ".repeat(6)}`);
    const ends = [...lines];
    ends[0] = "a new first line";
    ends[2499] = "a new last line";
    const both = textDiff(lines.join("\n"), ends.join("\n"));
    expect(changed(both.b, "ins")).toBeLessThan(60);
    expect(side(both.b, "del")).toBe(ends.join("\n"));
  });
});
