import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "./format.js";
import { main } from "./main.js";
import { outputFileName } from "./trace-outputs.js";
import { fakeChromeEnv, pngSize } from "../orchestration/__fixtures__/fake-chrome-env.js";

// ROADMAP 152: a past workflow run's final outputs from the terminal — `forge trace <id> --outputs`
// prints them as the run did, `--save <dir>` writes them as the dashboard's Download all lays them out.

const PROMOTE = `name: promote
nodes:
  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }
  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}", kicker: Launch } }
outputs:
  - { node: review, label: "Final / post" }
  - { node: cover, type: image, label: Cover }
`;

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-trace-outputs-")));
  await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
  await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), PROMOTE);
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

describe("--png with --save", () => {
  const withEnv = async (args: string[], env: Record<string, string>, code = 0) => {
    const io = { ...testIo(), env };
    expect(await main(args, io)).toBe(code);
    return io;
  };
  it("saves a PNG next to each SVG: forge trace --save, forge workflow run --save and --tasks", async () => {
    const run = JSON.parse((await forge(["workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json"])).stdout.join("\n")) as { traceId: string };
    const saved = await withEnv(["trace", run.traceId, "--save", "packet", "--png"], fakeChromeEnv());
    expect(saved.stdout).toEqual(["saved 4 files to packet: 01 Final post.txt, 02 cover.svg, 02 cover.png, outputs.txt"]);
    expect(pngSize(await readFile(join(dir, "packet", "02 cover.png")))).toEqual([1080, 1440]);
    expect(await readFile(join(dir, "packet", "outputs.txt"), "utf8")).toContain("02 Cover — final (from cover)\n   02 cover.svg, 02 cover.png");
    // A PNG that cannot be drawn is said, and the rest is saved all the same.
    const failed = await withEnv(["trace", run.traceId, "--save", "failed", "--png"], fakeChromeEnv({ FAKE_CHROME_MODE: "fail" }));
    expect(failed.stderr).toEqual(["warning: 02 cover.svg: no PNG — the browser drew no PNG: fake chrome: cannot open display"]);
    expect((await readdir(join(dir, "failed"))).sort()).toEqual(["01 Final post.txt", "02 cover.svg", "outputs.txt"]);
    expect(await readFile(join(dir, "failed", "outputs.txt"), "utf8")).toContain("   02 cover.svg: no PNG — the browser drew no PNG");
    // A run and a task list, the browser found before anything runs.
    await withEnv(["workflow", "run", "promote", "Autumn", "--provider", "echo", "--save", "one", "--png"], fakeChromeEnv());
    expect((await readdir(join(dir, "one"))).sort()).toEqual(["01 Final post.txt", "02 cover.png", "02 cover.svg", "outputs.txt"]);
    await writeFile(join(dir, "week.txt"), "Monday\nTuesday\n");
    await withEnv(["workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "week", "--png"], fakeChromeEnv());
    expect((await readdir(join(dir, "week", "02 Tuesday"))).sort()).toEqual(["01 Final post.txt", "02 cover.png", "02 cover.svg", "outputs.txt"]);
    if (process.platform === "linux") {
      const none = await withEnv(["workflow", "run", "promote", "Winter", "--provider", "echo", "--save", "none", "--png"], { PATH: "" }, 1);
      expect(none.stderr.join("\n")).toContain("--png draws with Chrome, Chromium or Edge, and none was found");
      expect((await forge(["trace", "latest", "--outputs"])).stderr[0]).not.toContain("Winter"); // nothing ran
    }
    expect((await forge(["trace", run.traceId, "--outputs", "--png"], 1)).stderr[0]).toBe("forge trace: --png goes with --save: a PNG next to each SVG saved");
    expect((await forge(["workflow", "run", "promote", "X", "--provider", "echo", "--png"], 1)).stderr[0]).toBe("forge workflow: --png goes with --save: a PNG next to each SVG saved");
  });
});

describe("forge trace --outputs", () => {
  it("prints a past run's outputs as the run did, and saves them into a folder", async () => {
    const run = JSON.parse((await forge(["workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json"])).stdout.join("\n")) as { traceId: string };
    await forge(["run", "an agent run since", "--provider", "echo", "--json"]); // `latest` skips traces without outputs

    const shown = await forge(["trace", "latest", "--outputs"]);
    expect(shown.stdout).toEqual(["echo: Edit: echo: Write a post about: Spring launch"]);
    expect(shown.stderr).toEqual([`promote · Spring launch · trace ${run.traceId}`, `Cover (cover): .forge/artifacts/${run.traceId}/cover.svg (1080×1440)`]);
    const json = JSON.parse((await forge(["trace", run.traceId, "--outputs", "--json"])).stdout.join("\n")) as { workflow: string; ended: boolean; outputs: { label: string; status: string }[] };
    expect(json).toMatchObject({ workflow: "promote", ended: true });
    expect(json.outputs.map((o) => [o.label, o.status])).toEqual([["Final / post", "final"], ["Cover", "final"]]);

    const saved = await forge(["trace", run.traceId, "--save", "packet"]);
    expect(saved.stdout).toEqual(["saved 3 files to packet: 01 Final post.txt, 02 cover.svg, outputs.txt"]);
    expect((await readdir(join(dir, "packet"))).sort()).toEqual(["01 Final post.txt", "02 cover.svg", "outputs.txt"]);
    expect(await readFile(join(dir, "packet", "01 Final post.txt"), "utf8")).toBe("echo: Edit: echo: Write a post about: Spring launch");
    expect(await readFile(join(dir, "packet", "02 cover.svg"), "utf8")).toMatch(/^<svg /);
    expect(await readFile(join(dir, "packet", "outputs.txt"), "utf8")).toContain("01 Final / post — final (from review)\n   01 Final post.txt\n02 Cover — final (from cover)\n   02 cover.svg");
    // Nothing is overwritten unless asked.
    expect((await forge(["trace", run.traceId, "--save", "packet"], 1)).stderr[0]).toMatch(/packet is not empty \(--force writes into it\)$/);
    await forge(["trace", run.traceId, "--save", "packet", "--force"]);
    expect((await forge(["trace", run.traceId, "--force"], 1)).stderr[0]).toBe("forge trace: --force is for --save");
  });

  it("a partial run says what stood in; other traces and crafted ones are handled", async () => {
    // A trace is workspace data: an artifact path pointing outside .forge/artifacts is not copied.
    const run = JSON.parse((await forge(["workflow", "run", "promote", "Autumn", "--provider", "echo", "--json"])).stdout.join("\n")) as { traceId: string };
    const file = join(dir, ".forge", "traces", `${run.traceId}.jsonl`);
    await writeFile(file, (await readFile(file, "utf8")).replaceAll(`"path":"${run.traceId}/cover.svg"`, '"path":"../../../etc/passwd"'));
    const crafted = await forge(["trace", run.traceId, "--save", "out"]);
    expect(crafted.stdout[0]).toMatch(/^saved 2 files to out: /);
    expect(await readFile(join(dir, "out", "outputs.txt"), "utf8")).toContain("passwd: not on disk any more");
    const agentRun = JSON.parse((await forge(["run", "hello", "--provider", "echo", "--json"])).stdout.join("\n")) as { traceId: string };
    expect((await forge(["trace", agentRun.traceId, "--outputs"], 1)).stderr).toEqual([`trace ${agentRun.traceId} is not a workflow run that declares outputs`]);

    // The promo template's cover step fails with the offline provider: the designer's answer stands in.
    await forge(["init", "--template", "promo", "--force"]);
    await forge(["workflow", "run", "promote", "Spring launch", "--provider", "echo"], 1);
    const partial = await forge(["trace", "latest", "--outputs"]);
    expect(partial.stderr.some((l) => /^Cover \(cover\): partial — cover failed: .*; printed: cover-spec's result instead$/.test(l))).toBe(true);

  });

  it("names files the way the dashboard's Download all does", () => {
    expect(outputFileName("Final / post")).toBe("Final post");
    expect(outputFileName("封面\u0000图")).toBe("封面 图");
    expect(outputFileName("..")).toBe("output");
    expect(outputFileName("  ")).toBe("output");
  });

  it("cuts a long name in its stem, keeping the extension and staying under the file system's 255 bytes (R18)", () => {
    const long = outputFileName(`images-1-${"launch-cover-final-version-".repeat(5)}december.svg`);
    expect(long).toMatch(/\.svg$/);
    expect([...long.replace(/\.svg$/, "")]).toHaveLength(80);
    const cjk = outputFileName(`${"封面标题很长".repeat(16)}.png`);
    expect(cjk.endsWith(".png")).toBe(true);
    expect(Buffer.byteLength(cjk)).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(`01 ${outputFileName("长".repeat(96))} (partial).txt`)).toBeLessThan(255);
    // Never half an emoji.
    expect(outputFileName("🎉".repeat(100))).toBe("🎉".repeat(50)); // 4 bytes each: 200 bytes, never half of one
    expect(outputFileName(".svg")).toBe("output.svg");
  });

  it("--force never writes through a symlink left in the folder (R18): it stays, the file goes next to it (R27)", async () => {
    const run = JSON.parse((await forge(["workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json"])).stdout.join("\n")) as { traceId: string };
    await forge(["trace", run.traceId, "--save", "packet"]);
    const [post] = (await readdir(join(dir, "packet"))).filter((n) => n.startsWith("01 "));
    await writeFile(join(dir, "victim.txt"), "precious");
    await rm(join(dir, "packet", post as string));
    await symlink(join(dir, "victim.txt"), join(dir, "packet", post as string));
    await forge(["trace", run.traceId, "--save", "packet", "--force"]);
    expect(await readFile(join(dir, "victim.txt"), "utf8")).toBe("precious");
    expect((await lstat(join(dir, "packet", post as string))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dir, "packet", (post as string).replace(/\.txt$/, " (2).txt")))).isFile()).toBe(true);
  });
});
