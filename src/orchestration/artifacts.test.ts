import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactName, fileArtifactStore, imageSize, parseArtifactPath, readArtifact, sniffImage } from "./artifacts.js";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30"/></svg>';
/** A 3×2 PNG header (signature + IHDR start): enough for sniffing and sizing. */
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);

let root: string;
let forgeDir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "forge-artifacts-")));
  forgeDir = join(root, ".forge");
  await mkdir(forgeDir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("image files", () => {
  it("are told by their content, not their name", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(new TextEncoder().encode(SVG))).toBe("image/svg+xml");
    expect(sniffImage(new TextEncoder().encode(`﻿<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n${SVG}`))).toBe("image/svg+xml");
    // An internal DTD subset can declare entities: not an image forge keeps.
    expect(sniffImage(new TextEncoder().encode(`<!DOCTYPE svg [<!ENTITY a "aaaa">]>${SVG}`))).toBeUndefined();
    expect(sniffImage(new TextEncoder().encode("<html><svg></svg></html>"))).toBeUndefined();
    expect(sniffImage(new TextEncoder().encode("SECRET=1"))).toBeUndefined();
  });

  it("report their size from the PNG header or the SVG root", () => {
    expect(imageSize(PNG, "image/png")).toEqual({ width: 3, height: 2 });
    expect(imageSize(new TextEncoder().encode(SVG), "image/svg+xml")).toEqual({ width: 40, height: 30 });
    expect(imageSize(new TextEncoder().encode('<svg viewBox="0 0 1080 1440"></svg>'), "image/svg+xml")).toEqual({ width: 1080, height: 1440 });
  });

  it("have paths of one trace folder and one safe name", () => {
    expect(parseArtifactPath("trace_1/cover.svg")).toEqual({ traceId: "trace_1", name: "cover.svg" });
    for (const bad of ["../x.svg", "trace_1/../x.svg", "../trace_1/x.svg", "trace_1/.hidden.svg", "trace_1/a/b.svg", "trace_1/x.txt", "./x.svg", "..", "trace_1/"]) {
      expect(parseArtifactPath(bad), bad).toBeUndefined();
    }
    expect(artifactName("figure-My Chart (v2).SVG", "image/svg+xml")).toBe("figure-My-Chart-v2-.svg");
    expect(artifactName("..", "image/png")).toBe("image.png");
  });
});

describe("fileArtifactStore", () => {
  it("saves an image under its trace and reads it back", async () => {
    const store = fileArtifactStore({ root, forgeDir });
    const ref = await store.save("trace_a", "cover.svg", SVG);
    expect(ref).toEqual({ path: "trace_a/cover.svg", mime: "image/svg+xml", bytes: SVG.length, width: 40, height: 30 });
    expect(await readFile(join(forgeDir, "artifacts", "trace_a", "cover.svg"), "utf8")).toBe(SVG);
    expect((await readArtifact(root, forgeDir, "trace_a/cover.svg"))?.mime).toBe("image/svg+xml");
    expect(await readArtifact(root, forgeDir, "trace_a/other.svg")).toBeUndefined();
  });

  it("refuses content that is not the image its name says, and names or trace ids that leave the folder", async () => {
    const store = fileArtifactStore({ root, forgeDir });
    await expect(store.save("trace_a", "cover.png", SVG)).rejects.toThrow(/not a PNG/);
    await expect(store.save("trace_a", "notes.txt", "hello")).rejects.toThrow(/file name/);
    await expect(store.save("..", "cover.svg", SVG)).rejects.toThrow(/trace id/);
    await expect(store.save("trace_a", "../cover.svg", SVG)).rejects.toThrow(/file name/);
  });

  it("never writes or reads through a symlinked artifacts folder (a repository can ship one)", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "forge-outside-")));
    try {
      await symlink(outside, join(forgeDir, "artifacts"));
      const store = fileArtifactStore({ root, forgeDir });
      await expect(store.save("trace_a", "cover.svg", SVG)).rejects.toThrow(/symlink/);
      await mkdir(join(outside, "trace_a"));
      await writeFile(join(outside, "trace_a", "cover.svg"), SVG);
      await expect(readArtifact(root, forgeDir, "trace_a/cover.svg")).rejects.toThrow(/symlink/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("does not serve a symlink planted as an artifact file", async () => {
    await mkdir(join(forgeDir, "artifacts", "trace_a"), { recursive: true });
    await writeFile(join(root, "real.svg"), SVG);
    await symlink(join(root, "real.svg"), join(forgeDir, "artifacts", "trace_a", "cover.svg"));
    await expect(readArtifact(root, forgeDir, "trace_a/cover.svg")).rejects.toThrow(/regular file/);
  });

  it("collects an image a step wrote in the workspace, and only that", async () => {
    const store = fileArtifactStore({ root, forgeDir });
    await mkdir(join(root, "out"));
    await writeFile(join(root, "out", "chart.png"), PNG);
    const started = Date.now();
    const ref = await store.collect("trace_b", "out/chart.png", { name: "figure-chart.png", notBefore: started - 5000 });
    expect(ref).toMatchObject({ path: "trace_b/figure-chart.png", mime: "image/png", width: 3, height: 2 });

    // An agent's output names a file the step was to write; an attachment one that was to be there already.
    await expect(store.collect("trace_b", "out/missing.svg", { name: "x.svg", notBefore: started })).rejects.toThrow(/the step did not write out\/missing\.svg/);
    await expect(store.collect("trace_b", "out/missing.svg", { name: "x.svg" })).rejects.toThrow(/^no such file: out\/missing\.svg$/);
    await writeFile(join(root, "out", "fake.png"), SVG);
    await expect(store.collect("trace_b", "out/fake.png", { name: "x.png" })).rejects.toThrow(/not a PNG/);
    await writeFile(join(root, ".env"), "KEY=1");
    await expect(store.collect("trace_b", ".env", { name: "x.svg" })).rejects.toThrow(/secrets/);
    await expect(store.collect("trace_b", "../outside.svg", { name: "x.svg" })).rejects.toThrow(/escapes|outside/);
    // A file from before the step is not what the step made.
    await writeFile(join(root, "out", "old.svg"), SVG);
    const past = new Date(Date.now() - 60_000);
    await utimes(join(root, "out", "old.svg"), past, past);
    await expect(store.collect("trace_b", "out/old.svg", { name: "x.svg", notBefore: Date.now() })).rejects.toThrow(/not written by this step/);
  });

  it("refuses a workspace symlink that points outside it", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "forge-outside-")));
    try {
      await writeFile(join(outside, "x.svg"), SVG);
      await symlink(join(outside, "x.svg"), join(root, "linked.svg"));
      await expect(fileArtifactStore({ root, forgeDir }).collect("trace_b", "linked.svg", { name: "x.svg" })).rejects.toThrow(/escapes|outside/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("adopts another trace's artifact as a copy of its own", async () => {
    const store = fileArtifactStore({ root, forgeDir });
    const first = await store.save("trace_old", "cover.svg", SVG);
    const copy = await store.adopt("trace_new", first);
    expect(copy.path).toBe("trace_new/cover.svg");
    expect(await readFile(join(forgeDir, "artifacts", "trace_new", "cover.svg"), "utf8")).toBe(SVG);
    expect(await store.adopt("trace_new", copy)).toBe(copy);
    await rm(join(forgeDir, "artifacts", "trace_old"), { recursive: true });
    await expect(store.adopt("trace_newer", first)).rejects.toThrow(/no longer on disk/);
  });
});
