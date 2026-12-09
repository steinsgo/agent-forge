import { describe, expect, it } from "vitest";
import { COVER_THEMES, coverFields, coverPalette, jsonObjectIn, parseCoverSize, parseHexColor, renderCoverSvg, wrapText } from "./cover.js";
import { coverLogo } from "./logo.js";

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

/** The title's lines as the SVG draws them. */
const titleLines = (svg: string) => [...svg.matchAll(/<text[^>]+font-weight="800"[^>]*>(.*?)<\/text>/g)].map((m) => m[1] ?? "");

describe("cover titles without an orphaned last character (issue #4)", () => {
  it("moves a break instead of leaving one character on the last line", () => {
    const svg = renderCoverSvg({ title: "跨模型任务，每一步都查得清", subtitle: "本地仪表盘看 trace，失败后从断点续跑", theme: "cool" }, { width: 1080, height: 1440 });
    expect(titleLines(svg)).toEqual(["跨模型任务，", "每一步都", "查得清"]);
    expect(svg).toContain('font-size="140" font-weight="800"'); // at the size it fits, not smaller
  });

  it("keeps every title whole and orphan-free across lengths, with and without a subtitle", () => {
    const source = "跨模型任务，每一步都查得清楚明白，本地仪表盘看每一次调用的花费和结果，失败后从断点续跑不浪费";
    for (let len = 4; len <= source.length; len++) {
      for (const subtitle of [undefined, "副标题在这里"]) {
        const title = source.slice(0, len);
        const lines = titleLines(renderCoverSvg({ title, ...(subtitle ? { subtitle } : {}) }));
        expect(lines.join(""), title).toBe(title);
        const last = [...(lines.at(-1) ?? "")].filter((c) => !"，。！？、".includes(c));
        if (lines.length > 1) expect(last.length, `${title} → ${JSON.stringify(lines)}`).toBeGreaterThan(1);
      }
    }
  });

  it("never moves the author's own line break, and still cuts a title too long for the cover", () => {
    expect(titleLines(renderCoverSvg({ title: "春季新品\n到" }))).toEqual(["春季新品", "到"]);
    const long = titleLines(renderCoverSvg({ title: "很长的标题".repeat(40) }));
    expect(long.at(-1)?.endsWith("…")).toBe(true);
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

  it("fits the title and subtitle between the top row and the footer, on a wide canvas too", () => {
    const logo = coverLogo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>'));
    const texts = (svg: string) => [...svg.matchAll(/<text x="[\d.]+" y="([\d.]+)" font-size="(\d+)" font-weight="(\d+)"/g)].map((m) => ({ y: Number(m[1]), size: Number(m[2]), weight: m[3] }));
    const words = "every agent's cost at a glance budgets stop runaway runs re-run one failed step reuse the rest".split(" ");
    const latin = (n: number) => Array.from({ length: n }, (_, i) => words[i % words.length]).join(" ").slice(0, n).trim();
    const cjk = (n: number) => "每一步的花费都清清楚楚，预算会在失控之前停下运行，还能只重跑失败的那一步。".repeat(10).slice(0, n);
    for (const [width, height] of [[1080, 1440], [1080, 1080], [1200, 630]] as const) {
      for (const text of [latin, cjk]) {
        for (const [titleLen, subLen] of [[80, 120], [200, 300]] as const) {
          for (const withLogo of [false, true]) {
            const svg = renderCoverSvg({ title: text(titleLen), subtitle: text(subLen), footer: "@my-shop · 2026", kicker: "New" }, { width, height }, withLogo ? { logo } : {});
            const all = texts(svg);
            const pill = all.find((t) => t.weight === "700");
            const firstTitle = all.find((t) => t.weight === "800");
            const lastSub = all.filter((t) => t.weight === "500").at(-1);
            const footer = all.find((t) => t.weight === "600");
            const where = `${width}x${height} ${titleLen}/${subLen} logo=${withLogo}`;
            expect(lastSub && footer && lastSub.y + lastSub.size * 0.25 <= footer.y - footer.size * 0.75, where).toBe(true);
            expect(pill && firstTitle && firstTitle.y - firstTitle.size > pill.y, where).toBe(true);
          }
        }
      }
    }
  });

  it("drops characters XML cannot hold", () => {
    const svg = renderCoverSvg({ title: coverFields({ title: "bad\u0001￾chars" }).title ?? "" });
    expect(svg).toContain(">bad chars</text>");
  });
});

describe("brand accent", () => {
  it("takes hex colours only, from fields and from a model's JSON", () => {
    expect(parseHexColor("#ff2442")).toBe("#FF2442");
    expect(parseHexColor(" #f24 ")).toBe("#FF2244");
    for (const bad of ["red", "#12345", "rgb(1,2,3)", '#FFF" onload="x', "#GGGGGG", 0x123456, undefined, null]) expect(parseHexColor(bad)).toBeUndefined();
    expect(coverFields({ title: "t", accent: '#FFF" onload="alert(1)' })).toEqual({ title: "t" });
    expect(coverFields({ title: "t", Accent: "#0a0" })).toEqual({ title: "t", accent: "#00AA00" });
  });

  it("replaces the theme's accent, and the pill's text stays readable on it", () => {
    const svg = renderCoverSvg({ title: "T", kicker: "K", footer: "F", accent: "#FF2442" });
    expect(svg).not.toContain(COVER_THEMES.warm.accent);
    expect(svg.match(/fill="#FF2442"/g)?.length).toBe(5); // pill, footer dot, bar, both circles
    expect(/<rect[^>]*fill="#FF2442"\/>\n<text[^>]*fill="(#[0-9A-F]{6})"/.exec(svg)?.[1]).toBe("#FFFFFF");
    expect(coverPalette("warm", "#FFE066").accentInk).toBe("#111111");
    expect(coverPalette("mono", "#1D9BF0").accentInk).toBe("#FFFFFF");
    for (const theme of ["warm", "cool", "mint", "dark", "mono"] as const) expect(coverPalette(theme, COVER_THEMES[theme].accent).accentInk).toBe(COVER_THEMES[theme].accentInk);
    expect(coverPalette("dark", "nope")).toEqual(COVER_THEMES.dark);
  });

  it("clips everything to the canvas, so an <img> of another shape shows no circle outside it", () => {
    const svg = renderCoverSvg({ title: "T" }, { width: 800, height: 600 });
    expect(svg).toContain('<clipPath id="canvas"><rect width="800" height="600"/></clipPath>');
    expect(svg.indexOf('<g clip-path="url(#canvas)">')).toBeLessThan(svg.indexOf("<circle"));
  });
});
