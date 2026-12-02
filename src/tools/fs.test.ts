import { mkdir, mkdtemp, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import { normalizeToolOutput, type Tool, type ToolContext } from "../core/tool.js";
import { fsTools, resolveInside } from "./index.js";

let root: string;
let outside: string;
const ctx: ToolContext = { traceId: "t", runId: "r", agent: "a", events: new EventBus().withContext({}) };
const call = async (tools: Tool[], name: string, input: Record<string, unknown>) => {
  const t = tools.find((x) => x.spec.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return normalizeToolOutput(await t.run(input, ctx));
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "forge-fs-"));
  outside = await mkdtemp(join(tmpdir(), "forge-out-"));
  await mkdir(join(root, "src", "deep"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(root, "src", "a.ts"), "export const a = 1;\n// TODO: fix\nexport const b = 2;\n");
  await writeFile(join(root, "src", "deep", "b.md"), "# Title\nTODO later\n");
  await writeFile(join(root, "node_modules", "pkg", "x.js"), "TODO hidden");
  await writeFile(join(outside, "secret.txt"), "top secret");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("fs tools", () => {
  it("reads files with line numbers and ranges", async () => {
    const tools = fsTools({ root });
    const full = await call(tools, "read_file", { path: "src/a.ts" });
    expect(full.content).toContain("    1  export const a = 1;");
    const part = await call(tools, "read_file", { path: "src/a.ts", start_line: 2, end_line: 2 });
    expect(part.content.trim()).toBe("2  // TODO: fix");
    const dir = await call(tools, "read_file", { path: "src" });
    expect(dir.isError).toBe(true);
  });

  it("truncates huge reads", async () => {
    await writeFile(join(root, "big.txt"), "line\n".repeat(10_000));
    const out = await call(fsTools({ root, maxReadChars: 500 }), "read_file", { path: "big.txt" });
    expect(out.content).toContain("truncated");
    expect(out.content.length).toBeLessThan(700);
  });

  it("lists and searches while skipping ignored dirs", async () => {
    const tools = fsTools({ root });
    const listing = await call(tools, "list_files", {});
    expect(listing.content.split("\n")).toEqual(["src/", "src/a.ts", "src/deep/", "src/deep/b.md"]);
    const hits = await call(tools, "search_text", { pattern: "todo" });
    expect(hits.content).toBe("src/a.ts:2: // TODO: fix\nsrc/deep/b.md:2: TODO later");
    const tsOnly = await call(tools, "search_text", { pattern: "todo", glob: ".ts" });
    expect(tsOnly.content).toBe("src/a.ts:2: // TODO: fix");
    await expect(call(tools, "search_text", { pattern: "(" })).rejects.toThrow(/invalid regular expression/);
  });

  it("blocks traversal, absolute paths and symlink escapes", async () => {
    const tools = fsTools({ root });
    await expect(call(tools, "read_file", { path: "../x" })).rejects.toThrow(/escapes/);
    await expect(call(tools, "read_file", { path: join(outside, "secret.txt") })).rejects.toThrow(/escapes/);
    await symlink(outside, join(root, "link"));
    await expect(call(tools, "read_file", { path: "link/secret.txt" })).rejects.toThrow(/escapes/);
    await expect(resolveInside(root, "src/new-file.ts")).resolves.toContain("new-file.ts");
  });

  it("writes only when enabled", async () => {
    expect(fsTools({ root }).map((t) => t.spec.name)).not.toContain("write_file");
    const tools = fsTools({ root, allowWrite: true });
    const res = await call(tools, "write_file", { path: "out/notes.md", content: "hello" });
    expect(res.content).toContain("Wrote 5 chars");
    expect(await readFile(join(root, "out", "notes.md"), "utf8")).toBe("hello");
    await expect(call(tools, "write_file", { path: "../evil.txt", content: "x" })).rejects.toThrow(/escapes/);
  });
});

describe("symlink hardening (review findings)", () => {
  it("blocks writes through symlinked dirs (even into new subdirs) and dangling symlinks", async () => {
    const tools = fsTools({ root, allowWrite: true });
    await symlink(outside, join(root, "linkdir"));
    await symlink(join(outside, "planted.txt"), join(root, "dangling.md"));
    await expect(call(tools, "write_file", { path: "linkdir/newdir/pwn.txt", content: "x" })).rejects.toThrow(/escapes/);
    await expect(call(tools, "write_file", { path: "dangling.md", content: "x" })).rejects.toThrow(/dangling symlink/);
    const { existsSync: exists } = await import("node:fs");
    expect(exists(join(outside, "newdir"))).toBe(false);
    expect(exists(join(outside, "planted.txt"))).toBe(false);
  });

  it("never follows symlinks in search_text or list_files", async () => {
    await symlink(join(outside, "secret.txt"), join(root, "notes.txt"));
    await symlink(outside, join(root, "linked"));
    const tools = fsTools({ root });
    expect((await call(tools, "search_text", { pattern: "top secret" })).content).toBe("No matches.");
    const listing = (await call(tools, "list_files", { depth: 3 })).content;
    expect(listing).not.toContain("notes.txt");
    expect(listing).not.toContain("linked");
  });

  it("allows symlinks that stay inside the workspace and caps huge files", async () => {
    await symlink(join(root, "src", "a.ts"), join(root, "alias.ts"));
    const tools = fsTools({ root, maxFileBytes: 10 });
    expect((await call(tools, "read_file", { path: "alias.ts" })).content).toContain("too large");
    const tools2 = fsTools({ root });
    expect((await call(tools2, "read_file", { path: "alias.ts" })).content).toContain("export const a = 1;");
  });
});
