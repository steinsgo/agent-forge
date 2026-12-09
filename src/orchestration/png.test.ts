import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_CHROME, fakeChromeEnv, pngSize } from "./__fixtures__/fake-chrome-env.js";
import { cropPngRows, findBrowser, pngDrawer, requirePngDrawer, svgSize } from "./png.js";

// --png: SVG images drawn as PNG by a headless Chrome, Chromium or Edge — here a stand-in script.

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-png-test-")));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><script>alert(1)</script><rect width="600" height="800"/></svg>';

describe("findBrowser", () => {
  it("takes FORGE_CHROME_BIN (a path or a name on PATH) with FORGE_CHROME_ARGS, and refuses one that runs nothing", async () => {
    expect(await findBrowser(fakeChromeEnv())).toEqual({ bin: process.execPath, args: [FAKE_CHROME] });
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "my-chrome"), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, "my-chrome"), 0o755);
    if (process.platform !== "win32") expect(await findBrowser({ PATH: bin, FORGE_CHROME_BIN: "my-chrome" })).toEqual({ bin: join(bin, "my-chrome"), args: [] });
    await expect(findBrowser({ PATH: bin, FORGE_CHROME_BIN: join(dir, "nope") })).rejects.toThrow(`FORGE_CHROME_BIN: ${join(dir, "nope")} is not a program forge can run`);
    await expect(findBrowser({ PATH: bin, FORGE_CHROME_BIN: "not-on-path" })).rejects.toThrow("FORGE_CHROME_BIN: not-on-path is not a program forge can run");
  });

  it.skipIf(process.platform === "win32")("looks for Chrome, Chromium or Edge on PATH; a file that cannot run is passed over", async () => {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "google-chrome"), "not executable");
    await writeFile(join(bin, "chromium"), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, "chromium"), 0o755);
    expect(await findBrowser({ PATH: bin })).toEqual({ bin: join(bin, "chromium"), args: [] });
  });

  it.skipIf(process.platform !== "linux")("finds none on an empty PATH, and --png then says how to get one", async () => {
    expect(await findBrowser({ PATH: "" })).toBeUndefined();
    await expect(requirePngDrawer({ PATH: "" })).rejects.toThrow("--png draws with Chrome, Chromium or Edge, and none was found: install one, or set FORGE_CHROME_BIN to its path");
  });
});

describe("pngDrawer", () => {
  it("draws the SVG through an <img> at its size, headless, with a throwaway profile and no keys in its environment", async () => {
    const log = join(dir, "log.jsonl");
    const env = fakeChromeEnv({ FAKE_CHROME_LOG: log, ANTHROPIC_API_KEY: "sk-ant-test" });
    const png = await pngDrawer((await findBrowser(env))!, env).draw(SVG, 600, 800);
    expect(pngSize(png)).toEqual([600, 800]);
    const [run] = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; secret: boolean });
    expect(run?.secret).toBe(false);
    expect(run?.args).toEqual(expect.arrayContaining(["--headless=new", "--window-size=600,800", "--force-device-scale-factor=1", "--disable-extensions"]));
    expect(run?.args.some((a) => a.startsWith("--user-data-dir=") && a.includes("forge-png-"))).toBe(true);
    // As root Chrome starts only without its sandbox (containers); otherwise the sandbox stays on.
    expect(run?.args.includes("--no-sandbox")).toBe(process.getuid?.() === 0);
  });

  it("draws a short image in a taller window and cuts it to its height (R25)", async () => {
    const log = join(dir, "log.jsonl");
    const env = fakeChromeEnv({ FAKE_CHROME_LOG: log });
    const png = await pngDrawer((await findBrowser(env))!, env).draw(SVG, 600, 120);
    expect(pngSize(png)).toEqual([600, 120]);
    const [run] = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[] });
    expect(run?.args).toContain("--window-size=600,300");
    expect(cropPngRows(new Uint8Array([1, 2, 3]), 10)).toBeUndefined();
  });

  it("says why when the browser draws nothing, and stops one that hangs", async () => {
    const env = (mode: string) => fakeChromeEnv({ FAKE_CHROME_MODE: mode });
    await expect(pngDrawer((await findBrowser(env("fail")))!, env("fail")).draw(SVG, 600, 800)).rejects.toThrow("the browser drew no PNG: fake chrome: cannot open display");
    await expect(pngDrawer((await findBrowser(env("nothing")))!, env("nothing")).draw(SVG, 600, 800)).rejects.toThrow(/^the browser drew no PNG$/);
    const started = Date.now();
    await expect(pngDrawer((await findBrowser(env("hang")))!, env("hang"), { timeoutMs: 800 }).draw(SVG, 600, 800)).rejects.toThrow("the browser took longer than 1 s to draw it");
    expect(Date.now() - started).toBeLessThan(5000);
    await expect(pngDrawer({ bin: process.execPath, args: [FAKE_CHROME] }, {}).draw(SVG, 0, 800)).rejects.toThrow("cannot draw 0×800");
    await expect(pngDrawer({ bin: join(dir, "gone"), args: [] }, {}).draw(SVG, 10, 10)).rejects.toThrow(`could not start ${join(dir, "gone")}`);
  });
});

describe("svgSize", () => {
  it("reads width and height, else the viewBox, else 1080 wide at 3:4 as the dashboard does", () => {
    expect(svgSize(SVG)).toEqual({ width: 600, height: 800 });
    expect(svgSize('<svg width="300px" height="200px">')).toEqual({ width: 300, height: 200 });
    expect(svgSize('<svg viewBox="0 0 1200 600">')).toEqual({ width: 1200, height: 600 });
    expect(svgSize('<svg width="100%" viewBox="0,0,500,250">')).toEqual({ width: 500, height: 250 });
    expect(svgSize('<svg width="400" viewBox="0 0 200 100">')).toEqual({ width: 400, height: 200 });
    expect(svgSize("<svg>")).toEqual({ width: 1080, height: 1440 });
    expect(svgSize(SVG, { width: 1080, height: 1350 })).toEqual({ width: 1080, height: 1350 });
  });
});
