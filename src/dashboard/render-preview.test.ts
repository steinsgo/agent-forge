import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderPreview, type RenderPreview } from "./render-preview.js";
import { startDashboard, type DashboardHandle } from "./server.js";

// The dashboard's Covers & cards page: POST /api/render draws with the workflow render templates.

const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? "");

describe("renderPreview", () => {
  it("draws a cover, or cards from the text, with the fields", async () => {
    const cover = await renderPreview({ template: "cover", size: "800x1000", fields: { title: "Spring", subtitle: "20% off", accent: "#1d9bf0", kicker: "" } });
    expect(cover).toMatchObject({ template: "cover", width: 800, height: 1000, notes: [] });
    expect(cover.images.map((i) => i.name)).toEqual(["cover.svg"]);
    expect(texts(cover.images[0]?.svg ?? "")).toEqual(["Spring", "20% off"]);
    expect(cover.images[0]?.svg).toContain('fill="#1D9BF0"');

    const cards = await renderPreview({ template: "cards", text: Array.from({ length: 7 }, (_, i) => `- Tip ${i + 1}`).join("\n"), fields: { title: "Tips", subtitle: "ignored on cards", theme: "mint" } });
    expect(cards.images.map((i) => i.name)).toEqual(["cards-1.svg", "cards-2.svg"]);
    expect(texts(cards.images[1]?.svg ?? "")).toEqual(["2 / 2", "Tips", "Tip 5", "Tip 6", "Tip 7"]);
  });

  it("draws a logo the viewer picked (a data: URI), checked like a workflow's", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>';
    const uri = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    for (const template of ["cover", "cards"] as const) {
      const out = await renderPreview({ template, fields: { title: "T" }, text: "- a\n- b", logo: uri });
      expect(out.images[0]?.svg).toContain(`<image href="${uri}"`);
    }
    await expect(renderPreview({ template: "cover", fields: { title: "T" }, logo: "data:text/html;base64,PGI+" })).rejects.toThrow(/the logo must be a PNG or SVG image/);
    await expect(renderPreview({ template: "cover", fields: { title: "T" }, logo: 42 })).rejects.toThrow(/logo must be a data: URI/);
  });

  it("says when a card is cut or points are left out", async () => {
    const long = Array.from({ length: 200 }, (_, i) => `- point ${i}`).join("\n");
    expect((await renderPreview({ template: "cards", text: long })).notes).toEqual(["110 points left out: at most 18 cards."]);
    // JSON cards have a limit of their own per card.
    const crowded = JSON.stringify({ cards: [{ points: Array.from({ length: 15 }, (_, i) => `p${i}`) }] });
    expect((await renderPreview({ template: "cards", text: crowded })).notes.at(-1)).toBe("3 points left out: at most 18 cards, 12 points on a card.");
  });

  it("reads a step's JSON answer as a workflow does: its cards, its fields under the page's", async () => {
    const text = JSON.stringify({ title: "From JSON", kicker: "J", cards: [{ title: "First", points: ["a", "b"] }, { body: "- c\n- d" }] });
    const out = await renderPreview({ template: "cards", text, fields: { kicker: "Page" } });
    expect(out.images.map((i) => texts(i.svg))).toEqual([
      ["Page · 1 / 2", "First", "a", "b"], // a card's own title over the deck's
      ["Page · 2 / 2", "From JSON", "c", "d"],
    ]);
    // A model's answer in a code fence reads the same; a JSON object without cards says so.
    expect((await renderPreview({ template: "cards", text: "```json\n" + JSON.stringify({ points: ["x"] }) + "\n```" })).images).toHaveLength(1);
    await expect(renderPreview({ template: "cards", text: '{"title": "no cards"}' })).rejects.toThrow('the text is a JSON object without "cards", "points" or "body"');
    // JSON quoted inside a post is part of the post, as `forge render cards --text` reads it.
    const post = '- Configure it with {"theme": "dark", "title": "Oops"}\n- Then run it';
    const asText = await renderPreview({ template: "cards", text: post });
    const drawn = texts(asText.images[0]?.svg ?? "");
    expect(drawn.join(" ")).toContain("&quot;title&quot;: &quot;Oops&quot;}"); // escaped in the SVG
    expect(drawn).not.toContain("Oops"); // not a title taken from it
    expect(drawn.at(-1)).toBe("Then run it");
    // A run's answer as "Make cards" loaded it is read as the step would read it: a lead-in, then its JSON.
    const answer = 'Here are your cards:\n```json\n{"cards": [{"points": ["one"]}, {"points": ["two"]}]}\n```';
    expect((await renderPreview({ template: "cards", text: answer, asStep: true })).images).toHaveLength(2);
    expect((await renderPreview({ template: "cards", text: answer })).images).toHaveLength(1); // typed: the post itself
    expect((await renderPreview({ template: "cards", text: '``` json\n{"points": ["a", "b"]}\n```' })).images).toHaveLength(1);
  });

  it("stops drawing when the page no longer waits, and lets other requests in between cards", async () => {
    const text = Array.from({ length: 60 }, (_, i) => `- point ${i} `.repeat(8)).join("\n");
    let checks = 0;
    await expect(renderPreview({ template: "cards", text }, () => ++checks > 2)).rejects.toThrow("the page stopped waiting");
    expect(checks).toBe(3);
    // Each card waits for a turn of the event loop, so a timer set before drawing runs before the last card.
    let ticked = false;
    setImmediate(() => (ticked = true));
    const drawn = renderPreview({ template: "cards", text }, () => ticked);
    await expect(drawn).rejects.toThrow("the page stopped waiting");
  });

  it("refuses what it cannot draw, with the reason", async () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ template: "poster" }, /template must be "cover" or "cards"/],
      [{ template: "cover", fields: { title: "T" }, size: "10x10" }, /size must look like 1080x1440/],
      [{ template: "cover", fields: "title" }, /fields must be an object/],
      [{ template: "cover", fields: { title: 42 } }, /fields\.title must be a string/],
      [{ template: "cover", fields: { title: "x".repeat(2001) } }, /at most 2000 characters/],
      [{ template: "cover", fields: { title: "T", theme: "neon" } }, /theme must be one of/],
      [{ template: "cover", fields: { title: "T", accent: '#FFF" onload="x' } }, /brand colour must be a hex colour/],
      [{ template: "cover", fields: {} }, /the cover needs a title/],
      [{ template: "cards" }, /the cards need text/],
      [{ template: "cards", text: "x".repeat(60_001) }, /over 60000 characters/],
      [{ template: "cards", text: "# Only a heading\n#tags #only" }, /no points to put on cards/],
    ];
    for (const [body, message] of bad) await expect(renderPreview(body), JSON.stringify(body).slice(0, 80)).rejects.toThrow(message);
  });
});

describe("POST /api/render", () => {
  let dir: string;
  let dash: DashboardHandle;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-render-preview-")));
    // Read-only (no runs): the preview is a drawing, so it still works.
    dash = await startDashboard({ root: dir, port: 0 });
  });
  afterEach(async () => {
    await dash.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(`${dash.url}/api/render`, { method: "POST", headers: { "content-type": "application/json", "x-forge-token": dash.token, ...headers }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });

  it("draws on a read-only dashboard, writing nothing", async () => {
    const res = await post({ template: "cards", text: "- one\n- two", fields: { kicker: "K" } });
    expect(res.status).toBe(200);
    const data = (await res.json()) as RenderPreview;
    expect(data.images.map((i) => [i.name, texts(i.svg)])).toEqual([["cards-1.svg", ["K · 1 / 1", "one", "two"]]]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("keeps serving when a page leaves before its cards are drawn", async () => {
    const text = Array.from({ length: 400 }, (_, i) => `- 第${i}点：这是一段相当长的中文说明文字，用来把卡片排满。`).join("\n");
    const left = new AbortController();
    const pending = post({ template: "cards", text }, {}, left.signal).catch((err: unknown) => err);
    setTimeout(() => left.abort(), 5);
    expect(await pending).toBeInstanceOf(Error);
    const res = await post({ template: "cards", text: "- one" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as RenderPreview).images).toHaveLength(1);
    dash.server.closeAllConnections(); // fetch keeps a spare socket open for 4 s, which close() would wait out
  });

  it("needs the page's token and its own origin, and answers 400 with the reason", async () => {
    expect((await post({ template: "cover", fields: { title: "T" } }, { "x-forge-token": "wrong" })).status).toBe(403);
    expect((await post({ template: "cover", fields: { title: "T" } }, { origin: "http://evil.example" })).status).toBe(403);
    const bad = await post({ template: "cover", fields: {} });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "the cover needs a title" });
  });
});
