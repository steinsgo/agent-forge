import { readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateSkillDir } from "../skills/validate.js";
import { locateEntry, readMarketplace, readPluginDir } from "./read.js";

// This repository is itself a Claude Code plugin marketplace (.claude-plugin/marketplace.json):
// `/plugin marketplace add steinsgo/agent-forge` then `/plugin install forge-skills@agent-forge`.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("the repository's own plugin marketplace", () => {
  it("offers every bundled skill, each valid, through the forge-skills plugin", async () => {
    const market = await readMarketplace(repo);
    expect(market?.name).toBe("agent-forge");
    const entry = market?.plugins.find((p) => p.name === "forge-skills");
    expect(entry).toBeDefined();
    const loc = await locateEntry(market as NonNullable<typeof market>, entry as NonNullable<typeof entry>);
    expect(loc).toEqual({ kind: "dir", dir: join(repo, "skills") });
    const contents = await readPluginDir(join(repo, "skills"), entry?.raw);
    const bundled = (await readdir(join(repo, "skills"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    expect(contents.skillDirs.map((d) => d.split(/[\\/]/).at(-1)).sort()).toEqual(bundled);
    for (const d of contents.skillDirs) {
      const { issues } = await validateSkillDir(d);
      expect(issues.filter((i) => i.level === "error"), d).toEqual([]);
    }
    expect(contents.subagents).toEqual([]);
    expect(contents.skipped).toEqual([]);
  });
});
