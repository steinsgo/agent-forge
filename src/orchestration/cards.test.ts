import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent, type AgentSpec } from "../agents/index.js";
import { EventBus } from "../core/events.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { fileArtifactStore } from "./artifacts.js";
import { CARDS_MAX, cardsFromJson, JSON_POINTS_MAX, packCards, planCards, pointsFromText, renderCardSvg } from "./cards.js";
import { buildWorkflow, parseWorkflowFile } from "./workflow-file.js";

// Text cards: the numbered images after the cover of an image-and-text post, made from a step's text.

const SIZE = { width: 1080, height: 1440 };
const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? "");

describe("pointsFromText", () => {
  it("takes bullet and numbered lines, dropping headings, rules, fences and emphasis", () => {
    const text = [
      "# Why agent-forge",
      "Intro line that is not a point.",
      "- **Costs** per agent, at a glance",
      "* Budgets stop runaway runs",
      "• Re-run one failed step",
      "1. Final outputs in one click",
      "2) Local only",
      "① 中文编号也算",
      "---",
      "```",
      "- not a point inside a fence",
      "```",
    ].join("\n");
    expect(pointsFromText(text)).toEqual(["Costs per agent, at a glance", "Budgets stop runaway runs", "Re-run one failed step", "Final outputs in one click", "Local only", "中文编号也算"]);
  });

  it("keeps the indented lines under a bullet: a wrapped line, or the explanation under a bold title", () => {
    const reasons = ["Three reasons to upgrade:", "", "1. **Faster builds**", "   Builds are now three times faster.", "2. **Smaller bundles**", "   Tree shaking removes dead code.", "", "Try it today."].join("\n");
    expect(pointsFromText(reasons)).toEqual(["Faster builds: Builds are now three times faster.", "Smaller bundles: Tree shaking removes dead code."]);
    expect(pointsFromText("- The first point is long enough that the writer\n  wrapped it onto a second line\n- The second point")).toEqual(["The first point is long enough that the writer wrapped it onto a second line", "The second point"]);
    expect(pointsFromText("- **更快的构建**\n  构建速度提升三倍\n- 第二点很长，写到\n  第二行")).toEqual(["更快的构建：构建速度提升三倍", "第二点很长，写到第二行"]);
    // A title written with its colon keeps one, in its script; a wrapped line keeps the colon it ends with.
    expect(pointsFromText("- **更快的构建：**\n  构建速度提升三倍\n- **Faster:**\n  three times\n- 步骤：\n  先安装\n- Steps:\n  install first")).toEqual([
      "更快的构建：构建速度提升三倍",
      "Faster: three times",
      "步骤：先安装",
      "Steps: install first",
    ]);
    // The title's script decides, not its last character; a title that ends a sentence needs no colon.
    expect(pointsFromText("- **支持 MCP**\n  一行配置即可接入\n- **更快！**\n  三倍\n- **Faster!**\n  three times")).toEqual(["支持 MCP：一行配置即可接入", "更快！三倍", "Faster! three times"]);
    // The explanation's first letter decides: English after a title with a CJK word in it keeps ": ".
    expect(pointsFromText("- **Works with 日本語 posts**\n  Covers and cards\n- **部署**\n  3 分钟完成\n- **速度**\n  42")).toEqual(["Works with 日本語 posts: Covers and cards", "部署：3 分钟完成", "速度：42"]);
    // A post's lines are statements of their own: a line that is not indented never joins the bullet above.
    expect(pointsFromText("✅ 每个 agent 花了多少钱\n✅ 预算超了自动停\n本地运行，不上传任何数据。")).toEqual(["每个 agent 花了多少钱", "预算超了自动停"]);
  });

  it("reads the emoji posts use as bullets, and skips hashtag lines and markers that are not bullets", () => {
    const post = ["🔥 跑 agent 最怕什么？", "", "✅每个 agent 花了多少，一眼看清", "✅ 设好预算，超了自动停", "1️⃣ 第一", "👉 多个 agent 协作", "", "#AI工具 #开发者 #开源"].join("\n");
    expect(pointsFromText(post)).toEqual(["每个 agent 花了多少，一眼看清", "设好预算，超了自动停", "第一", "多个 agent 协作"]);
    expect(pointsFromText("1.5 GB is the limit.\n*emphasis* first\n\n#1 priority: speed")).toEqual(["1.5 GB is the limit. *emphasis* first", "#1 priority: speed"]);
  });

  it("falls back to paragraphs, and splits a single paragraph into sentences", () => {
    expect(pointsFromText("First paragraph\ncontinues here.\n\nSecond one.")).toEqual(["First paragraph continues here.", "Second one."]);
    expect(pointsFromText("每个 agent 花了多少钱一眼看清。预算超了自动停！本地运行？")).toEqual(["每个 agent 花了多少钱一眼看清。", "预算超了自动停！", "本地运行？"]);
    expect(pointsFromText("Version 1.5 is out. It is faster.")).toEqual(["Version 1.5 is out.", "It is faster."]);
    expect(pointsFromText("  \n\n ")).toEqual([]);
  });

  it("cleans text like the cover does: control characters become spaces, bidi overrides go", () => {
    expect(pointsFromText("- a\u202Eb\u0007c\n- d")).toEqual(["ab c", "d"]);
    expect(pointsFromText("他说：“好。”然后走了。最后一句")).toEqual(["他说：“好。”", "然后走了。", "最后一句"]);
  });
});

describe("cardsFromJson", () => {
  it("reads a cards list, a single card, and body text", () => {
    expect(cardsFromJson({ cards: [{ title: "One", points: ["a", 2, "b"] }, { body: "- c\n- d" }, { title: "empty", points: [] }] })).toEqual({
      cards: [{ title: "One", points: ["a", "b"] }, { points: ["c", "d"] }],
      dropped: 0,
    });
    expect(cardsFromJson({ title: "Solo", points: ["x"] })).toEqual({ cards: [{ title: "Solo", points: ["x"] }], dropped: 0 });
    expect(cardsFromJson({ title: "no points" })).toBeUndefined();
    expect(cardsFromJson({ cards: "nope" })).toBeUndefined();
  });

  it("keeps at most CARDS_MAX cards of JSON_POINTS_MAX points, and counts the points left out", () => {
    const many = Array.from({ length: CARDS_MAX + 5 }, (_, i) => ({ points: [`p${i}`, `q${i}`] }));
    expect(cardsFromJson({ cards: many })).toMatchObject({ dropped: 10 });
    expect(cardsFromJson({ cards: many })?.cards).toHaveLength(CARDS_MAX);
    // Cards past the last are counted as they would have been read: a body's points, cleaned points.
    const past = [...many.slice(0, CARDS_MAX), { body: "- a\n- b\n- c" }, { points: ["x", " ", 7] }, "not a card"];
    expect(cardsFromJson({ cards: past })?.dropped).toBe(4);
    const crowded = cardsFromJson({ points: Array.from({ length: 40 }, (_, i) => `point ${i}`) });
    expect(crowded?.cards[0]?.points).toHaveLength(JSON_POINTS_MAX);
    expect(crowded?.dropped).toBe(40 - JSON_POINTS_MAX);
  });

  it("lays out a long post it has not seen before in bounded time (segmenting was redone on each fitting pass)", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const cjk = (n: number) => Array.from({ length: n }, () => String.fromCodePoint(0x4e00 + Math.floor(rnd() * 20000))).join("");
    const text = Array.from({ length: 8 }, () => `- ${cjk(330)}`).join("\n");
    const started = performance.now();
    const plan = planCards({ from: { node: "post", text } });
    expect(performance.now() - started).toBeLessThan(1500); // measured: ~55 ms (2.9 s before)
    expect(plan.cards.length).toBeGreaterThan(1);
  });

  it("draws a card crowded by a model in bounded time (it used to take a minute and block the process)", () => {
    const sentence = "This is a fairly ordinary sentence about the launch of the product and why it matters to teams. ".repeat(3);
    const started = performance.now();
    const plan = planCards({ from: { node: "pick", text: JSON.stringify({ cards: [{ title: "Launch", points: Array.from({ length: 300 }, () => sentence) }] }) } });
    expect(performance.now() - started).toBeLessThan(3000); // measured: ~0.3 s (59 s before)
    expect(plan.cards).toHaveLength(1);
    expect(plan.cards[0]?.cut).toBe(true);
    expect(plan.dropped).toBe(300 - JSON_POINTS_MAX);
  });
});

describe("packCards", () => {
  it("spreads short points evenly, at most five a card", () => {
    const six = ["one", "two", "three", "four", "five", "six"];
    expect(packCards(six).cards.map((c) => c.points.length)).toEqual([3, 3]);
    expect(packCards(["a", "b"]).cards.map((c) => c.points)).toEqual([["a", "b"]]);
    expect(packCards(Array.from({ length: 11 }, (_, i) => `point ${i}`)).cards.every((c) => c.points.length <= 5)).toBe(true);
  });

  it("splits a point too long for one card at its sentences, in order", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} explains one more detail of the feature in plain words.`).join(" ");
    const { cards } = packCards([long, "tail"], {}, SIZE);
    expect(cards.length).toBeGreaterThan(1);
    const flat = cards.flatMap((c) => c.points);
    expect(flat[0]).toMatch(/^Sentence number 0 /);
    expect(flat.at(-1)).toBe("tail");
    for (const card of cards) expect(renderCardSvg(card, { index: 1, count: cards.length }, {}, SIZE).cut).toBe(false);
  });

  it("leaves out what does not fit in CARDS_MAX cards and says how much", () => {
    const points = Array.from({ length: CARDS_MAX * 5 + 7 }, (_, i) => `p${i}`);
    const { cards, dropped } = packCards(points);
    expect(cards).toHaveLength(CARDS_MAX);
    expect(dropped).toBe(points.length - cards.reduce((a, c) => a + c.points.length, 0));
    expect(dropped).toBe(7);
    expect(cards.flatMap((c) => c.points)).toEqual(points.slice(0, CARDS_MAX * 5));
  });

  it("stops measuring once the cards are full, so a huge text stays quick", () => {
    const started = performance.now();
    const { cards, dropped } = packCards(Array.from({ length: 50_000 }, (_, i) => `point number ${i}`));
    expect(cards).toHaveLength(CARDS_MAX);
    expect(dropped).toBe(50_000 - cards.reduce((a, c) => a + c.points.length, 0));
    expect(performance.now() - started).toBeLessThan(2000); // measured: ~0.1 s; every point measured took seconds
  });
});

describe("renderCardSvg", () => {
  it("draws an SVG of exactly the size, with the page pill, title, points and footer escaped", () => {
    const { svg, cut } = renderCardSvg({ points: ["<b>bold</b> & co", "second"] }, { index: 2, count: 5 }, { title: 'Tips "here"', kicker: "开源", footer: "example.com", theme: "dark" }, { width: 900, height: 1200 });
    expect(cut).toBe(false);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="900" height="1200" viewBox="0 0 900 1200">/);
    expect(texts(svg)).toEqual(["开源 · 2 / 5", "Tips &quot;here&quot;", "&lt;b&gt;bold&lt;/b&gt; &amp; co", "second", "example.com"]);
    expect(svg).not.toContain("<b>");
    expect(svg).toContain('clip-path="url(#card)"');
  });

  it("uses the card's own title over the default, and none when neither is set", () => {
    expect(texts(renderCardSvg({ title: "Own", points: ["x"] }, { index: 1, count: 1 }, { title: "Default" }).svg)).toContain("Own");
    expect(texts(renderCardSvg({ points: ["x"] }, { index: 1, count: 1 }).svg)).toEqual(["1 / 1", "x"]);
  });

  it("cuts an overfull card with an ellipsis instead of drawing past the bottom", () => {
    const points = Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 点：${"很长的一段说明文字，用来测试卡片放不下时的处理。".repeat(4)}`);
    const { svg, cut } = renderCardSvg({ title: "放不下", points }, { index: 1, count: 1 }, { footer: "f" }, SIZE);
    expect(cut).toBe(true);
    const lines = texts(svg);
    expect(lines.some((t) => t.endsWith("…"))).toBe(true);
    const ys = [...svg.matchAll(/<text[^>]* y="([\d.]+)" font-size="(\d+)" font-weight="500"/g)].map((m) => Number(m[1]));
    const footerY = Number(/<text[^>]* y="([\d.]+)"[^>]*font-weight="600"/.exec(svg)?.[1]);
    expect(Math.max(...ys)).toBeLessThan(footerY);
  });
});

describe("planCards", () => {
  it("prefers body text, then the dependency's JSON cards, then its text", () => {
    const body = planCards({ body: "- a\n- b", from: { node: "draft", text: '{"cards":[{"points":["json"]}]}' } });
    expect(body.cards).toHaveLength(1);
    expect(texts(body.cards[0]?.svg ?? "")).toEqual(["1 / 1", "a", "b"]);

    const json = planCards({ from: { node: "draft", text: 'Here you go:\n```json\n{"title":"T","kicker":"K","theme":"mint","cards":[{"points":["x"]},{"title":"Two","points":["y"]}]}\n```' } });
    expect(json.fields).toEqual({ title: "T", kicker: "K", theme: "mint" });
    expect(json.cards.map((c) => texts(c.svg))).toEqual([
      ["K · 1 / 2", "T", "x"],
      ["K · 2 / 2", "Two", "y"],
    ]);

    const text = planCards({ from: { node: "draft", text: "- one\n- two\n- three" }, fields: { kicker: "Guide", theme: "nope" } });
    expect(text.fields).toEqual({ kicker: "Guide" });
    expect(texts(text.cards[0]?.svg ?? "")).toEqual(["Guide · 1 / 1", "one", "two", "three"]);
  });

  it("draws a brand accent from the fields or the JSON, and ignores one that is not a hex colour", () => {
    const plan = planCards({ body: "- a\n- b", fields: { accent: "#123" } });
    expect(plan.fields.accent).toBe("#112233");
    expect(plan.cards[0]?.svg).toContain('fill="#112233"');
    expect(planCards({ from: { node: "d", text: '{"accent":"url(#x)","points":["p"]}' } }).fields.accent).toBeUndefined();
  });

  it("lets the field templates override the JSON's fields", () => {
    const plan = planCards({ from: { node: "spec", text: '{"title":"From JSON","footer":"json.example","points":["p"]}' }, fields: { title: "From fields" } });
    expect(plan.fields).toEqual({ title: "From fields", footer: "json.example" });
  });

  it("says what is missing", () => {
    expect(() => planCards({ from: { node: "spec", text: '{"title":"only a cover"}' } })).toThrow(/node spec's output is a JSON object without "cards", "points" or "body"/);
    expect(() => planCards({ from: { node: "draft", text: "## Only a heading\n---" } })).toThrow(/node draft's output has no text to put on cards/);
    expect(() => planCards({ body: "   " })).toThrow(/fields\.body is empty/);
  });
});

describe("workflow render steps with template: cards", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-cards-")));
    await mkdir(join(dir, ".forge"), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const POST = `
name: post
nodes:
  - { id: draft, agent: copywriter }
  - id: cards
    deps: [draft]
    render: { template: cards, from: draft, fields: { title: "{{task}}", kicker: "Guide", footer: example.com }, size: 900x1200 }
outputs:
  - { node: draft, label: Post }
  - { node: cards, type: image, label: Cards }
`;
  const run = (yaml: string, reply: string) => {
    const bus = new EventBus();
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(() => reply), bus });
    const artifacts = fileArtifactStore({ root: dir, forgeDir: join(dir, ".forge") });
    const agent = (name: string): AgentSpec => defineAgent({ name, instructions: `You are ${name}.` });
    return buildWorkflow(parseWorkflowFile(yaml), agent).run(runtime, "Five tips", { artifacts });
  };

  it("save one numbered SVG per card as the step's images", async () => {
    const r = await run(POST, Array.from({ length: 7 }, (_, i) => `- Tip number ${i + 1}`).join("\n"));
    expect(r.status).toBe("ok");
    const images = r.outputs?.find((o) => o.label === "Cards")?.artifacts ?? [];
    expect(images.map((a) => [a.path.split("/")[1], a.mime, a.width, a.height])).toEqual([
      ["cards-1.svg", "image/svg+xml", 900, 1200],
      ["cards-2.svg", "image/svg+xml", 900, 1200],
    ]);
    expect(r.nodes["cards"]?.output).toMatch(/^2 cards \(900×1200: Five tips\): \.forge\/artifacts\/[^ ]+\/cards-1\.svg, \.forge\/artifacts\/[^ ]+\/cards-2\.svg$/);
    const first = await readFile(join(dir, ".forge", "artifacts", images[0]?.path ?? ""), "utf8");
    expect(texts(first)).toEqual(["Guide · 1 / 2", "Five tips", "Tip number 1", "Tip number 2", "Tip number 3", "Tip number 4", "example.com"]);
  });

  it("stop between cards when the run is stopped, as an aborted step", async () => {
    const ctrl = new AbortController();
    const bus = new EventBus();
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(() => Array.from({ length: 30 }, (_, i) => `- Tip ${i + 1}`).join("\n")), bus });
    const store = fileArtifactStore({ root: dir, forgeDir: join(dir, ".forge") });
    let saved = 0;
    const artifacts = { ...store, save: async (...a: Parameters<typeof store.save>) => {
      saved++;
      ctrl.abort(new Error("stopped from the dashboard"));
      return store.save(...a);
    } };
    const agent = (name: string): AgentSpec => defineAgent({ name, instructions: `You are ${name}.` });
    const r = await buildWorkflow(parseWorkflowFile(POST), agent).run(runtime, "Tips", { artifacts, signal: ctrl.signal });
    expect(saved).toBe(1);
    expect(r.nodes["cards"]).toMatchObject({ status: "error", errorCode: "aborted", error: "stopped after 1 of 6 cards" });
    expect(r.stopped).toBe(true);
  });

  it("fail the step with the reason when the dependency wrote nothing usable", async () => {
    const r = await run(POST, "## Heading only");
    expect(r.status).toBe("error");
    expect(r.nodes["cards"]?.error).toMatch(/node draft's output has no text to put on cards/);
  });

  it("are checked when the file is read", () => {
    const base = (render: string) => `name: x\nnodes:\n  - { id: draft, agent: a }\n  - { id: c, deps: [draft], render: ${render} }\n`;
    expect(parseWorkflowFile(base("{ template: cards, fields: { body: '{{draft}}' } }")).nodes[1]?.render).toEqual({ template: "cards", fields: { body: "{{draft}}" } });
    expect(() => parseWorkflowFile(base("{ template: cards }"))).toThrow(/needs text for the cards: from .* or fields\.body/);
    expect(() => parseWorkflowFile(base("{ template: cards, from: draft, fields: { subtitle: s } }"))).toThrow(/unknown field "subtitle" for cards \(title, kicker, footer, theme, accent, logo, body\)/);
    expect(() => parseWorkflowFile(base("{ template: cover, from: draft, fields: { body: b } }"))).toThrow(/unknown field "body" for cover/);
    expect(() => parseWorkflowFile(base("{ template: slides, from: draft }"))).toThrow(/template must be "cover" .* or "cards"/);
    expect(() => parseWorkflowFile(base("{ template: cards, from: draft, fields: { theme: neon } }"))).toThrow(/theme must be one of/);
    expect(parseWorkflowFile(base('{ template: cards, from: draft, fields: { accent: "#FF2442" } }')).nodes[1]?.render?.fields).toEqual({ accent: "#FF2442" });
    expect(() => parseWorkflowFile(base("{ template: cover, from: draft, fields: { accent: red } }"))).toThrow(/accent must be a hex colour such as "#FF2442"/);
    const unquoted = "name: x\nnodes:\n  - { id: draft, agent: a }\n  - id: c\n    deps: [draft]\n    render:\n      template: cover\n      from: draft\n      fields:\n        accent: #FF2442\n";
    expect(() => parseWorkflowFile(unquoted)).toThrow(/quote the colour/);
  });
});
