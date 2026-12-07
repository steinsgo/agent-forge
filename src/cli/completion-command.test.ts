import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS } from "./commands.js";
import { COMMAND_ACTIONS } from "./completion-command.js";
import type { Io } from "./format.js";
import { main } from "./main.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let ws: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
async function script(shell: string): Promise<string> {
  const io = testIo(ws);
  expect(await main(["completion", shell], io)).toBe(0);
  return io.stdout.join("\n");
}

beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), "forge-completion-"));
  await mkdir(join(ws, ".forge", "agents"), { recursive: true });
  await mkdir(join(ws, ".forge", "workflows"), { recursive: true });
  await mkdir(join(ws, ".forge", "evals"), { recursive: true });
  await writeFile(join(ws, ".forge", "agents", "helper.md"), "---\nname: helper\n---\nHelp.\n");
  await writeFile(join(ws, ".forge", "workflows", "report.yaml"), "name: report\nnodes:\n  - id: a\n    agent: helper\n");
  await writeFile(join(ws, ".forge", "evals", "smoke.yaml"), "name: smoke\ncases: []\n");
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

/** Ask the bash completion what it offers for a command line ending at the cursor. */
async function complete(words: string[]): Promise<string[]> {
  const file = join(ws, "forge.bash");
  await writeFile(file, await script("bash"));
  const forge = `${join(repo, "node_modules", ".bin", "tsx")} ${join(repo, "src", "cli", "main.ts")}`;
  const program = [
    `forge() { ${forge} "$@"; }`,
    `source ${JSON.stringify(file)}`,
    `COMP_WORDS=(${words.map((w) => `'${w}'`).join(" ")})`,
    `COMP_CWORD=${words.length - 1}`,
    "_forge_complete",
    'printf "%s\\n" "${COMPREPLY[@]}"',
  ].join("\n");
  const r = spawnSync("bash", ["-c", program], { cwd: ws, encoding: "utf8", timeout: 60_000 });
  expect(r.stderr).toBe("");
  return r.stdout.split("\n").filter(Boolean);
}

describe.skipIf(process.platform === "win32")("forge completion", () => {
  it("completes commands, actions, options and fixed values in bash", async () => {
    expect(spawnSync("bash", ["-n", "-c", await script("bash")]).status).toBe(0);
    expect(await complete(["forge", "ru"])).toEqual(["run", "runs"]);
    expect(await complete(["forge", "plugin", ""])).toEqual(["list", "add", "search", "update", "remove", "pack", "marketplace"]);
    expect(await complete(["forge", "run", "--provider", "c"])).toEqual(["claude-code", "codex"]);
    expect(await complete(["forge", "mcp", "serve", "--max"])).toEqual(["--max-concurrent"]);
  });

  it("completes names from the workspace you are in", async () => {
    expect(await complete(["forge", "run", "--agent", ""])).toEqual(["assistant", "helper"]);
    expect(await complete(["forge", "workflow", "run", ""])).toEqual(["report"]);
    const io = testIo(ws);
    expect(await main(["completion", "--list", "suites"], io)).toBe(0);
    expect(io.stdout).toEqual(["smoke"]);
    const cat = testIo(ws);
    await main(["completion", "--list", "catalog"], cat);
    expect(cat.stdout).toContain("filesystem");
    expect(await main(["completion", "--list", "nonsense"], testIo(ws))).toBe(1);
    // A broken workspace file gives no suggestions, not an error on the user's prompt.
    await writeFile(join(ws, ".forge", "plugins.json"), "{oops");
    const broken = testIo(ws);
    expect(await main(["completion", "--list", "plugins"], broken)).toBe(0);
    expect(broken.stdout).toEqual([]);
  }, 60_000);

  it("knows every command's actions, and writes zsh and fish scripts", async () => {
    for (const [cmd, actions] of Object.entries(COMMAND_ACTIONS)) {
      const usage = COMMANDS[cmd]?.usage ?? "";
      for (const a of actions) expect(usage, `${cmd} ${a}`).toContain(a);
    }
    expect(await script("zsh")).toMatch(/bashcompinit[\s\S]*complete -o filenames -F _forge_complete forge/);
    const fish = await script("fish");
    expect(fish).toContain("complete -c forge -n __fish_use_subcommand -a run -d 'Run an agent on a task");
    expect(fish).toContain("complete -c forge -n '__fish_seen_subcommand_from run' -l agent -s a -xa '(forge completion --list agents 2>/dev/null)'");
    expect(await main(["completion", "tcsh"], testIo(ws))).toBe(1);
  });
});
