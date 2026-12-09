import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "./format.js";
import { main } from "./main.js";
import { fakeChromeEnv, pngSize } from "../orchestration/__fixtures__/fake-chrome-env.js";

// `forge render cover|cards`: the workflow render templates on their own, from flags, a text file or JSON.

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-render-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
function testIo(): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false, stdout, stderr };
}
const forge = async (args: string[], code = 0) => {
  const io = testIo();
  expect(await main(args, io)).toBe(code);
  return io;
};
const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1] ?? "");

describe("forge render --png", () => {
  const withEnv = async (args: string[], env: Record<string, string>, code = 0) => {
    const io = { ...testIo(), env };
    expect(await main(args, io)).toBe(code);
    return io;
  };
  it("writes a PNG of each image next to its SVG, at the image's size", async () => {
    const io = await withEnv(["render", "cover", "--title", "Spring", "--size", "800x1000", "--png"], fakeChromeEnv());
    expect(io.stdout).toEqual(["cover (800×1000), SVG and PNG:", `  ${join(dir, "cover.svg")}`, `  ${join(dir, "cover.png")}`]);
    expect(pngSize(await readFile(join(dir, "cover.png")))).toEqual([800, 1000]);
    await writeFile(join(dir, "post.md"), "- one\n- two\n- three\n- four\n- five\n- six\n- seven");
    const cards = JSON.parse((await withEnv(["render", "cards", "--text", "post.md", "--png", "--json"], fakeChromeEnv())).stdout.join("\n")) as { files: string[] };
    expect(cards.files.map((f) => f.slice(dir.length + 1))).toEqual(["cards-1.svg", "cards-2.svg", "cards-1.png", "cards-2.png"]);
    // Fewer cards drawn again with --force, without --png: the PNGs past the new count go with their SVGs (R25).
    await writeFile(join(dir, "one.md"), "- just one point");
    const fewer = await withEnv(["render", "cards", "--text", "one.md", "--force"], fakeChromeEnv());
    expect((await readdir(dir)).filter((f) => f.startsWith("cards-")).sort()).toEqual(["cards-1.png", "cards-1.svg"]);
    expect(fewer.stderr.join("\n")).toContain("removed cards-2.svg, cards-2.png");
    // A card PNG of your own with no SVG beside it stays (R26), with --png too (R27).
    await writeFile(join(dir, "cards-7.png"), "mine");
    await withEnv(["render", "cards", "--text", "one.md", "--force"], fakeChromeEnv());
    expect(await readFile(join(dir, "cards-7.png"), "utf8")).toBe("mine");
    await withEnv(["render", "cards", "--text", "one.md", "--force", "--png"], fakeChromeEnv());
    expect(await readFile(join(dir, "cards-7.png"), "utf8")).toBe("mine");
    // …and it does not stop a drawing without --force either (R28): only what would be written over does.
    await rm(join(dir, "cards-1.svg"));
    await rm(join(dir, "cards-1.png"));
    await withEnv(["render", "cards", "--text", "one.md", "--png"], fakeChromeEnv());
    expect(await readFile(join(dir, "cards-7.png"), "utf8")).toBe("mine");
    // Drawn again without --png: the PNG left from before is not this drawing.
    const again = await withEnv(["render", "cover", "--title", "Autumn", "--force"], fakeChromeEnv());
    expect(again.stderr).toEqual(["note: cover.png is from an earlier drawing, not this one (--png draws it again)"]);
    // A drawing that fails leaves the folder as it was; no browser at all is said before anything is drawn.
    const failed = await withEnv(["render", "cover", "--title", "Winter", "--force", "--png"], fakeChromeEnv({ FAKE_CHROME_MODE: "fail" }), 1);
    expect(failed.stderr.join("\n")).toContain("the browser drew no PNG");
    expect(await readFile(join(dir, "cover.svg"), "utf8")).toContain("Autumn");
    if (process.platform === "linux") {
      const none = await withEnv(["render", "cover", "--title", "Winter", "--force", "--png"], { PATH: "" }, 1);
      expect(none.stderr.join("\n")).toContain("--png draws with Chrome, Chromium or Edge, and none was found");
    }
  });
});

describe("forge render", () => {
  it("draws a cover from flags into the current folder", async () => {
    const io = await forge(["render", "cover", "--title", "春季新品", "--kicker", "新品", "--accent", "#1d9bf0", "--size", "800x1000"]);
    expect(io.stdout).toEqual(["cover (800×1000):", `  ${join(dir, "cover.svg")}`]);
    const svg = await readFile(join(dir, "cover.svg"), "utf8");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="800" height="1000"/);
    expect(texts(svg)).toEqual(["新品", "春季新品"]);
    expect(svg).toContain('fill="#1D9BF0"');
  });

  it("draws numbered cards from a text file, with --title on each, and reports them as JSON", async () => {
    await writeFile(join(dir, "post.md"), ["# Five tips", "", ...Array.from({ length: 7 }, (_, i) => `- Tip ${i + 1}`), "", "#tips #forge"].join("\n"));
    const io = await forge(["render", "cards", "--text", "post.md", "--title", "Tips", "--out", "out", "--json"]);
    const res = JSON.parse(io.stdout.join("\n")) as { template: string; files: string[]; notes: string[] };
    expect(res).toMatchObject({ template: "cards", files: [join(dir, "out", "cards-1.svg"), join(dir, "out", "cards-2.svg")], notes: [] });
    expect(texts(await readFile(join(dir, "out", "cards-2.svg"), "utf8"))).toEqual(["2 / 2", "Tips", "Tip 5", "Tip 6", "Tip 7"]);
  });

  it("takes a step's JSON answer as --spec, the flags over its fields", async () => {
    await writeFile(join(dir, "spec.json"), 'Sure:\n```json\n{"title": "From JSON", "kicker": "K", "cards": [{"points": ["one"]}, {"title": "Own", "points": ["two"]}]}\n```');
    await forge(["render", "cards", "--spec", "spec.json", "--kicker", "Flag"]);
    expect(texts(await readFile(join(dir, "cards-1.svg"), "utf8"))).toEqual(["Flag · 1 / 2", "From JSON", "one"]);
    expect(texts(await readFile(join(dir, "cards-2.svg"), "utf8"))).toEqual(["Flag · 2 / 2", "Own", "two"]);
    await writeFile(join(dir, "cover.json"), '{"title": "Spec title", "subtitle": "Spec sub"}');
    await forge(["render", "cover", "--spec", "cover.json", "--out", "c"]);
    expect(texts(await readFile(join(dir, "c", "cover.svg"), "utf8"))).toEqual(["Spec title", "Spec sub"]);
  });

  it("draws a --logo file on the cover and the cards, and refuses one that is not a small PNG or SVG", async () => {
    await writeFile(join(dir, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>');
    await writeFile(join(dir, "post.md"), "- a\n- b");
    await forge(["render", "cover", "--title", "T", "--logo", "logo.svg"]);
    await forge(["render", "cards", "--text", "post.md", "--logo", "logo.svg"]);
    for (const f of ["cover.svg", "cards-1.svg"]) expect(await readFile(join(dir, f), "utf8")).toContain('<image href="data:image/svg+xml;base64,');
    await writeFile(join(dir, "logo.gif"), "GIF89a");
    expect((await forge(["render", "cover", "--title", "T", "--logo", "logo.gif", "--out", "x"], 1)).stderr.join("\n")).toMatch(/--logo logo\.gif is not a PNG or SVG image/);
    expect((await forge(["render", "cover", "--title", "T", "--logo", "nope.png", "--out", "x"], 1)).stderr.join("\n")).toMatch(/--logo: no such file: nope\.png/);
    await writeFile(join(dir, "big.svg"), `<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(300 * 1024)}</svg>`);
    expect((await forge(["render", "cover", "--title", "T", "--logo", "big.svg", "--out", "x"], 1)).stderr.join("\n")).toMatch(/larger than 256 KB/);
    await rm(join(dir, "logo.svg"));
    await rm(join(dir, "logo.gif"));
    await rm(join(dir, "big.svg"));
    await rm(join(dir, "post.md"));
    await rm(join(dir, "cover.svg"));
    await rm(join(dir, "cards-1.svg"));
  });

  it("replaces nothing without --force, and says what is cut or left out", async () => {
    await writeFile(join(dir, "cover.svg"), "mine");
    const refused = await forge(["render", "cover", "--title", "T"], 1);
    expect(refused.stderr.join("\n")).toMatch(/cover\.svg already exists in .* \(--force replaces it\)/);
    expect(await readFile(join(dir, "cover.svg"), "utf8")).toBe("mine");
    await forge(["render", "cover", "--title", "T", "--force"]);
    expect(await readFile(join(dir, "cover.svg"), "utf8")).toContain("<svg");
    // A symlink there is replaced, never written through.
    await writeFile(join(dir, "victim.txt"), "precious");
    await rm(join(dir, "cover.svg"));
    await symlink(join(dir, "victim.txt"), join(dir, "cover.svg"));
    await forge(["render", "cover", "--title", "T", "--force"]);
    expect(await readFile(join(dir, "victim.txt"), "utf8")).toBe("precious");
    expect((await lstat(join(dir, "cover.svg"))).isFile()).toBe(true);
    await rm(join(dir, "victim.txt"));

    // Cards: a broken link where a card goes is taken too; --force leaves exactly this drawing's cards.
    await symlink(join(dir, "nowhere.svg"), join(dir, "cards-1.svg"));
    await writeFile(join(dir, "few.md"), "- one\n- two");
    const linked = await forge(["render", "cards", "--text", "few.md"], 1);
    expect(linked.stderr.join("\n")).toMatch(/cards-1\.svg already exists in .* \(--force replaces it\)/);
    await writeFile(join(dir, "many.md"), Array.from({ length: 12 }, (_, i) => `- point ${i}`).join("\n"));
    await forge(["render", "cards", "--text", "many.md", "--force"]);
    expect((await readdir(dir)).filter((n) => n.startsWith("cards-")).sort()).toEqual(["cards-1.svg", "cards-2.svg", "cards-3.svg"]);
    await writeFile(join(dir, "cards-9.svg"), "an old card");
    const fewer = await forge(["render", "cards", "--text", "few.md", "--force"]);
    expect(fewer.stderr).toEqual(["note: removed cards-2.svg, cards-3.svg, cards-9.svg: left from an earlier drawing with more cards"]);
    expect((await readdir(dir)).filter((n) => n.startsWith("cards-"))).toEqual(["cards-1.svg"]);
    // A folder where a card goes: said before any card is written.
    await mkdir(join(dir, "cards-2.svg"));
    const folder = await forge(["render", "cards", "--text", "many.md", "--force"], 1);
    expect(folder.stderr.join("\n")).toMatch(/cards-2\.svg in .* is a folder: move it, or draw into another --out/);
    expect(await readFile(join(dir, "cards-1.svg"), "utf8")).toContain("<svg"); // the earlier drawing's, untouched
    expect((await readdir(dir)).filter((n) => n.startsWith("cards-")).sort()).toEqual(["cards-1.svg", "cards-2.svg"]);
    await rm(join(dir, "cards-2.svg"), { recursive: true });
    for (const f of ["cards-1.svg", "few.md", "many.md"]) await rm(join(dir, f));

    const long = Array.from({ length: 6 }, (_, i) => `Point ${i}: ${"a long explanation that keeps going ".repeat(12)}`);
    await writeFile(join(dir, "cards.json"), JSON.stringify({ cards: [{ points: long }] }));
    const cut = await forge(["render", "cards", "--spec", "cards.json", "--out", "cut"]);
    expect(cut.stderr).toEqual(['note: card 1 cut to fit ("…"): fewer or shorter points per card would fit']);
  });

  it("says what is missing or wrong", async () => {
    await writeFile(join(dir, "empty.md"), "## heading only\n");
    await writeFile(join(dir, "cover.json"), '{"title": "only a cover"}');
    const cases: [string[], RegExp][] = [
      [["render"], /say what to draw: forge render cover … or forge render cards …/],
      [["render", "poster"], /say what to draw/],
      [["render", "cover"], /the cover needs --title/],
      [["render", "cover", "--title", "T", "--text", "empty.md"], /--text is for cards/],
      [["render", "cards"], /cards need --text <file> .* or --spec <file>/],
      [["render", "cards", "--text", "empty.md"], /the --text file has no text/],
      [["render", "cards", "--spec", "cover.json"], /the --spec file is a JSON object without "cards", "points" or "body"/],
      [["render", "cards", "--text", "empty.md", "--spec", "cover.json"], /not both/],
      [["render", "cards", "--text", "missing.md"], /--text: no such file: missing\.md/],
      [["render", "cards", "--text", "empty.md", "--subtitle", "s"], /--subtitle is for covers/],
      [["render", "cover", "--title", "T", "--theme", "neon"], /--theme must be one of/],
      [["render", "cover", "--title", "T", "--accent", "red"], /--accent must be a hex colour/],
      [["render", "cover", "--title", "T", "--size", "10x10"], /--size must look like 1080x1440/],
      [["render", "cover", "extra"], /unexpected argument "extra"/],
    ];
    for (const [args, message] of cases) {
      const io = await forge(args, 1);
      expect(io.stderr.join("\n"), args.join(" ")).toMatch(message);
    }
    expect(await readdir(dir)).toEqual(["cover.json", "empty.md"]);
  });
});
