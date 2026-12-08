import { describe, expect, it } from "vitest";
import { coverFields, jsonObjectIn, parseCoverSize, renderCoverSvg, wrapText } from "./cover.js";

const lines = (text: string, maxEm: number) => wrapText(text, maxEm).map((l) => l.text);

describe("cover text layout", () => {
  it("breaks Chinese between words, never inside one (ICU's dictionary)", () => {
    expect(lines("跑 agent 不再糊涂花钱", 6)).toEqual(["跑 agent", "不再糊涂花钱"]);
  });

  it("keeps closing punctuation off the start of a line and opening punctuation off its end", () => {
    for (const text of ["预算超了，agent 自动停", "春季通勤穿搭｜5套不重样，小个子也能穿出高级感！", "他说「今天开会」然后走了"]) {
      for (const width of [3, 4, 5, 6, 7]) {
        for (const line of lines(text, width)) {
          expect(line).not.toMatch(/^[，。！？、；：」』）》｜]/);
          expect(line).not.toMatch(/[「『（《]$/);
        }
      }
    }
  });

  it("breaks Latin text between words, keeps a word with its punctuation, and splits only a word longer than the line", () => {
    const text = "Ship faster with agent-forge: traces and evals";
    for (const width of [7, 9, 12, 16]) {
      const wrapped = wrapText(text, width);
      expect(wrapped.map((l) => l.text).join(" ")).toBe(text);
      expect(wrapped.some((l) => l.text.split(" ").includes("agent-forge:"))).toBe(true);
      for (const l of wrapped) expect(l.em).toBeLessThanOrEqual(width);
    }
    // Narrower than a word: the word is split, but its closing colon does not start a line.
    for (const line of lines(text, 6)) expect(line).not.toMatch(/^[:,.]/);
    const long = lines("supercalifragilisticexpialidocious", 6);
    expect(long.length).toBeGreaterThan(1);
    expect(long.join("")).toBe("supercalifragilisticexpialidocious");
  });

  it("keeps the author's line breaks", () => {
    expect(lines("第一行\n第二行", 20)).toEqual(["第一行", "第二行"]);
  });
});

describe("cover fields from a model's answer", () => {
  it("finds the JSON object in a bare answer, a fenced block or prose around it", () => {
    expect(jsonObjectIn('{"title":"A"}')).toEqual({ title: "A" });
    expect(jsonObjectIn('Here you go:\n```json\n{"title": "B", "theme": "dark"}\n```\nEnjoy!')).toEqual({ title: "B", theme: "dark" });
    expect(jsonObjectIn('Cover: {"title": "C"} — done')).toEqual({ title: "C" });
    expect(jsonObjectIn("no json here")).toBeUndefined();
    expect(jsonObjectIn("[1, 2]")).toBeUndefined();
  });

  it("keeps known string fields only, cleaned and capped; an unknown theme is dropped", () => {
    const f = coverFields({ Title: "  Big\u0000 news  ", subtitle: 42, kicker: "x".repeat(100), theme: "Neon", footer: "@me", extra: "ignored" });
    expect(f.title).toBe("Big news");
    expect(f.subtitle).toBeUndefined();
    expect([...(f.kicker ?? "")]).toHaveLength(40);
    expect(f.kicker?.endsWith("…")).toBe(true);
    expect(f.theme).toBeUndefined();
    expect(f.footer).toBe("@me");
    expect(Object.keys(f).sort()).toEqual(["footer", "kicker", "title"]);
    expect(coverFields({ title: "T", theme: "DARK" }).theme).toBe("dark");
  });

  it("parses a size within the limits", () => {
    expect(parseCoverSize("1080x1440")).toEqual({ width: 1080, height: 1440 });
    expect(parseCoverSize(" 1280 × 720 ")).toEqual({ width: 1280, height: 720 });
    expect(parseCoverSize("50x50")).toBeUndefined();
    expect(parseCoverSize("99999x1")).toBeUndefined();
    expect(parseCoverSize("big")).toBeUndefined();
  });
});

describe("renderCoverSvg", () => {
  it("draws a standalone SVG of the requested size with every field, escaped", () => {
    const svg = renderCoverSvg({ title: 'Tom & Jerry <script>alert("x")</script>', subtitle: "It's back", kicker: "New", footer: "@shop", theme: "dark" }, { width: 1080, height: 1440 });
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1440" viewBox="0 0 1080 1440">')).toBe(true);
    expect(svg).not.toContain("<script");
    expect(svg).toContain("Tom &amp;");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("It&apos;s back");
    expect(svg).toContain(">New</text>");
    expect(svg).toContain(">@shop</text>");
    expect(svg).toContain("#15161C"); // the dark theme's background
    expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
  });

  it("fits a long title by shrinking it, then cutting it with an ellipsis, inside the image", () => {
    const svg = renderCoverSvg({ title: "很长的标题".repeat(40) }, { width: 1080, height: 1440 });
    const titleLines = [...svg.matchAll(/font-weight="800"[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? "");
    expect(titleLines.length).toBeLessThanOrEqual(5);
    expect(titleLines.at(-1)?.endsWith("…")).toBe(true);
    for (const m of svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)"/g)) {
      expect(Number(m[1])).toBeLessThan(1080);
      expect(Number(m[2])).toBeLessThan(1440);
    }
  });

  it("drops characters XML cannot hold", () => {
    const svg = renderCoverSvg({ title: coverFields({ title: "bad\u0001￾chars" }).title ?? "" });
    expect(svg).toContain(">bad chars</text>");
  });
});
