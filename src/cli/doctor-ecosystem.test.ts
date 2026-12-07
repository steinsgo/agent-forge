import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
async function doctor(): Promise<Record<string, { status: string; detail: string }>> {
  const io = testIo(ws);
  await main(["doctor", "--json"], io);
  const checks = JSON.parse(io.stdout.join("")) as { name: string; status: string; detail: string }[];
  return Object.fromEntries(checks.map((c) => [c.name, { status: c.status, detail: c.detail }]));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-doctor-eco-"));
  ws = join(dir, "ws");
  await mkdir(join(ws, ".forge"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("forge doctor: ecosystem checks", () => {
  it("says which agents read AGENTS.md, and which find nothing to read", async () => {
    await put(join(ws, ".forge", "agents", "dev.md"), "---\nname: dev\nprojectInstructions: true\n---\nDev.\n");
    await put(join(ws, ".forge", "agents", "ops.md"), "---\nname: ops\nprojectInstructions: docs/ops.md\n---\nOps.\n");
    let checks = await doctor();
    expect(checks["instructions"]).toEqual({ status: "warn", detail: "dev: no AGENTS.md or CLAUDE.md yet (read when there is one); missing for ops (docs/ops.md not found)" });
    await put(join(ws, "AGENTS.md"), "Be brief.\n");
    await put(join(ws, "docs", "ops.md"), "Page on-call.\n");
    checks = await doctor();
    expect(checks["instructions"]).toEqual({ status: "ok", detail: "dev read AGENTS.md; ops read docs/ops.md" });
  });

  it("notices files a plugin installed that changed or went missing since", async () => {
    const plugin = join(dir, "p");
    await put(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "notes", version: "1.0.0" }));
    await put(join(plugin, "skills", "minutes", "SKILL.md"), "---\nname: minutes\ndescription: Minutes from a transcript\n---\nDecisions first.\n");
    await put(join(plugin, "agents", "scribe.md"), "---\nname: scribe\ndescription: Writes\n---\nWrite.\n");
    expect(await main(["plugin", "add", plugin], testIo(ws))).toBe(0);
    expect((await doctor())["plugins"]).toEqual({ status: "ok", detail: "notes 1.0.0" });
    await writeFile(join(ws, ".forge", "agents", "scribe.md"), "---\nname: scribe\n---\nMine now.\n");
    await rm(join(ws, ".forge", "skills", "minutes"), { recursive: true });
    expect((await doctor())["plugins"]).toEqual({ status: "warn", detail: "notes: 1 changed, 1 missing since install (forge plugin update notes puts them back)" });
  });
});
