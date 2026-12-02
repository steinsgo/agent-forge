import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolContext } from "../core/tool.js";
import { EventBus } from "../core/events.js";
import { extractSymbols, repoMapTool } from "./repomap.js";

let dir: string;
const ctx: ToolContext = { traceId: "t", runId: "r", agent: "a", events: new EventBus().withContext({ traceId: "t", runId: "r", agent: "a" }) };
const text = (out: unknown) => (typeof out === "string" ? out : (out as { content: string }).content);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-repomap-"));
  await mkdir(join(dir, "src", "budget"), { recursive: true });
  await mkdir(join(dir, "node_modules", "dep"), { recursive: true });
  await writeFile(join(dir, "src", "budget", "guard.ts"), "export class BudgetGuard {}\nexport function checkLimit() {}\nconst internal = 1;\n");
  await writeFile(join(dir, "src", "ledger.ts"), "export interface LedgerEntry {}\nexport async function appendEntry() {}\n");
  await writeFile(join(dir, "app.py"), "class Server:\n    def handle(self):\n        pass\n\ndef main():\n    pass\n");
  await writeFile(join(dir, "main.go"), "package main\n\ntype Config struct{}\n\nfunc (c *Config) Load() {}\nfunc main() {}\n");
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await writeFile(join(dir, "node_modules", "dep", "index.js"), "export function hidden() {}\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("repo_map", () => {
  it("extracts top-level symbols per language", () => {
    expect(extractSymbols("a.ts", "export default class App {}\nexport const x = 1;\nfunction helper() {}\n  function nested() {}")).toEqual(["App", "x", "helper"]);
    expect(extractSymbols("a.py", "class Server:\n    def handle(self): pass\ndef main(): pass")).toEqual(["Server", "main"]);
    expect(extractSymbols("a.go", "type Config struct{}\nfunc (c *Config) Load() {}")).toEqual(["Config", "Load"]);
    expect(extractSymbols("a.rs", "pub struct S;\npub(crate) fn run() {}")).toEqual(["S", "run"]);
    expect(extractSymbols("notes.txt", "class Nope")).toEqual([]);
  });

  it("maps files with symbols, skipping ignored directories", async () => {
    const out = text(await repoMapTool({ root: dir }).run({}, ctx));
    expect(out).toContain("src/budget/guard.ts: BudgetGuard, checkLimit");
    expect(out).toContain("app.py: Server, main");
    expect(out).toContain("main.go: Config, Load, main");
    expect(out).toContain("README.md");
    expect(out).not.toContain("node_modules");
    expect(out).not.toContain("internal");
  });

  it("ranks by query (identifiers split), maps a subdirectory and respects the budget", async () => {
    const tool = repoMapTool({ root: dir });
    const ranked = text(await tool.run({ query: "budget limit" }, ctx)).split("\n");
    expect(ranked[0]).toMatch(/^src\/budget\/guard\.ts/);
    const sub = text(await tool.run({ path: "src" }, ctx));
    expect(sub).not.toContain("app.py");
    for (let i = 0; i < 80; i++) await writeFile(join(dir, `file${i}.ts`), `export function fn${i}() {}\n`);
    const small = text(await tool.run({ max_tokens: 200 }, ctx));
    expect(small).toMatch(/… \d+ more files/);
    await expect(tool.run({ path: "../" }, ctx)).rejects.toThrow(/escapes the workspace/);
  });
});

describe("repo_map limits", () => {
  it("stops reading files after the total byte budget but still lists them", async () => {
    const out = text(await repoMapTool({ root: dir, maxTotalBytes: 1 }).run({}, ctx));
    expect(out).toContain("src/budget/guard.ts");
    expect(out).not.toContain("BudgetGuard");
  });
});
