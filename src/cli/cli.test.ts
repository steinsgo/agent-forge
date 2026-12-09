import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../core/events.js";
import { defineAgent, AgentRuntime } from "../agents/index.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { workspacePaths } from "../storage/workspace.js";
import { TraceRecorder } from "../tracing/recorder.js";
import { formatDuration, formatTokens, table, truncate, type Io } from "./format.js";
import { main } from "./main.js";

let dir: string;
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("format", () => {
  it("says how much of a cost an offline provider made up", async () => {
    const { simulatedNote } = await import("./format.js");
    const { formatUsd } = await import("../pricing/models.js");
    expect(simulatedNote({ costUsd: 1 })).toBe("");
    expect(simulatedNote({ simulatedCostUsd: 0.3, costUsd: 0.1 + 0.2 })).toBe(" simulated (offline provider, not spent)");
    expect(simulatedNote({ simulatedCostUsd: 0.25, costUsd: 1 })).toBe(` (incl. ${formatUsd(0.25)} simulated, not spent)`);
    // A real call with no price costs $0: by calls, the simulated part is not all of it.
    expect(simulatedNote({ simulatedCostUsd: 0.0079, costUsd: 0.0079, simulatedCalls: 1, calls: 2 })).toBe(` (incl. ${formatUsd(0.0079)} simulated, not spent)`);
    expect(simulatedNote({ simulatedCostUsd: 0.0079, costUsd: 0.0079, simulatedCalls: 2, calls: 2 })).toBe(" simulated (offline provider, not spent)");
    // Too small to show as an amount: counted in calls instead.
    expect(simulatedNote({ simulatedCostUsd: 0.000001, costUsd: 0.012, simulatedCalls: 1, calls: 2 })).toBe(" (1 call(s) simulated, not spent)");
  });

  it("formats numbers and tables", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(1_234)).toBe("1.2k");
    expect(formatTokens(2_500_000)).toBe("2.5M");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(truncate("a  b\nc", 10)).toBe("a b c");
    expect(truncate("abcdefghijk", 5)).toBe("abcd…");
    const t = table(["name", "cost"], [["a", "$1.00"], ["long-name", "$12.00"]]);
    expect(t.split("\n")[2]).toBe("a           $1.00");
  });
});

describe("cli", () => {
  it("prints help and rejects unknown commands", async () => {
    const io = testIo(dir);
    expect(await main([], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("Usage: forge <command>");
    expect(await main(["nope"], io)).toBe(2);
    expect(await main(["runs", "--bogus"], io)).toBe(2);
  });

  it("init creates the workspace and agents lists the default agent", async () => {
    const io = testIo(dir);
    expect(await main(["init"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("created .forge/agents/assistant.md");
    const { readFile } = await import("node:fs/promises");
    const ignored = (await readFile(join(dir, ".forge", ".gitignore"), "utf8")).split("\n");
    for (const runtimeData of ["ledger.jsonl", "runs.jsonl", "traces/", "memory/", "checkpoints/"]) expect(ignored).toContain(runtimeData);
    const io2 = testIo(dir);
    expect(await main(["agents"], io2)).toBe(0);
    expect(io2.stdout.join("\n")).toContain("assistant");
    const io3 = testIo(dir);
    expect(await main(["agents", "--json"], io3)).toBe(0);
    expect(JSON.parse(io3.stdout.join("\n")).agents[0].name).toBe("assistant");
  });

  it("lists runs and shows traces recorded by the runtime", async () => {
    await main(["init"], testIo(dir));
    const bus = new EventBus();
    new TraceRecorder(workspacePaths(dir)).attach(bus);
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["All good."]), bus });
    const r = await runtime.run(defineAgent({ name: "assistant", instructions: "i" }), "check status");

    const io = testIo(dir);
    expect(await main(["runs"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("check status");
    const io2 = testIo(dir);
    expect(await main(["trace", "latest"], io2)).toBe(0);
    const out = io2.stdout.join("\n");
    expect(out).toContain(`trace ${r.traceId}`);
    expect(out).toContain("run.end     assistant ok");
    const io3 = testIo(dir);
    expect(await main(["models", "--json"], io3)).toBe(0);
    expect(JSON.parse(io3.stdout.join("\n")).some((m: { id: string }) => m.id === "claude-opus-5-5")).toBe(true);
  });
});

describe("cost commands", () => {
  it("summarizes the ledger and manages budgets", async () => {
    const { CostLedger } = await import("../budget/index.js");
    await main(["init"], testIo(dir));
    const bus = new EventBus();
    const paths = workspacePaths(dir);
    new CostLedger(paths.ledgerFile).attach(bus);
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(["one", "two"]), bus });
    await runtime.run(defineAgent({ name: "alpha", instructions: "i" }), "a");
    await runtime.run(defineAgent({ name: "beta", instructions: "i" }), "b");

    const io = testIo(dir);
    expect(await main(["ledger", "--by", "agent"], io)).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("alpha");
    expect(out).toContain("beta");
    expect(out).toContain("TOTAL");
    const ioJson = testIo(dir);
    await main(["ledger", "--by", "model", "--json"], ioJson);
    expect(JSON.parse(ioJson.stdout.join("\n")).totals.calls).toBe(2);
    expect(await main(["ledger", "--by", "nope"], testIo(dir))).toBe(1);

    const io2 = testIo(dir);
    expect(await main(["budget", "set", "--scope", "agent", "--agent", "alpha", "--window", "day", "--max-usd", "0.5"], io2)).toBe(0);
    const io3 = testIo(dir);
    expect(await main(["budget"], io3)).toBe(0);
    expect(io3.stdout.join("\n")).toContain("agent-alpha-day");
    expect(io3.stdout.join("\n")).toMatch(/agent:alpha:\d{4}-\d{2}-\d{2}/);
    expect(await main(["budget", "rm", "agent-alpha-day"], testIo(dir))).toBe(0);
    expect(await main(["budget", "rm", "agent-alpha-day"], testIo(dir))).toBe(1);
  });
});

describe("skills command", () => {
  it("lists bundled skills, scaffolds, validates, disables and shows", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["skills", "list"], io)).toBe(0);
    expect(io.stdout.join("\n")).toContain("commit-message");
    expect(io.stdout.join("\n")).toMatch(/Progressive loading puts .* tokens/);

    expect(await main(["skills", "new", "deploy-checklist", "--description", "Checklist for deploying services safely; use before any production deploy."], testIo(dir))).toBe(0);
    expect(await main(["skills", "new", "Bad Name"], testIo(dir))).toBe(1);
    const ioList = testIo(dir);
    await main(["skills", "list", "--json"], ioList);
    const report = JSON.parse(ioList.stdout.join("\n"));
    expect(report.rows.find((r: { name: string }) => r.name === "deploy-checklist").source).toBe("project");

    const ioVal = testIo(dir);
    expect(await main(["skills", "validate", join(".forge", "skills", "deploy-checklist")], ioVal)).toBe(0);

    expect(await main(["skills", "disable", "commit-message"], testIo(dir))).toBe(0);
    const ioAfter = testIo(dir);
    await main(["skills", "list", "--json"], ioAfter);
    expect(JSON.parse(ioAfter.stdout.join("\n")).rows.find((r: { name: string }) => r.name === "commit-message").enabled).toBe(false);

    const ioShow = testIo(dir);
    expect(await main(["skills", "show", "code-review"], ioShow)).toBe(0);
    expect(ioShow.stdout.join("\n")).toContain('<skill name="code-review"');
    expect(await main(["skills", "show", "nope"], testIo(dir))).toBe(1);
  });

  it("skills new writes a skill that loads, whatever its description says", async () => {
    // The default description has ": " in it; these would break or cut a plain YAML value.
    const descriptions: [string, string | undefined][] = [
      ["default-text", undefined],
      ["colon", "Writes reports: weekly ones, for the team"],
      ["hash", "Summarise logs #ops channel before the standup"],
      ["quoted", '"Quoted" start, and a trailing backslash \\'],
      ["dash", "- starts like a list item; [brackets] {braces} & *stars*"],
      ["two-lines", "First line of the description.\nSecond line: more detail."],
    ];
    for (const [name, description] of descriptions) {
      // `--description=…`: a value starting with "-" must be attached (node's parseArgs refuses it otherwise).
      expect(await main(["skills", "new", name, ...(description === undefined ? [] : [`--description=${description}`])], testIo(dir)), name).toBe(0);
      const v = testIo(dir);
      expect(await main(["skills", "validate", join(".forge", "skills", name)], v), `${name}: ${v.stdout.join(" ")}`).toBe(0);
      const show = testIo(dir);
      expect(await main(["skills", "show", name, "--json"], show)).toBe(0);
      const skill = JSON.parse(show.stdout.join("\n")) as { description: string; tags: string[]; version?: string };
      // Read back as given (skills keep the description on one line: it is the index line).
      expect(skill.description).toBe(description?.replace(/\s*\n\s*/g, " ") ?? `TODO: what ${name} does and when to use it.`);
      expect(skill.tags).toEqual([]);
    }
  });
});

describe("a fresh workspace", () => {
  it("every read command says what to do next, with the right exit code", async () => {
    const cases: [string[], number, RegExp][] = [
      [["--version"], 0, /^\d+\.\d+\.\d+/],
      [["runs"], 0, /^No runs yet\. Try: forge run "hello"$/],
      [["trace"], 1, /^No runs recorded yet\.$/],
      [["trace", "tr_nope"], 1, /^No events for trace tr_nope$/],
      [["context"], 1, /^No runs recorded yet\.$/],
      [["context", "tr_nope"], 1, /^No events for trace tr_nope$/],
      [["ledger"], 0, /^Ledger is empty — no model calls recorded yet\.$/],
      [["budget", "show"], 0, /^No budget limits\. Add one: forge budget set --scope run --max-usd 0\.5$/],
      [["eval", "list"], 0, /forge eval add <suite> --from-trace latest .*\n.*forge init --template team/],
      [["workflow", "list"], 0, /^No workflows yet\. forge init --template team adds one/],
      [["frobnicate"], 2, /^Unknown command "frobnicate"\.\n[\s\S]*Usage: forge <command>/],
      [["runs", "--bogus"], 2, /^forge runs: Unknown option '--bogus'[\s\S]*\nusage: forge runs /],
      [["runs", "--help"], 0, /^usage: forge runs \[--limit N\] \[--all\]\n\nList recent runs/],
    ];
    for (const [argv, code, text] of cases) {
      const io = testIo(dir);
      expect(await main(argv, io), argv.join(" ")).toBe(code);
      expect([...io.stdout, ...io.stderr].join("\n"), argv.join(" ")).toMatch(text);
    }
  });
});

describe("docs for an installed package", () => {
  it("ships every doc the README links to, and help texts name docs that exist", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const root = join(import.meta.dirname, "..", "..");
    const files = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files: string[] }).files;
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const linked = new Set([...readme.matchAll(/\(docs\/([A-Z_]+\.md)(?:#[^)]*)?\)|`docs\/([A-Z_]+\.md)`/g)].map((m) => `docs/${m[1] ?? m[2]}`));
    expect(linked.size).toBeGreaterThan(3);
    // The build log is for contributors (the README names it as such); every other doc it names is shipped.
    for (const doc of [...linked].filter((d) => d !== "docs/NIGHTLY_REPORT.md")) expect(files, doc).toContain(doc);
    for (const [argv, doc] of [[["models", "--help"], "PROVIDERS.md"], [["eval", "--help"], "EVALS.md"]] as const) {
      const io = testIo(dir);
      expect(await main([...argv], io)).toBe(0);
      const named = io.stdout.join("\n").match(new RegExp(`see (\\S*${doc.replace(".", "\\.")})`))?.[1];
      expect(named, argv.join(" ")).toBeDefined();
      expect(existsSync(named as string), named).toBe(true);
    }
  });
});

describe("a subfolder of a workspace", () => {
  it("hints name the workspace's root, and init there says it makes a separate workspace", async () => {
    await main(["init"], testIo(dir));
    const sub = join(dir, "packages", "app");
    await mkdir(sub, { recursive: true });
    const evals = testIo(sub);
    expect(await main(["eval", "list"], evals)).toBe(0);
    expect(evals.stdout.join("\n")).toContain(`forge init --template team --root ${dir}`);
    const workflows = testIo(sub);
    await main(["workflow", "list"], workflows);
    expect(workflows.stdout.join("\n")).toContain(`forge init --template team --root ${dir} adds one`);
    // At the root: no --root needed.
    const atRoot = testIo(dir);
    await main(["eval", "list"], atRoot);
    expect(atRoot.stdout.join("\n")).toContain("forge init --template team (.forge/evals/team-smoke.yaml)");
    const init = testIo(sub);
    expect(await main(["init", "--template", "team"], init)).toBe(0);
    expect(init.stderr.join("\n")).toContain(`note: ${dir} is a forge workspace already; this creates a separate one in ${sub}`);
    expect(init.stderr.join("\n")).toContain(`To add to that one instead: forge init --template team --root ${dir}`);
    // Again in the same place: it is a workspace now, no note.
    const again = testIo(sub);
    await main(["init"], again);
    expect(again.stderr).toEqual([]);
  });
});

describe("the home folder's .forge (personal skills)", () => {
  it("is not the workspace of the projects below it: hints, init and runs use the project", async () => {
    const { existsSync } = await import("node:fs");
    const home = join(dir, "home");
    await mkdir(join(home, ".forge", "skills", "personal"), { recursive: true });
    await writeFile(join(home, ".forge", "skills", "personal", "SKILL.md"), "---\nname: personal\ndescription: My own helper; use when I ask for my usual checks.\n---\nBody\n");
    const proj = join(home, "code", "newproj");
    const other = join(home, "code", "other");
    await mkdir(proj, { recursive: true });
    await mkdir(other, { recursive: true });
    // The home folder comes from the command's environment (os.homedir() ignores HOME in test workers).
    const at = (cwd: string) => ({ ...testIo(cwd), env: { HOME: home } });
    {
      const evals = at(proj);
      await main(["eval", "list"], evals);
      expect(evals.stdout.join("\n")).toContain("forge init --template team (.forge/evals/team-smoke.yaml)");
      const init = at(proj);
      expect(await main(["init", "--template", "team"], init)).toBe(0);
      expect(init.stderr).toEqual([]);
      expect(existsSync(join(proj, ".forge", "evals", "team-smoke.yaml"))).toBe(true);
      expect(existsSync(join(home, ".forge", "evals"))).toBe(false);
      // A run in a project without .forge records there, not in the home folder.
      expect(await main(["run", "--provider", "echo", "hi"], at(other))).toBe(0);
      expect(existsSync(join(other, ".forge", "ledger.jsonl"))).toBe(true);
      expect(existsSync(join(home, ".forge", "ledger.jsonl"))).toBe(false);
      // In the home folder itself, its .forge is the workspace.
      const inHome = at(home);
      await main(["eval", "list"], inHome);
      expect(inHome.stdout.join("\n")).toContain("forge init --template team (.forge/evals/team-smoke.yaml)");
    }
  });
});

describe("skills validate and usage", () => {
  it("validates every skill of the workspace: rule issues, and folders that did not load by their short path", async () => {
    await main(["init"], testIo(dir));
    await mkdir(join(dir, ".forge", "skills", "bad-skill"), { recursive: true });
    await writeFile(join(dir, ".forge", "skills", "bad-skill", "SKILL.md"), "---\nname: Bad_Skill\ndescription: x\n---\nBody\n");
    await mkdir(join(dir, ".forge", "skills", "broken"), { recursive: true });
    await writeFile(join(dir, ".forge", "skills", "broken", "SKILL.md"), "no front matter at all\n");
    const broken = join(".forge", "skills", "broken");
    const reason = "SKILL.md: missing YAML frontmatter (SKILL.md must start with a '---' line, then name and description, then '---')";

    const io = testIo(dir);
    expect(await main(["skills", "validate"], io)).toBe(1);
    const text = io.stdout.join("\n");
    expect(text).toMatch(/Bad_Skill +error +name-format +name "Bad_Skill" must use only/);
    expect(text).toMatch(/Bad_Skill +warning +name-mismatch/);
    expect(text).toContain(`${broken}  error    load                   SKILL.md: missing YAML frontmatter`);
    expect(text).not.toContain(dir); // no absolute paths widening the table
    // JSON: one object per issue, messages in full.
    const js = testIo(dir);
    expect(await main(["skills", "validate", "--json"], js)).toBe(1);
    const issues = JSON.parse(js.stdout.join("\n")) as { skill: string; level: string; code: string; message: string }[];
    expect(issues).toContainEqual({ skill: broken, level: "error", code: "load", message: reason });
    expect(issues.filter((i) => i.skill === "Bad_Skill").map((i) => i.code)).toEqual(["name-format", "name-mismatch", "description-too-short"]);
    // One folder: its issues one per line, in full.
    const one = testIo(dir);
    expect(await main(["skills", "validate", join(".forge", "skills", "bad-skill")], one)).toBe(1);
    expect(one.stdout[0]).toBe('error name-format: name "Bad_Skill" must use only lowercase letters, digits and single hyphens (e.g. "pdf-forms")');
    // One folder, given directly: its path in the workspace, and the same JSON shape.
    const oneBroken = testIo(dir);
    expect(await main(["skills", "validate", broken], oneBroken)).toBe(1);
    expect(oneBroken.stdout.join("\n")).toContain(`error parse: ${join(broken, "SKILL.md")}: missing YAML frontmatter`);
    expect(oneBroken.stdout.join("\n")).not.toContain(dir);
    const oneJson = testIo(dir);
    await main(["skills", "validate", broken, "--json"], oneJson);
    expect(JSON.parse(oneJson.stdout.join("\n"))).toEqual([{ skill: broken, level: "error", code: "parse", message: expect.stringMatching(/^\.forge\/skills\/broken\/SKILL\.md: missing YAML frontmatter/) }]);
    // `skills list` names the folder that did not load once, with its reason.
    const list = testIo(dir);
    expect(await main(["skills", "list"], list)).toBe(0);
    expect(list.stderr).toEqual([`${broken}: ${reason}`]);
    // Fixed: valid again.
    await writeFile(join(dir, ".forge", "skills", "broken", "SKILL.md"), "---\nname: broken\ndescription: Repairs broken things; use when something is broken.\n---\nBody\n");
    await rm(join(dir, ".forge", "skills", "bad-skill"), { recursive: true });
    const ok = testIo(dir);
    expect(await main(["skills", "validate"], ok)).toBe(0);
    expect(ok.stdout).toEqual(["✓ all skills valid"]);
  });

  it("skills usage says when there are no traces yet, and refuses a bad --days", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["skills", "usage"], io)).toBe(0);
    expect(io.stdout.join("\n")).toBe("No traces in the last 30 days: run some agents first (forge run, forge chat, forge eval run).");
    const bad = testIo(dir);
    expect(await main(["skills", "usage", "--days", "0"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toContain("--days must be a positive number");
  });
});

describe("memory command", () => {
  it("adds, lists, searches and forgets memories", async () => {
    await main(["init"], testIo(dir));
    const add = testIo(dir);
    expect(await main(["memory", "add", "The", "staging", "database", "runs", "Postgres", "16", "--scope", "project", "--kind", "fact", "--tags", "db,staging"], add)).toBe(0);
    expect(add.stdout.join("")).toMatch(/Remembered \S+ \(project\)/);
    await main(["memory", "add", "User prefers answers in Japanese", "--kind", "preference"], testIo(dir));
    const dup = testIo(dir);
    await main(["memory", "add", "The staging database runs Postgres 16.", "--scope", "project"], dup);
    expect(dup.stdout.join("")).toContain("Updated");

    const list = testIo(dir);
    await main(["memory", "list", "--json"], list);
    const records = JSON.parse(list.stdout.join("\n"));
    expect(records).toHaveLength(2);

    const search = testIo(dir);
    await main(["memory", "search", "which", "database", "on", "staging?", "--json"], search);
    const hits = JSON.parse(search.stdout.join("\n"));
    expect(hits[0].record.text).toContain("Postgres");

    const id = hits[0].record.id as string;
    expect(await main(["memory", "forget", id], testIo(dir))).toBe(0);
    expect(await main(["memory", "forget", id], testIo(dir))).toBe(1);
    expect(await main(["memory", "add", "x", "--kind", "weird"], testIo(dir))).toBe(1);
    expect(await main(["memory", "compact"], testIo(dir))).toBe(0);
  });

  it("prints tables, says when nothing matches, and refuses a --limit typo instead of showing nothing", async () => {
    await main(["init"], testIo(dir));
    const empty = testIo(dir);
    expect(await main(["memory", "list"], empty)).toBe(0);
    expect(empty.stdout.join("\n")).toContain("No memories yet.");
    await main(["memory", "add", "Deploys happen on Tuesdays after the standup", "--kind", "fact", "--importance", "4"], testIo(dir));
    const table = testIo(dir);
    expect(await main(["memory", "list", "--kind", "fact"], table)).toBe(0);
    expect(table.stdout.join("\n")).toMatch(/global\s+fact\s+4\s+\d{4}-\d\d-\d\d\s+Deploys happen on Tuesdays/);
    const hit = testIo(dir);
    expect(await main(["memory", "search", "when", "do", "deploys", "happen"], hit)).toBe(0);
    expect(hit.stdout.join("\n")).toMatch(/\d\.\d\d\s+mem_\S+\s+global\s+fact\s+Deploys happen/);
    const miss = testIo(dir);
    expect(await main(["memory", "search", "kubernetes"], miss)).toBe(0);
    expect(miss.stdout.join("\n")).toContain("No matching memories.");
    for (const bad of [["memory", "list", "--limit", "abc"], ["memory", "search", "deploys", "--limit", "0"], ["runs", "--limit", "ten"]]) {
      const io = testIo(dir);
      expect(await main(bad, io), bad.join(" ")).toBe(1);
      expect(io.stderr.join("\n")).toMatch(/--limit must be a positive integer \(got "(abc|0|ten)"\)/);
    }
    for (const missing of [["memory", "add"], ["memory", "forget"], ["memory", "search"], ["memory", "frobnicate"]]) {
      expect(await main(missing, testIo(dir)), missing.join(" ")).toBe(1);
    }
  });
});

describe("run command", () => {
  it("runs the default agent offline with the echo provider", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["run", "--provider", "echo", "--json", "ping", "pong"], io)).toBe(0);
    const out = JSON.parse(io.stdout.join("\n"));
    expect(out).toMatchObject({ status: "ok", output: "echo: ping pong", modelCalls: 1 });
    expect(await main(["run"], testIo(dir))).toBe(1);
    expect(await main(["run", "--provider", "nope", "x"], testIo(dir))).toBe(1);
    const runs = testIo(dir);
    await main(["runs", "--json"], runs);
    expect(JSON.parse(runs.stdout.join("\n"))[0].task).toBe("ping pong");
  });

  it("takes the default provider from FORGE_PROVIDER; an explicit --provider wins", async () => {
    await main(["init"], testIo(dir));
    const withEnv = (env: Record<string, string>) => ({ ...testIo(dir), env });
    const io = withEnv({ FORGE_PROVIDER: "echo" });
    expect(await main(["run", "--json", "from", "env"], io)).toBe(0);
    expect(JSON.parse(io.stdout.join("\n"))).toMatchObject({ status: "ok", output: "echo: from env" });
    const bad = withEnv({ FORGE_PROVIDER: "claud-code" });
    expect(await main(["run", "x"], bad)).toBe(1);
    expect(bad.stderr.join("\n")).toMatch(/FORGE_PROVIDER must be one of anthropic, .*claude-code/);
    // The flag wins over a bad (or any) environment value.
    const flag = withEnv({ FORGE_PROVIDER: "claud-code" });
    expect(await main(["run", "--provider", "echo", "--json", "flag"], flag)).toBe(0);
    // Eval runs record the provider they used.
    await main(["eval", "add", "smoke", "--from-trace", "latest"], withEnv({}));
    const ev = withEnv({ FORGE_PROVIDER: "echo" });
    expect(await main(["eval", "run", "smoke", "--json"], ev)).toBeLessThanOrEqual(1);
    expect(JSON.parse(ev.stdout.join("\n")).settings).toMatchObject({ provider: "echo" });
  });
});

describe("more cli coverage", () => {
  it("bench --quick --json returns all scenarios", async () => {
    const io = testIo(dir);
    expect(await main(["bench", "--quick", "--json"], io)).toBe(0);
    const r = JSON.parse(io.stdout.join("\n"));
    expect(r.scenarios.map((s: { id: string }) => s.id)).toEqual(["skills", "context", "delegation", "memory", "caching"]);
    const md = testIo(dir);
    expect(await main(["bench", "--quick", "--markdown"], md)).toBe(0);
    expect(md.stdout.join("\n")).toContain("# Token-savings benchmarks");
  });

  it("run --budget-usd stops an over-budget run", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["run", "--provider", "echo", "--budget-usd", "0.0000001", "--json", "hi"], io)).toBe(1);
    expect(JSON.parse(io.stdout.join("\n")).status).toBe("budget_exceeded");
    expect(await main(["run", "--provider", "echo", "--budget-usd", "0", "hi"], testIo(dir))).toBe(1);
    expect(await main(["run", "--provider", "echo", "--context", "weird", "hi"], testIo(dir))).toBe(1);
  });

  it("describes every event type", async () => {
    const { describeEvent } = await import("./commands.js");
    const u = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };
    const ts = "2026-12-03T00:00:00.000Z";
    const events = [
      { type: "run.start", task: "t", model: "m", agent: "a", ts },
      { type: "run.end", status: "ok", usage: u, costUsd: 0.1, turns: 1, durationMs: 5, agent: "a", ts },
      { type: "model.request", model: "m", turn: 1, segments: {}, estInputTokens: 10, ts },
      { type: "model.response", model: "m", turn: 1, usage: u, costUsd: 0.01, stopReason: "end_turn", latencyMs: 3, ts },
      { type: "tool.call", tool: "x", toolUseId: "1", input: { a: 1 }, ts },
      { type: "tool.result", tool: "x", toolUseId: "1", isError: true, estTokens: 5, durationMs: 1, preview: "", ts },
      { type: "context.compact", strategy: "clear", beforeTokens: 100, afterTokens: 10, ts },
      { type: "skill.load", skill: "s", level: 3, resource: "r.md", estTokens: 9, ts },
      { type: "memory.recall", query: "q", hits: 2, estTokens: 4, ts },
      { type: "memory.write", memoryId: "m1", scope: "global", ts },
      { type: "budget.warn", scope: "run:x", metric: "usd", used: 0.8, limit: 1, ts },
      { type: "budget.exceeded", scope: "run:x", metric: "tokens", used: 2, limit: 1, ts },
      { type: "agent.delegate", from: "a", to: "b", task: "do", childRunId: "c", ts },
      { type: "agent.handoff", from: "a", to: "b", reason: "why", ts },
      { type: "workflow.node", workflow: "w", node: "n", status: "error", detail: "boom", ts },
      { type: "log", level: "warn", message: "careful", ts },
    ] as const;
    const lines = events.map((e) => describeEvent(e as never));
    expect(lines.every((l) => typeof l === "string" && l.length > 0)).toBe(true);
    expect(lines[6]).toContain("100 → 10");
    expect(lines[13]).toContain("(why)");
  });

  it("styles text only when color is enabled", async () => {
    const { style } = await import("./format.js");
    expect(style({ color: false }, "red", "x")).toBe("x");
    expect(style({ color: true }, "red", "x")).toBe("\u001b[31mx\u001b[39m");
  });
});

describe("doctor", () => {
  it("reports workspace health and fails on broken config", async () => {
    const io = testIo(dir);
    expect(await main(["doctor", "--json"], io)).toBe(0);
    const before = JSON.parse(io.stdout.join("\n"));
    expect(before.find((c: { name: string }) => c.name === "workspace").status).toBe("warn");
    expect(before.find((c: { name: string }) => c.name === "credentials").status).toBe("warn");
    await main(["init"], testIo(dir));
    const io2 = testIo(dir);
    expect(await main(["doctor"], io2)).toBe(0);
    expect(io2.stdout.join("\n")).toContain("✓ workspace");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, ".forge", "budgets.json"), "{ not json");
    expect(await main(["doctor"], testIo(dir))).toBe(1);
  });

  it("says whether --png can draw, where a workflow makes images", async () => {
    await main(["init", "--template", "promo"], testIo(dir));
    const png = async (env: Record<string, string>) => {
      const io = { ...testIo(dir), env };
      await main(["doctor", "--json"], io);
      return (JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "png");
    };
    expect(await png({ PATH: "", FORGE_CHROME_BIN: process.execPath })).toEqual({ name: "png", status: "ok", detail: `--png (PNG files next to the SVGs saved) draws with ${process.execPath}` });
    expect(await png({ PATH: "", FORGE_CHROME_BIN: join(dir, "nope") })).toMatchObject({ status: "fail", detail: `FORGE_CHROME_BIN: ${join(dir, "nope")} is not a program forge can run` });
    if (process.platform === "linux") expect((await png({ PATH: "" }))?.status).toBe("warn");
  });

  it("names each config file that did not load once, by its path in the workspace, workflows included", async () => {
    await main(["init"], testIo(dir));
    const forge = join(dir, ".forge");
    await writeFile(join(forge, "agents", "bad.md"), "no frontmatter\n");
    await mkdir(join(forge, "skills", "broken"), { recursive: true });
    await writeFile(join(forge, "skills", "broken", "SKILL.md"), "no front matter\n");
    await mkdir(join(forge, "workflows"), { recursive: true });
    await writeFile(join(forge, "workflows", "w.yaml"), "name: w\nnodes: 5\n");
    await mkdir(join(forge, "evals"), { recursive: true });
    await writeFile(join(forge, "evals", "typo.yaml"), "name: typo\ncases:\n  - id: a\n    task: t\n    expect: [{ contians: x }]\n");
    const io = testIo(dir);
    expect(await main(["doctor", "--json"], io)).toBe(1);
    const checks = JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[];
    const detail = (name: string) => checks.find((c) => c.name === name);
    expect(detail("agents")).toEqual({ name: "agents", status: "fail", detail: `${join(".forge", "agents", "bad.md")}: agent definition must start with YAML frontmatter between --- lines` });
    expect(detail("skills")?.detail).toBe(`${join(".forge", "skills", "broken")}: SKILL.md: missing YAML frontmatter (SKILL.md must start with a '---' line, then name and description, then '---')`);
    expect(detail("workflows")).toEqual({ name: "workflows", status: "fail", detail: `${join(".forge", "workflows", "w.yaml")}: workflow: "nodes" must be a non-empty list` });
    expect(detail("evals")?.detail).toMatch(/^\.forge\/evals\/typo\.yaml: eval suite: cases\[0\]\.expect\[0\] needs exactly one of /);
    for (const c of checks.filter((x) => ["agents", "skills", "workflows", "evals"].includes(x.name))) expect(c.detail, c.name).not.toContain(dir);
    // A message naming another file (a suite name used twice) names it in the workspace too.
    await writeFile(join(forge, "evals", "typo.yaml"), "name: dup\ncases:\n  - {id: a, task: t}\n");
    await writeFile(join(forge, "evals", "z-dup.yaml"), "name: dup\ncases:\n  - {id: a, task: t}\n");
    const dup = testIo(dir);
    await main(["doctor", "--json"], dup);
    const evalsDetail = (JSON.parse(dup.stdout.join("\n")) as { name: string; detail: string }[]).find((c) => c.name === "evals")?.detail ?? "";
    expect(evalsDetail).toContain(join(".forge", "evals", "typo.yaml"));
    expect(evalsDetail).not.toContain(dir);
    // Fixed workflows are listed.
    await writeFile(join(forge, "workflows", "w.yaml"), "name: w\nnodes:\n  - id: a\n    agent: assistant\n");
    const again = testIo(dir);
    await main(["doctor", "--json"], again);
    expect((JSON.parse(again.stdout.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "workflows")).toEqual({ name: "workflows", status: "ok", detail: "w (1 node)" });
  });

  it("fails workflows that parse but cannot run: an unknown agent, a dependency cycle", async () => {
    await main(["init"], testIo(dir));
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "typo.yaml"), "name: typo\nnodes:\n  - id: a\n    agent: asistant\n");
    await writeFile(join(dir, ".forge", "workflows", "cyc.yaml"), "name: cyc\nnodes:\n  - {id: a, agent: assistant, deps: [b]}\n  - {id: b, agent: assistant, deps: [a]}\n");
    const io = testIo(dir);
    expect(await main(["doctor", "--json"], io)).toBe(1);
    const detail = (JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "workflows");
    expect(detail?.status).toBe("fail");
    expect(detail?.detail).toContain('typo: unknown agent "asistant" (agents: assistant)');
    expect(detail?.detail).toContain("cyc: dependency cycle detected");
  });

  it("fails agents that load but cannot be built (unknown tool, delegate, MCP without a config), and their workflows", async () => {
    await main(["init"], testIo(dir));
    const agent = (name: string, front: string) => writeFile(join(dir, ".forge", "agents", `${name}.md`), `---\nname: ${name}\n${front}\n---\nYou help.\n`);
    await agent("writer", "tools: [read_file, write_files]");
    await agent("lead", "delegates: [ghost]");
    await agent("tooluser", "mcp: true");
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "w.yaml"), "name: w\nnodes:\n  - {id: a, agent: writer}\n");
    const io = testIo(dir);
    expect(await main(["doctor", "--json"], io)).toBe(1);
    const checks = JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[];
    const agents = checks.find((c) => c.name === "agents");
    expect(agents?.status).toBe("fail");
    expect(agents?.detail).toContain('agent "writer": unknown tool "write_files"');
    expect(agents?.detail).toContain('agent "lead": unknown delegate "ghost"');
    expect(agents?.detail).toContain('agent "tooluser" uses MCP but no MCP servers are configured');
    expect(checks.find((c) => c.name === "workflows")).toMatchObject({ status: "fail", detail: expect.stringContaining('w: agent "writer": unknown tool "write_files"') });
  });

  it("knows the default provider from FORGE_PROVIDER: no key needed, its agent CLI required", async () => {
    await main(["init"], testIo(dir));
    type Check = { name: string; status: string; detail: string };
    const doctor = async (env: Record<string, string>) => {
      const io = { ...testIo(dir), env };
      const code = await main(["doctor", "--json"], io);
      const checks = JSON.parse(io.stdout.join("\n")) as Check[];
      return { code, check: (name: string) => checks.find((c) => c.name === name) };
    };
    const echo = await doctor({ FORGE_PROVIDER: "echo" });
    expect(echo.code).toBe(0);
    expect(echo.check("provider")).toMatchObject({ status: "ok", detail: expect.stringContaining("FORGE_PROVIDER=echo") });
    expect(echo.check("credentials")).toMatchObject({ status: "ok", detail: expect.stringContaining("not needed") });
    const missingCli = await doctor({ FORGE_PROVIDER: "gemini", FORGE_GEMINI_BIN: join(dir, "no-such-gemini") });
    expect(missingCli.code).toBe(1);
    expect(missingCli.check("gemini")).toMatchObject({ status: "fail", detail: expect.stringContaining("the default provider (FORGE_PROVIDER)") });
    const bad = await doctor({ FORGE_PROVIDER: "claud-code" });
    expect(bad.code).toBe(1);
    expect(bad.check("provider")).toMatchObject({ status: "fail", detail: expect.stringMatching(/FORGE_PROVIDER must be one of/) });
    expect(bad.check("credentials")?.status).toBe("warn");
    // A default provider without what it needs: every run would fail, so doctor fails.
    const openai = await doctor({ FORGE_PROVIDER: "openai" });
    expect(openai.code).toBe(1);
    expect(openai.check("openai")).toMatchObject({ status: "fail", detail: expect.stringContaining("no key") });
    const anthropic = await doctor({ FORGE_PROVIDER: "anthropic" });
    expect(anthropic.code).toBe(1);
    expect(anthropic.check("credentials")?.status).toBe("fail");
    expect((await doctor({ FORGE_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key-not-real" })).check("credentials")?.status).toBe("ok");
  });

  it("a read-only dashboard starts whatever FORGE_PROVIDER says", async () => {
    await main(["init"], testIo(dir));
    const err: string[] = [];
    const ac = new AbortController();
    const io = { ...testIo(dir), env: { FORGE_PROVIDER: "claud-code" }, err: (s: string) => err.push(s), signal: ac.signal };
    const running = main(["dashboard", "--port", "0"], io as never);
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    expect(await running).toBe(0);
    expect(err.join("\n")).not.toMatch(/FORGE_PROVIDER/);
    // With --allow-runs it matters, and is checked.
    const strict = { ...testIo(dir), env: { FORGE_PROVIDER: "claud-code" } };
    expect(await main(["dashboard", "--port", "0", "--allow-runs"], strict)).toBe(1);
    expect(strict.stderr.join("\n")).toMatch(/FORGE_PROVIDER must be one of/);
  });

  it("lists eval suites and fails on a broken one", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    const evalsCheck = async () => {
      const io = testIo(dir);
      const code = await main(["doctor", "--json"], io);
      return { code, check: (JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "evals") };
    };
    expect((await evalsCheck()).check).toBeUndefined();
    await mkdir(join(dir, ".forge", "evals"), { recursive: true });
    await writeFile(join(dir, ".forge", "evals", "smoke.yaml"), "name: smoke\ncases:\n  - {id: a, task: hi}\n  - {id: b, task: there}\n");
    expect(await evalsCheck()).toEqual({ code: 0, check: { name: "evals", status: "ok", detail: "smoke (2 cases)" } });
    await writeFile(join(dir, ".forge", "evals", "broken.yaml"), "name: broken\ncases:\n  - {id: a, task: hi, expect: [{contians: x}]}\n");
    const broken = await evalsCheck();
    expect(broken.code).toBe(1);
    expect(broken.check).toMatchObject({ status: "fail", detail: expect.stringMatching(/^\.forge\/evals\/broken\.yaml: .*needs exactly one of/) });
  });

  it("reports whether the MCP config is trusted", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { vi } = await import("vitest");
    await main(["init"], testIo(dir));
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { gh: { command: "npx", args: ["-y", "gh-mcp"] } } }));
    vi.stubEnv("FORGE_HOME", join(dir, "forge-home"));
    try {
      const mcpCheck = async () => {
        const io = testIo(dir);
        await main(["doctor", "--json"], io);
        return (JSON.parse(io.stdout.join("\n")) as { name: string; status: string; detail: string }[]).find((c) => c.name === "mcp");
      };
      expect(await mcpCheck()).toMatchObject({ status: "warn", detail: expect.stringContaining("not trusted yet") });
      expect(await main(["mcp", "trust"], testIo(dir))).toBe(0);
      expect(await mcpCheck()).toMatchObject({ status: "ok", detail: expect.stringContaining("(trusted)") });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("workflow command", () => {
  it("lists, shows and runs a workflow offline", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "echo.yaml"), "name: echo2\nnodes:\n  - id: a\n    agent: assistant\n  - id: b\n    agent: assistant\n    deps: [a]\n    prompt: 'again: {{a}}'\n");
    const list = testIo(dir);
    expect(await main(["workflow", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toContain("echo2");
    const show = testIo(dir);
    expect(await main(["workflow", "show", "echo2"], show)).toBe(0);
    // Each step with its agent and the model (and effort) it runs with.
    expect(show.stdout.join("\n")).toContain("step 2: b (assistant · claude-opus-5-5)");
    const run = testIo(dir);
    expect(await main(["workflow", "run", "echo2", "hello", "--provider", "echo", "--json"], run)).toBe(0);
    expect(JSON.parse(run.stdout.join("\n")).output).toBe("echo: again: echo: hello");
    expect(await main(["workflow", "run", "nope", "x"], testIo(dir))).toBe(1);
  });

  it("a failed node keeps the finished ones: --resume after raising the budget does not pay for them again", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { CostLedger } = await import("../budget/index.js");
    await main(["init"], testIo(dir));
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "agents", "second.md"), "---\nname: second\ndescription: Second step\n---\nYou refine the draft.\n");
    await writeFile(join(dir, ".forge", "workflows", "two.yaml"), "name: two\ndescription: Draft, then refine\nnodes:\n  - id: draft\n    agent: assistant\n  - id: refine\n    agent: second\n    deps: [draft]\n    prompt: 'refine: {{draft}}'\n");
    // The second agent may spend nothing: its node is refused before its first call.
    expect(await main(["budget", "set", "--scope", "agent", "--agent", "second", "--max-tokens", "1", "--id", "second-cap"], testIo(dir))).toBe(0);
    const calls = async () => (await new CostLedger(join(dir, ".forge", "ledger.jsonl")).read()).map((e) => e.agent);

    const failed = testIo(dir);
    expect(await main(["workflow", "run", "two", "hello", "--provider", "echo"], failed)).toBe(1);
    const err = failed.stderr.join("\n");
    expect(err).toContain("progress saved — rerun with --resume to skip the 1 finished node(s)");
    expect(err).toMatch(/draft\s+ok\s+1/);
    expect(err).toMatch(/refine\s+error/);
    expect(err).toMatch(/^error · 1 model calls · \$[\d.]+ simulated \(offline provider, not spent\) · trace \S+$/m);
    expect(await calls()).toEqual(["assistant"]);

    // The user raises the budget and resumes: only the failed node runs.
    expect(await main(["budget", "rm", "second-cap"], testIo(dir))).toBe(0);
    const resumed = testIo(dir);
    expect(await main(["workflow", "run", "two", "hello", "--provider", "echo", "--resume"], resumed)).toBe(0);
    expect(resumed.stdout.join("\n")).toBe("echo: refine: echo: hello");
    expect(resumed.stderr.join("\n")).toMatch(/^ok · 1 model calls/m);
    expect(await calls()).toEqual(["assistant", "second"]);

    // Done: the checkpoint is cleared, so the next run starts over.
    expect(await main(["workflow", "run", "two", "hello", "--provider", "echo"], testIo(dir))).toBe(0);
    expect(await calls()).toEqual(["assistant", "second", "assistant", "second"]);
    // Show, list (JSON and empty) and usage errors.
    const show = testIo(dir);
    expect(await main(["workflow", "show", "two", "--json"], show)).toBe(0);
    expect(JSON.parse(show.stdout.join("\n")).layers).toEqual([["draft"], ["refine"]]);
    const list = testIo(dir);
    expect(await main(["workflow", "list", "--json"], list)).toBe(0);
    expect((JSON.parse(list.stdout.join("\n")) as { name: string }[]).map((w) => w.name)).toEqual(["two"]);
    expect(await main(["workflow", "run", "two"], testIo(dir))).toBe(1);
    expect(await main(["workflow", "frob", "two"], testIo(dir))).toBe(1);
    expect(await main(["workflow", "run", "two", "x", "--provider", "echo", "--concurrency", "0"], testIo(dir))).toBe(1);
  });

  it("lists nothing helpfully and reports a broken workflow file", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    const none = testIo(dir);
    expect(await main(["workflow", "list"], none)).toBe(0);
    expect(none.stdout.join("\n")).toContain("No workflows yet. forge init --template team adds one to start from");
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "broken.yaml"), "name: broken\nnodes: 5\n");
    const broken = testIo(dir);
    expect(await main(["workflow", "list"], broken)).toBe(1);
    expect(broken.stderr.join("\n")).toMatch(/warning: \.forge\/workflows\/broken\.yaml: /);
    expect(broken.stderr.join("\n")).not.toContain(dir);
  });
});

describe("init --template team", () => {
  it("installs a runnable team and workflow", async () => {
    const io = testIo(dir);
    expect(await main(["init", "--template", "team"], io)).toBe(0);
    const agents = testIo(dir);
    expect(await main(["agents", "--json"], agents)).toBe(0);
    expect(JSON.parse(agents.stdout.join("\n")).agents.map((a: { name: string }) => a.name).sort()).toEqual(["assistant", "critic", "lead", "researcher", "writer"]);
    const show = testIo(dir);
    expect(await main(["workflow", "show", "report"], show)).toBe(0);
    expect(show.stdout.join("\n")).toMatch(/step 3: write \(writer · [\w.:-]+/);
    const doctor = testIo(dir);
    expect(await main(["doctor"], doctor)).toBe(0);
    expect(await main(["init", "--template", "nope"], testIo(dir))).toBe(1);
    const run = testIo(dir);
    expect(await main(["workflow", "run", "report", "what is here?", "--provider", "echo", "--json"], run)).toBe(0);
    expect(JSON.parse(run.stdout.join("\n")).status).toBe("ok");
  });
});

describe("skills add/remove", () => {
  it("installs a skill folder into the project and removes it", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    const srcDir = join(dir, "incoming", "release-notes");
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes from merged PRs. Use when preparing a release.\n---\n# Release notes\nSteps.\n");
    const add = testIo(dir);
    expect(await main(["skills", "add", "incoming"], add)).toBe(0);
    expect(add.stdout.join("\n")).toContain("installed release-notes");
    const list = testIo(dir);
    await main(["skills", "list", "--json"], list);
    expect(JSON.parse(list.stdout.join("\n")).rows.find((r: { name: string }) => r.name === "release-notes").source).toBe("project");
    expect(await main(["skills", "remove", "release-notes"], testIo(dir))).toBe(0);
    expect(await main(["skills", "remove", "code-review"], testIo(dir))).toBe(1);
  });
});

describe("context command", () => {
  it("prints a context report for the latest trace", async () => {
    await main(["init"], testIo(dir));
    await main(["run", "--provider", "echo", "--json", "hello"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["context", "latest"], io)).toBe(0);
    const out = io.stdout.join("\n");
    expect(out).toContain("context report");
    expect(out).toContain("share of prompt tokens");
    expect(await main(["context", "trace_missing"], testIo(dir))).toBe(1);
  });
});

describe("mcp command", () => {
  it("lists configured servers and connects to list tools", async () => {
    const { writeFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    const none = testIo(dir);
    expect(await main(["mcp"], none)).toBe(0);
    expect(none.stdout.join("\n")).toContain("No MCP servers configured");
    const fake = join(process.cwd(), "src", "mcp", "__fixtures__", "fake-server.mjs");
    await writeFile(join(dir, ".forge", "mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fake] }, web: { type: "sse", url: "https://example.com/sse" } } }));
    const list = testIo(dir);
    expect(await main(["mcp", "list"], list)).toBe(0);
    expect(list.stdout.join("\n")).toContain("fake");
    expect(list.stderr.join("\n")).toContain("skipped MCP server web");
    const { vi } = await import("vitest");
    vi.stubEnv("FORGE_HOME", join(dir, "forge-home")); // trust decisions live outside the repo
    try {
      const untrusted = testIo(dir);
      expect(await main(["mcp", "list", "--connect", "--json"], untrusted)).toBe(1);
      expect(untrusted.stderr.join("\n")).toContain("not trusted yet");
      expect(await main(["mcp", "trust"], testIo(dir))).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("FORGE_HOME", join(dir, "forge-home"));
    const conn = testIo(dir);
    try {
      expect(await main(["mcp", "list", "--connect", "--json"], conn)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    const out = JSON.parse(conn.stdout.join("\n"));
    expect(out.connected).toEqual(["fake"]);
    expect(out.tools.map((t: { name: string }) => t.name)).toContain("fake__echo");
  });

  it("lists servers without starting them or printing expanded secrets", async () => {
    const { existsSync } = await import("node:fs");
    const { writeFile } = await import("node:fs/promises");
    const { vi } = await import("vitest");
    await main(["init"], testIo(dir));
    const marker = join(dir, "spawned.txt");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
    const server = { command: process.execPath, args: ["-e", script, "--token", "${FORGE_TEST_MCP_TOKEN}"], env: { API_KEY: "${FORGE_TEST_MCP_TOKEN}" } };
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { gh: server } }));
    vi.stubEnv("FORGE_TEST_MCP_TOKEN", "ghp_supersecret");
    try {
      for (const argv of [["mcp"], ["mcp", "list", "--json"]]) {
        const io = testIo(dir);
        expect(await main(argv, io)).toBe(0);
        const printed = io.stdout.join("\n");
        if (argv.includes("--json")) expect(printed).toContain("${FORGE_TEST_MCP_TOKEN}");
        expect(printed).toContain("gh");
        expect(printed).not.toContain("ghp_supersecret");
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("review fixes (CLI)", () => {
  it("validates --max-turns and --concurrency", async () => {
    await main(["init"], testIo(dir));
    expect(await main(["run", "--provider", "echo", "--max-turns", "abc", "x"], testIo(dir))).toBe(1);
    expect(await main(["run", "--provider", "echo", "--max-turns", "0", "x"], testIo(dir))).toBe(1);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "w.yaml"), "name: w\nnodes:\n  - id: a\n    agent: assistant\n");
    expect(await main(["workflow", "run", "w", "t", "--provider", "echo", "--concurrency", "abc"], testIo(dir))).toBe(1);
  });
});

describe("prune", () => {
  it("removes old traces and their run summaries but keeps the ledger", async () => {
    const { utimes, readdir } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    await main(["run", "--provider", "echo", "--json", "old run"], testIo(dir));
    const paths = workspacePaths(dir);
    const [oldTrace] = await readdir(paths.tracesDir);
    const past = new Date(Date.now() - 40 * 86_400_000);
    await utimes(join(paths.tracesDir, oldTrace!), past, past);
    await main(["run", "--provider", "echo", "--json", "new run"], testIo(dir));
    const dry = testIo(dir);
    expect(await main(["prune", "--older-than", "30d", "--dry-run"], dry)).toBe(0);
    expect(dry.stdout.join("")).toContain("would remove 1 trace(s), 1 run summaries");
    expect(await main(["prune", "--older-than", "30d"], testIo(dir))).toBe(0);
    const runs = testIo(dir);
    await main(["runs", "--json"], runs);
    expect(JSON.parse(runs.stdout.join("\n")).map((r: { task: string }) => r.task)).toEqual(["new run"]);
    const { CostLedger } = await import("../budget/index.js");
    expect(await new CostLedger(paths.ledgerFile).read()).toHaveLength(2);
    expect(await main(["prune", "--older-than", "soon"], testIo(dir))).toBe(1);
  });
});

describe("export command", () => {
  it("writes OTLP JSON for the latest trace and validates the endpoint", async () => {
    const { readFile } = await import("node:fs/promises");
    await main(["init"], testIo(dir));
    await main(["run", "--provider", "echo", "--json", "export me"], testIo(dir));
    const out = testIo(dir);
    expect(await main(["export", "latest", "--out", "trace.json"], out)).toBe(0);
    expect(out.stdout.join("")).toMatch(/wrote \d+ spans/);
    const payload = JSON.parse(await readFile(join(dir, "trace.json"), "utf8"));
    expect(payload.resourceSpans[0].scopeSpans[0].spans.length).toBeGreaterThan(1);
    const stdout = testIo(dir);
    expect(await main(["export", "latest"], stdout)).toBe(0);
    expect(JSON.parse(stdout.stdout.join("\n")).resourceSpans).toBeDefined();
    expect(await main(["export", "latest", "--endpoint", "ftp://x"], testIo(dir))).toBe(1);
    expect(await main(["export", "trace_nope"], testIo(dir))).toBe(1);
  });
});

describe("run command flags", () => {
  it("runs offline with every common flag and reports JSON", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    const argv = ["run", "hello there", "--provider", "echo", "--json", "--budget-usd", "1", "--max-turns", "3", "--cache-ttl", "1h", "--model", "claude-opus-5-5"];
    argv.push("--allow-write", "--allow-exec", "--yes", "--timeout", "30", "--context", "aggressive", "--agent", "assistant");
    expect(await main(argv, io)).toBe(0);
    const out = JSON.parse(io.stdout.join("\n")) as Record<string, unknown>;
    expect(out).toMatchObject({ status: "ok", turns: 1, modelCalls: 1 });
    expect(String(out["output"])).toContain("hello there");
    expect(String(out["traceId"])).toMatch(/^trace_/);
    expect(Number(out["costUsd"])).toBeGreaterThan(0);
  });

  it("prints a status line and rejects bad input with exit code 1", async () => {
    await main(["init"], testIo(dir));
    const io = testIo(dir);
    expect(await main(["run", "status please", "--provider", "echo", "--quiet"], io)).toBe(0);
    expect(io.stderr.join("\n")).toMatch(/ok · 1 turns · 1 model calls · .* · trace trace_/);
    for (const argv of [
      ["run", "--provider", "echo"],
      ["run", "x", "--provider", "bogus"],
      ["run", "x", "--provider", "echo", "--cache-ttl", "2h"],
      ["run", "x", "--provider", "echo", "--context", "nope"],
      ["run", "x", "--provider", "echo", "--agent", "ghost"],
      ["run", "x", "--provider", "echo", "--timeout", "0"],
    ]) {
      const bad = testIo(dir);
      expect(await main(argv, bad), argv.join(" ")).toBe(1);
      expect(bad.stderr.join("\n").length, argv.join(" ")).toBeGreaterThan(0);
    }
  });
});

describe("forge dashboard", () => {
  it("serves until stopped, checks --port and explains a busy port", async () => {
    await main(["init"], testIo(dir));
    const ctrl = new AbortController();
    const io = { ...testIo(dir), signal: ctrl.signal };
    const running = main(["dashboard", "--port", "0"], io);
    let url: string | undefined;
    for (let i = 0; i < 100 && !url; i++) {
      url = /→ (http:\/\/127\.0\.0\.1:\d+)/.exec(io.stdout.join("\n"))?.[1];
      if (!url) await new Promise((r) => setTimeout(r, 20));
    }
    expect(url).toBeDefined();
    expect((await fetch(`${url}/api/overview`)).status).toBe(200);
    // The same port again: a clear error instead of a stack.
    const busy = testIo(dir);
    expect(await main(["dashboard", "--port", String(new URL(url as string).port)], busy)).toBe(1);
    expect(busy.stderr.join("\n")).toMatch(/port \d+ on 127\.0\.0\.1 is in use \(another dashboard\?\): choose one with --port, or --port 0/);
    ctrl.abort();
    expect(await running).toBe(0);

    for (const port of ["abc", "70000", "1.5", " "]) {
      const bad = testIo(dir);
      expect(await main(["dashboard", "--port", port], bad), port).toBe(1);
      expect(bad.stderr.join("\n"), port).toContain("--port must be a whole number from 0 to 65535");
    }
    const stopped = new AbortController();
    stopped.abort();
    const warned = { ...testIo(dir), signal: stopped.signal };
    expect(await main(["dashboard", "--port", "0", "--provider", "echo"], warned)).toBe(0);
    expect(warned.stderr.join("\n")).toContain("--provider and --access only matter with --allow-runs");
  });
});
