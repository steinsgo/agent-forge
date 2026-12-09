import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
    expect(r.out).toContain("simulated (offline provider, not spent)");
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

  it("checks before anything runs what would fail every run, and keeps what a run cost when saving fails (R24)", async () => {
    await writeFile(join(dir, "week.txt"), "Monday\nTuesday\n");
    const traces = async () => (await readdir(join(dir, ".forge", "traces")).catch(() => [])).length;
    // A file on the way to the folder, a link where a task's folder goes, a step that is not there.
    expect((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "week.txt/posts")).err).toContain("--save: cannot use week.txt/posts: a file is in its way");
    await mkdir(join(dir, "posts"));
    await mkdir(join(dir, "elsewhere"));
    await symlink(join(dir, "elsewhere"), join(dir, "posts", "01 Monday"));
    expect((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--save", "posts", "--force")).err).toContain("01 Monday is a link");
    expect((await cli("workflow", "run", "promote", "--tasks", "week.txt", "--provider", "echo", "--node-model", "nosuch=x")).err).toContain("nosuch");
    // A UTF-16 file (Windows PowerShell's >) would run garbled tasks.
    await writeFile(join(dir, "utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Monday\r\nTuesday", "utf16le")]));
    expect((await cli("workflow", "run", "promote", "--tasks", "utf16.txt", "--provider", "echo")).err).toContain("--tasks: utf16.txt is not UTF-8 text (save it as UTF-8)");
    expect(await traces()).toBe(0);
  });

  it("names the command that finishes each run that stopped part-way, and --force clears what an earlier save wrote", async () => {
    // The cover is drawn from the draft's JSON, which an echo draft does not have: each run stops at the cover.
    await writeFile(join(dir, ".forge", "workflows", "spec.yaml"), 'name: spec\nnodes:\n  - { id: draft, agent: assistant, prompt: "{{task}}" }\n  - { id: cover, deps: [draft], render: { template: cover, from: draft } }\noutputs:\n  - { node: draft, label: Post }\n  - { node: cover, type: image, label: Cover }\n');
    await writeFile(join(dir, "week.txt"), "Monday\nTuesday's post\n- v2\n");
    const r = await cli("workflow", "run", "spec", "--tasks", "week.txt", "--provider", "echo", "--save", "out");
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("rerun with --resume");
    expect(r.out).toContain("Progress saved — to finish those runs (only the steps that did not end ok run):");
    expect(r.out).toContain(`  forge workflow run spec --resume --save '${dir}/out/01 Monday' --force --provider echo -- Monday`);
    expect(r.out).toContain(`  forge workflow run spec --resume --save '${dir}/out/02 Tuesday'\\''s post' --force --provider echo -- 'Tuesday'\\''s post'`);
    // A task that starts with "-" comes after "--", so it is not read as a flag: the printed command works.
    const line = r.out.split("\n").find((l) => l.endsWith("-- '- v2'"));
    expect(line).toBe(`  forge workflow run spec --resume --save '${dir}/out/03 - v2' --force --provider echo -- '- v2'`);
    const resumed = await cli("workflow", "run", "spec", "--resume", "--save", "out/03 - v2", "--force", "--provider", "echo", "--", "- v2");
    expect(resumed.err).toContain("0 model calls");
    // Exactly what an earlier save wrote goes when --force writes there again (R25): files of your own stay,
    // even named like an output, listed in outputs.txt, or a prefix of a name forge writes.
    const folder = join(dir, "out", "01 Monday");
    const promoted = (JSON.parse((await cli("workflow", "run", "promote", "Monday", "--provider", "echo", "--json")).out) as { traceId: string }).traceId;
    expect((await cli("trace", promoted, "--save", "out/01 Monday", "--force")).code).toBe(0);
    expect((await readdir(folder)).sort()).toEqual(["01 Post.txt", "02 cover.svg", "outputs.txt"]);
    for (const mine of ["my notes.md", "01 Post", "02 cover", "03 baseline.csv"]) await writeFile(join(folder, mine), "mine");
    await writeFile(join(folder, "outputs.txt"), (await readFile(join(folder, "outputs.txt"), "utf8")) + "   03 baseline.csv\n");
    const spec = (JSON.parse((await cli("workflow", "run", "spec", "Monday", "--provider", "echo", "--json")).out) as { traceId: string }).traceId;
    expect((await cli("trace", spec, "--save", "out/01 Monday", "--force")).code).toBe(0);
    // The promote save's cover is gone (this run has none); everything of yours is there.
    // outputs.txt was changed by hand (the line added above): it stays, and this save's goes next to it.
    expect((await readdir(folder)).sort()).toEqual(["01 Post", "01 Post.txt", "02 cover", "03 baseline.csv", "my notes.md", "outputs (2).txt", "outputs.txt"]);
    // A file forge wrote that you changed since stays (R26), and so does everything in a folder made anew.
    expect((await cli("trace", promoted, "--save", "out/01 Monday", "--force")).code).toBe(0);
    await writeFile(join(folder, "02 cover.svg"), "<svg>mine now</svg>");
    const kept = await cli("trace", spec, "--save", "out/01 Monday", "--force");
    expect(kept.err).toContain("warning: 02 cover.svg: kept — it changed after forge saved it there");
    // A hand fix to a file this save writes again is never written over (R27): the new one goes next to it.
    await writeFile(join(folder, "01 Post.txt"), "my fixed post");
    const fixed = await cli("trace", spec, "--save", "out/01 Monday", "--force");
    expect(fixed.err).toContain("warning: 01 Post.txt in the folder is not a file forge saved there as it is: kept, and this save's is 01 Post (2).txt");
    expect(await readFile(join(folder, "01 Post.txt"), "utf8")).toBe("my fixed post");
    expect(await readFile(join(folder, "01 Post (2).txt"), "utf8")).toBe("echo: Monday");
    // One save into a folder at a time (R28): a second one while the first runs is refused; a lock left by a
    // forge that is gone is taken over.
    const savesDir = join(dir, ".forge", "saves");
    let lock = "";
    for (const f of await readdir(savesDir)) {
      if (f.endsWith(".json") && (JSON.parse(await readFile(join(savesDir, f), "utf8")) as { dir: string }).dir === folder) lock = join(savesDir, f.replace(/\.json$/, ".lock"));
    }
    await writeFile(lock, String(process.pid));
    expect((await cli("trace", spec, "--save", "out/01 Monday", "--force")).err).toContain("another save into");
    await writeFile(lock, "999999999");
    expect((await cli("trace", spec, "--save", "out/01 Monday", "--force")).code).toBe(0);
    expect(await readdir(savesDir)).not.toContain(lock.split("/").pop());
    // A record forge cannot read is said, and the save goes on.
    for (const f of await readdir(join(dir, ".forge", "saves"))) {
      const j = JSON.parse(await readFile(join(dir, ".forge", "saves", f), "utf8")) as { dir: string };
      if (j.dir === folder) await writeFile(join(dir, ".forge", "saves", f), "{ torn");
    }
    const torn = await cli("trace", spec, "--save", "out/01 Monday", "--force");
    expect(torn.code).toBe(0);
    expect(torn.err).toMatch(/is not a record forge can read: nothing an earlier save wrote is removed/);
    expect(await readFile(join(folder, "02 cover.svg"), "utf8")).toBe("<svg>mine now</svg>");
    expect((await cli("trace", promoted, "--save", "out/01 Monday", "--force")).code).toBe(0);
    await rm(folder, { recursive: true });
    await mkdir(folder);
    await writeFile(join(folder, "02 cover.svg"), "<svg>a new folder's</svg>");
    expect((await cli("trace", spec, "--save", "out/01 Monday", "--force")).code).toBe(0);
    expect(await readFile(join(folder, "02 cover.svg"), "utf8")).toBe("<svg>a new folder's</svg>");
    // A record of saves edited by hand that names a path is not followed, whatever it says about the file.
    await mkdir(join(dir, "keep"));
    await writeFile(join(dir, "keep", "precious.txt"), "keep me");
    const saves = join(dir, ".forge", "saves");
    const { lstat: lstatBig } = await import("node:fs/promises");
    const p = await lstatBig(join(dir, "keep", "precious.txt"), { bigint: true });
    for (const f of await readdir(saves)) {
      const j = JSON.parse(await readFile(join(saves, f), "utf8")) as { dir: string; files: unknown[] };
      if (j.dir === folder) {
        const forged = ["../../keep/precious.txt", "..", "a\\b"].map((name) => ({ name, ino: p.ino.toString(), size: p.size.toString(), mtime: p.mtimeNs.toString() }));
        await writeFile(join(saves, f), JSON.stringify({ ...j, files: [...j.files, ...forged] }));
      }
    }
    expect((await cli("trace", spec, "--save", "out/01 Monday", "--force")).code).toBe(0);
    expect(await readFile(join(dir, "keep", "precious.txt"), "utf8")).toBe("keep me");
  });

  it("removes a long-named file it wrote, reads a tab as a space, refuses direction marks, keeps --root (R26)", async () => {
    const label = "x".repeat(80);
    await writeFile(join(dir, ".forge", "workflows", "long.yaml"), `name: long\nnodes:\n  - { id: draft, agent: assistant, prompt: "{{task}}" }\noutputs:\n  - { node: draft, label: ${label} }\n`);
    const long = (JSON.parse((await cli("workflow", "run", "long", "Monday", "--provider", "echo", "--json")).out) as { traceId: string }).traceId;
    expect((await cli("trace", long, "--save", "l")).code).toBe(0);
    expect((await readdir(join(dir, "l"))).some((f) => f.length > 80)).toBe(true);
    const short = (JSON.parse((await cli("workflow", "run", "promote", "Monday", "--provider", "echo", "--json")).out) as { traceId: string }).traceId;
    expect((await cli("trace", short, "--save", "l", "--force")).code).toBe(0);
    expect((await readdir(join(dir, "l"))).sort()).toEqual(["01 Post.txt", "02 cover.svg", "outputs.txt"]);
    // A tab from a spreadsheet is a space; a text-direction mark would not come back from the printed command.
    await writeFile(join(dir, "tabs.txt"), "Mon\tday\n");
    const tabbed = JSON.parse((await cli("workflow", "run", "promote", "--tasks", "tabs.txt", "--provider", "echo", "--json")).out) as { task: string }[];
    expect(tabbed.map((t) => t.task)).toEqual(["Mon day"]);
    // A right-to-left mark (a Hebrew or Arabic task) stays in the task, and the finish command quotes it as $'…' (R27).
    await writeFile(join(dir, "marks.txt"), "fine\nbad\u200Fline\n");
    const marked = JSON.parse((await cli("workflow", "run", "promote", "--tasks", "marks.txt", "--provider", "echo", "--json")).out) as { task: string }[];
    expect(marked.map((t) => t.task)).toEqual(["fine", "bad\u200Fline"]);
    await writeFile(join(dir, ".forge", "workflows", "spec2.yaml"), 'name: spec2\nnodes:\n  - { id: draft, agent: assistant, prompt: "{{task}}" }\n  - { id: cover, deps: [draft], render: { template: cover, from: draft } }\noutputs:\n  - { node: draft, label: Post }\n');
    const printed = (await cli("workflow", "run", "spec2", "--tasks", "marks.txt", "--provider", "echo")).out;
    expect(printed).toContain("--provider echo -- $'bad\\xe2\\x80\\x8fline'");
    // bash gives back the very task from it in any locale (R28: \u escapes need a UTF-8 one).
    const { execFileSync } = await import("node:child_process");
    for (const lang of ["C", "C.UTF-8"]) {
      const back = execFileSync("bash", ["-c", "printf %s $'bad\\xe2\\x80\\x8fline'"], { env: { PATH: process.env["PATH"] ?? "", LANG: lang, LC_ALL: lang } }).toString("utf8");
      expect(back).toBe("bad\u200Fline");
    }
    // --root goes into the command that finishes a run, so it runs in the same workspace.
    await writeFile(join(dir, ".forge", "workflows", "spec.yaml"), 'name: spec\nnodes:\n  - { id: draft, agent: assistant, prompt: "{{task}}" }\n  - { id: cover, deps: [draft], render: { template: cover, from: draft } }\noutputs:\n  - { node: draft, label: Post }\n');
    await writeFile(join(dir, "one.txt"), "Monday\n");
    const rooted = await cli("workflow", "run", "spec", "--tasks", "one.txt", "--provider", "echo", "--root", dir);
    expect(rooted.out).toContain(`--root ${dir} --provider echo -- Monday`);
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
