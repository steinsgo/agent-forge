import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "./format.js";
import { main } from "./main.js";

// forge workflow run <name> --tasks <file>: the workflow on each task of a file, each a run of its own.

describe("forge workflow run --tasks", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-tasks-")));
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(
      join(dir, ".forge", "workflows", "promote.yaml"),
      'name: promote\nnodes:\n  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }\n  - { id: cover, deps: [draft], render: { template: cover, fields: { title: "{{task}}" } } }\noutputs:\n  - { node: draft, label: Post }\n  - { node: cover, type: image, label: Cover }\n',
    );
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const cli = async (...args: string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: Io = { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false };
    const code = await main(args, io);
    return { code, out: stdout.join("\n"), err: stderr.join("\n") };
  };

  it("runs each line as a run of its own, with the flags, and sums them up", async () => {
    await writeFile(join(dir, "week.txt"), "# this week's posts\nMonday: spring launch\n\n  Tuesday: budgets  \n");
    const r = await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--note", "draft=short");
    expect(r.code).toBe(0);
    expect(r.err).toContain("[1/2] Monday: spring launch");
    expect(r.err).toContain("[2/2] Tuesday: budgets");
    expect(r.out).toMatch(/Monday: spring launch\s+ok\s+\$[\d.]+ sim\s+trace_\w+/);
    expect(r.out).toContain("2/2 ok · ");
    expect(r.out).toContain("simulated by an offline provider: not spent");
    const json = JSON.parse((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--note", "draft=short", "--json")).out) as { task: string; status: string; traceId: string }[];
    expect(json.map((x) => [x.task, x.status])).toEqual([["Monday: spring launch", "ok"], ["Tuesday: budgets", "ok"]]);
    // Each is a run of its own: its trace has the task, and the note reached its prompt.
    const shown = await cli("trace", json[1]?.traceId ?? "", "--outputs");
    expect(shown.out).toContain("echo: Write a post about: Tuesday: budgets");
    expect(shown.out).toContain("Note for this run: short");
  });

  it("--save puts each run's outputs in a folder of its own (and a single run's in the folder)", async () => {
    await writeFile(join(dir, "week.txt"), "Monday: spring launch\nTuesday\n");
    const r = await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "posts");
    expect(r.code).toBe(0);
    expect(r.out).toContain("outputs in posts/");
    expect((await readdir(join(dir, "posts"))).sort()).toEqual(["01 Monday spring launch", "02 Tuesday"]);
    expect((await readdir(join(dir, "posts", "02 Tuesday"))).sort()).toEqual(["01 Post.txt", "02 cover.svg", "outputs.txt"]);
    expect(await readFile(join(dir, "posts", "02 Tuesday", "01 Post.txt"), "utf8")).toBe("echo: Write a post about: Tuesday");
    // Not into a folder that has files, unless --force; checked before anything runs.
    const again = await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "posts");
    expect(again.err).toContain("--save: posts is not empty (--force writes into it)");
    expect((await readdir(join(dir, ".forge", "traces"))).length).toBe(2);
    expect((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "posts", "--force")).code).toBe(0);
    const one = await cli("workflow", "run", "promote", "Friday", "--provider", "echo", "--save", "friday");
    expect(one.err).toContain("saved 3 files to friday");
    expect((await cli("workflow", "run", "promote", "Friday", "--force")).err).toContain("--force is for --save");
  });

  it("refuses what is for one run, and says what is wrong with the file", async () => {
    await writeFile(join(dir, "week.txt"), "Monday\n");
    await writeFile(join(dir, "empty.txt"), "# nothing\n\n");
    await writeFile(join(dir, "many.txt"), Array.from({ length: 101 }, (_, i) => `task ${i}`).join("\n"));
    expect((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--rerun", "draft")).err).toContain("--tasks starts new runs: --rerun is for one run");
    expect((await cli("workflow", "run", "promote", "Friday", "--tasks", "week.txt")).err).toContain("not both");
    expect((await cli("workflow", "run", "promote", "--tasks", "nope.txt")).err).toContain("--tasks: no such file: nope.txt");
    expect((await cli("workflow", "run", "promote", "--tasks", "empty.txt")).err).toContain("has no tasks");
    expect((await cli("workflow", "run", "promote", "--tasks", "many.txt")).err).toContain("at most 100 tasks");
    await writeFile(join(dir, "twice.txt"), "Monday\nTuesday\n  Monday\n");
    expect((await cli("workflow", "run", "promote", "--tasks", "twice.txt")).err).toContain('"Monday" is in twice.txt twice');
    await writeFile(join(dir, ".forge", "workflows", "plain.yaml"), "name: plain\nnodes:\n  - { id: a, agent: assistant }\n");
    expect((await cli("workflow", "run", "plain", "x", "--provider", "echo", "--save", "out")).err).toContain("plain declares none");
  });
});
