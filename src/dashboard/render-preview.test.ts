import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderPreview, type RenderPreview } from "./render-preview.js";
import { startDashboard, type DashboardHandle } from "./server.js";

// The dashboard's Covers & cards page: POST /api/render draws with the workflow render templates.

const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? "");

describe("renderPreview", () => {
  it("draws a cover, or cards from the text, with the fields", () => {
    const cover = renderPreview({ template: "cover", size: "800x1000", fields: { title: "Spring", subtitle: "20% off", accent: "#1d9bf0", kicker: "" } });
    expect(cover).toMatchObject({ template: "cover", width: 800, height: 1000, notes: [] });
    expect(cover.images.map((i) => i.name)).toEqual(["cover.svg"]);
    expect(texts(cover.images[0]?.svg ?? "")).toEqual(["Spring", "20% off"]);
    expect(cover.images[0]?.svg).toContain('fill="#1D9BF0"');

    const cards = renderPreview({ template: "cards", text: Array.from({ length: 7 }, (_, i) => `- Tip ${i + 1}`).join("\n"), fields: { title: "Tips", subtitle: "ignored on cards", theme: "mint" } });
    expect(cards.images.map((i) => i.name)).toEqual(["cards-1.svg", "cards-2.svg"]);
    expect(texts(cards.images[1]?.svg ?? "")).toEqual(["2 / 2", "Tips", "Tip 5", "Tip 6", "Tip 7"]);
  });

  it("draws a logo the viewer picked (a data: URI), checked like a workflow's", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>';
    const uri = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    for (const template of ["cover", "cards"] as const) {
      const out = renderPreview({ template, fields: { title: "T" }, text: "- a\n- b", logo: uri });
      expect(out.images[0]?.svg).toContain(`<image href="${uri}"`);
    }
    expect(() => renderPreview({ template: "cover", fields: { title: "T" }, logo: "data:text/html;base64,PGI+" })).toThrow(/the logo must be a PNG or SVG image/);
    expect(() => renderPreview({ template: "cover", fields: { title: "T" }, logo: 42 })).toThrow(/logo must be a data: URI/);
  });

  it("says when a card is cut or points are left out", () => {
    const long = Array.from({ length: 200 }, (_, i) => `- point ${i}`).join("\n");
    expect(renderPreview({ template: "cards", text: long }).notes).toEqual(["110 points left out: at most 18 cards."]);
  });

  it("refuses what it cannot draw, with the reason", () => {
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
      [{ template: "cards", text: "x".repeat(100_001) }, /over 100000 characters/],
      [{ template: "cards", text: "# Only a heading\n#tags #only" }, /no points to put on cards/],
    ];
    for (const [body, message] of bad) expect(() => renderPreview(body), JSON.stringify(body).slice(0, 80)).toThrow(message);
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
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${dash.url}/api/render`, { method: "POST", headers: { "content-type": "application/json", "x-forge-token": dash.token, ...headers }, body: JSON.stringify(body) });

  it("draws on a read-only dashboard, writing nothing", async () => {
    const res = await post({ template: "cards", text: "- one\n- two", fields: { kicker: "K" } });
    expect(res.status).toBe(200);
    const data = (await res.json()) as RenderPreview;
    expect(data.images.map((i) => [i.name, texts(i.svg)])).toEqual([["cards-1.svg", ["K · 1 / 1", "one", "two"]]]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("needs the page's token and its own origin, and answers 400 with the reason", async () => {
    expect((await post({ template: "cover", fields: { title: "T" } }, { "x-forge-token": "wrong" })).status).toBe(403);
    expect((await post({ template: "cover", fields: { title: "T" } }, { origin: "http://evil.example" })).status).toBe(403);
    const bad = await post({ template: "cover", fields: {} });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "the cover needs a title" });
  });
});
