import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("CLI output into a closed pipe (forge … | head)", () => {
  it.skipIf(process.platform === "win32")("stops writing instead of crashing on EPIPE", async () => {
    const script = `import { processIo } from ${JSON.stringify(join(repo, "src", "cli", "format.ts"))}; const io = processIo(); setTimeout(() => { for (let i = 0; i < 2000; i++) io.out("x".repeat(200)); io.err("done"); }, 300);`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.destroy(); // the reader is gone before anything is written
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => (stderr += c));
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    expect(stderr).not.toMatch(/EPIPE|Unhandled/);
    expect(stderr).toContain("done");
    expect(code).toBe(0);
  }, 30_000);
});
