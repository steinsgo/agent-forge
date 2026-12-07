import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchEntries } from "../plugins/marketplaces.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
let ws: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-market-cli-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge"), { recursive: true });
  vi.stubEnv("FORGE_HOME", join(dir, "home")); // the marketplace list lives here, not in the real ~/.config
  const market = join(dir, "market");
  for (const [name, desc, category] of [
    ["notes", "Meeting notes and minutes from transcripts", "productivity"],
    ["pg-tools", "Postgres query helpers", "database"],
  ]) {
    await put(join(market, "plugins", name as string, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
    await put(join(market, "plugins", name as string, "skills", `${name}-howto`, "SKILL.md"), `---\nname: ${name}-howto\ndescription: How to use ${name}\n---\nSteps.\n`);
    void desc;
    void category;
  }
  await put(
    join(market, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "acme-market",
      owner: { name: "Acme" },
      plugins: [
        { name: "notes", source: "./plugins/notes", description: "Meeting notes and minutes from transcripts", category: "productivity" },
        { name: "pg-tools", source: "./plugins/pg-tools", description: "Postgres query helpers", category: "database" },
      ],
    }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("forge plugin marketplace / search / add <plugin>@<marketplace>", () => {
  it("knows marketplaces by name (the official one built in), searches them and installs by name", async () => {
    const list = testIo(ws);
    expect(await main(["plugin", "marketplace", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toContain("claude-plugins-official (built in)");
    // No network in tests: take the built-in one out, add a local one.
    expect(await main(["plugin", "marketplace", "remove", "claude-plugins-official"], testIo(ws))).toBe(0);
    const add = testIo(ws);
    expect(await main(["plugin", "marketplace", "add", join(dir, "market")], add)).toBe(0);
    expect(add.stdout[0]).toBe("Added marketplace acme-market (2 plugins). Find plugins: forge plugin search <words> --marketplace acme-market");
    const listed = testIo(ws);
    await main(["plugin", "marketplace", "list", "--json"], listed);
    expect(JSON.parse(listed.stdout.join(""))).toEqual([{ name: "acme-market", source: join(dir, "market"), builtIn: false }]);

    const search = testIo(ws);
    expect(await main(["plugin", "search", "meeting", "notes"], search)).toBe(0);
    expect(search.stdout.join("\n")).toMatch(/notes@acme-market +productivity +Meeting notes and minutes/);
    expect(search.stdout.join("\n")).not.toContain("pg-tools");
    expect(await main(["plugin", "search", "kubernetes"], testIo(ws))).toBe(1);

    const install = testIo(ws);
    expect(await main(["plugin", "add", "pg-tools@acme-market"], install)).toBe(0);
    expect(install.stdout.join("\n")).toContain("Installed pg-tools 1.0.0");
    expect(install.stdout.join("\n")).toContain(`from marketplace acme-market at ${join(dir, "market")}`);
    expect(await main(["plugin", "update", "pg-tools"], testIo(ws))).toBe(0);
    const ghost = testIo(ws);
    expect(await main(["plugin", "add", "ghost@nowhere"], ghost)).toBe(1);
    expect(ghost.stderr.join("\n")).toMatch(/no marketplace named "nowhere"/);
  });

  it("ranks name matches first", () => {
    const entry = (name: string, description: string) => ({ name, description, source: "./x", raw: {} });
    const hits = searchEntries("m", [entry("docs-helper", "writes sql docs"), entry("sql", "query helpers"), entry("pg", "postgres sql tools")], "sql");
    expect(hits.map((h) => h.plugin)).toEqual(["sql", "docs-helper", "pg"]);
  });
});
