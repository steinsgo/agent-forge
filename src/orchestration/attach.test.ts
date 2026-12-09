import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent, type AgentSpec } from "../agents/index.js";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import { EventBus, type EventOf, type ForgeEvent } from "../core/events.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { fileArtifactStore, readArtifact } from "./artifacts.js";
import { buildWorkflow, parseWorkflowFile } from "./workflow-file.js";

// Issue #5: existing workspace images (screenshots, an exported diagram) handed over as final outputs:
// copied into the run as they are, in the order given, next to what the run made.

const svg = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><title>${label}</title></svg>`;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]);

const LAUNCH = `
name: launch
nodes:
  - { id: draft, agent: copywriter }
  - { id: review, agent: editor, deps: [draft] }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}" } }
  - id: screenshots
    attach: [docs/trace.png, docs/flow.svg]
outputs:
  - { node: review, label: Final post }
  - { node: cover, type: image, label: Cover }
  - { node: screenshots, type: image, label: Screenshots }
`;

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-attach-")));
  await mkdir(join(dir, ".forge"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, "docs", "trace.png"), PNG);
  await writeFile(join(dir, "docs", "flow.svg"), svg("flow v1"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup() {
  const provider = new ScriptedProvider((req) => (/^\[(\w+)\]/.exec(req.system[0]?.text ?? "")?.[1] === "editor" ? "the final post" : "the draft"));
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  return { runtime: new AgentRuntime({ provider, bus }), events, artifacts: fileArtifactStore({ root: dir, forgeDir: join(dir, ".forge") }) };
}
const agent = (name: string): AgentSpec => defineAgent({ name, instructions: `[${name}] You are ${name}.` });
const run = (yaml = LAUNCH) => {
  const { runtime, events, artifacts } = setup();
  return buildWorkflow(parseWorkflowFile(yaml), agent).run(runtime, "Spring launch", { artifacts }).then((r) => ({ r, events }));
};

describe("attach steps", () => {
  it("return the post, the rendered cover and existing screenshots in the order chosen", async () => {
    const { r, events } = await run();
    expect(r.status).toBe("ok");
    expect(r.outputs?.map((o) => [o.label, o.status, o.type])).toEqual([
      ["Final post", "final", "text"],
      ["Cover", "final", "image"],
      ["Screenshots", "final", "image"],
    ]);
    const shots = r.outputs?.[2]?.artifacts ?? [];
    expect(shots.map((a) => [a.path, a.mime])).toEqual([
      [`${r.traceId}/screenshots-1-trace.png`, "image/png"],
      [`${r.traceId}/screenshots-2-flow.svg`, "image/svg+xml"],
    ]);
    expect(r.nodes["screenshots"]?.output).toMatch(/^attached 2 of 2: /);
    const ok = events.find((e): e is EventOf<"workflow.node"> => e.type === "workflow.node" && e.node === "screenshots" && e.status === "ok");
    expect(ok?.artifacts?.map((a) => a.path.split("/")[1])).toEqual(["screenshots-1-trace.png", "screenshots-2-flow.svg"]);
  });

  it("keep the copy the run took when the source file changes later", async () => {
    const { r } = await run();
    await writeFile(join(dir, "docs", "flow.svg"), svg("flow v2"));
    const kept = await readArtifact(dir, join(dir, ".forge"), `${r.traceId}/screenshots-2-flow.svg`);
    expect(kept?.data.toString("utf8")).toContain("flow v1");
  });

  it("take files of any age (unlike an agent's file: output, which must be written by its step)", async () => {
    const old = new Date(Date.now() - 365 * 86_400_000);
    await utimes(join(dir, "docs", "flow.svg"), old, old);
    const { r } = await run();
    expect(r.outputs?.[2]?.artifacts).toHaveLength(2);
  });

  it("name each file that cannot be attached and still hand over the rest", async () => {
    await writeFile(join(dir, "docs", "fake.png"), "not a png at all");
    const outside = await realpath(await mkdtemp(join(tmpdir(), "forge-outside-")));
    try {
      await writeFile(join(outside, "x.svg"), svg("outside"));
      await symlink(join(outside, "x.svg"), join(dir, "docs", "linked.svg"));
      const yaml = LAUNCH.replace("attach: [docs/trace.png, docs/flow.svg]", "attach: [docs/missing.png, docs/flow.svg, docs/fake.png, docs/linked.svg]");
      const { r, events } = await run(yaml);
      expect(r.status).toBe("ok");
      const shots = r.outputs?.[2];
      expect(shots).toMatchObject({ status: "final", artifacts: [{ path: `${r.traceId}/screenshots-2-flow.svg` }] });
      expect(shots?.unattached?.map((u) => u.file)).toEqual(["docs/missing.png", "docs/fake.png", "docs/linked.svg"]);
      expect(shots?.unattached?.[0]?.reason).toBe("no such file: docs/missing.png");
      expect(shots?.unattached?.[1]?.reason).toMatch(/not a PNG/);
      expect(shots?.unattached?.[2]?.reason).toMatch(/escapes|outside/);
      // The post and the cover are not affected.
      expect(r.outputs?.slice(0, 2).map((o) => o.status)).toEqual(["final", "final"]);
      const ok = events.find((e): e is EventOf<"workflow.node"> => e.type === "workflow.node" && e.node === "screenshots" && e.status === "ok");
      expect(ok?.unattached?.map((u) => u.file)).toEqual(["docs/missing.png", "docs/fake.png", "docs/linked.svg"]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("fail the step only when no file can be attached, naming each one; the other outputs stand", async () => {
    const yaml = LAUNCH.replace("attach: [docs/trace.png, docs/flow.svg]", "attach: [docs/a.png, docs/b.svg]");
    const { r } = await run(yaml);
    expect(r.nodes["screenshots"]?.status).toBe("error");
    expect(r.nodes["screenshots"]?.error).toMatch(/no file could be attached: docs\/a\.png: .*; docs\/b\.svg: /);
    expect(r.outputs?.map((o) => [o.label, o.status])).toEqual([
      ["Final post", "final"],
      ["Cover", "final"],
      ["Screenshots", "missing"],
    ]);
  });

  it("are checked when the workflow is read", () => {
    const base = "name: w\nnodes:\n  - { id: a, agent: x }\n";
    const bad = (extra: string) => () => parseWorkflowFile(base + extra);
    expect(bad("  - { id: s, attach: [] }")).toThrow(/list of image paths/);
    expect(bad("  - { id: s, attach: [../secret.png] }")).toThrow(/relative \.png or \.svg path/);
    expect(bad("  - { id: s, attach: [/etc/x.svg] }")).toThrow(/relative \.png or \.svg path/);
    expect(bad("  - { id: s, attach: [notes.txt] }")).toThrow(/relative \.png or \.svg path/);
    expect(bad("  - { id: s, agent: x, attach: [a.png] }")).toThrow(/no agent or prompt/);
    expect(bad("  - { id: s, attach: [a.png], render: { template: cover, fields: { title: T } } }")).toThrow(/either renders an image or attaches files/);
    expect(bad(`  - { id: s, attach: [${Array.from({ length: 21 }, (_, i) => `f${i}.png`).join(", ")}] }`)).toThrow(/at most 20/);
    expect(bad("  - { id: s, attach: [a.png] }\noutputs: [{ node: s, type: image, file: b.png }]")).toThrow(/attach: list/);
    expect(parseWorkflowFile(`${base}  - { id: s, attach: docs/one.svg }`).nodes[1]?.attach).toEqual(["docs/one.svg"]);
  });
});

describe("attach steps from the CLI", () => {
  it("print where each attached image is, and the ones that were not", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(
      join(dir, ".forge", "workflows", "kit.yaml"),
      "name: kit\nnodes:\n  - { id: post, agent: assistant }\n  - id: shots\n    attach: [docs/trace.png, docs/gone.svg]\noutputs:\n  - post\n  - { node: shots, type: image, label: Screenshots }\n",
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: Io = { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd: dir, env: {}, color: false };
    expect(await main(["workflow", "show", "kit", "--provider", "echo"], io)).toBe(0);
    expect(stdout.join("\n")).toContain("shots (attaches 2 files)");
    expect(await main(["workflow", "run", "kit", "Launch", "--provider", "echo"], io)).toBe(0);
    expect(stderr.find((l) => l.startsWith("Screenshots (shots): .forge/artifacts/"))).toMatch(/shots-1-trace\.png \(3×2\)$/);
    expect(stderr.find((l) => l.includes("not attached"))).toMatch(/^Screenshots \(shots\): not attached: docs\/gone\.svg — /);
    const file = (stderr.find((l) => l.startsWith("Screenshots (shots): .forge/")) ?? "").replace(/^Screenshots \(shots\): /, "").replace(/ \(.*$/, "");
    expect(Buffer.from(await readFile(join(dir, file))).subarray(0, 4).toString("hex")).toBe("89504e47");
  });
});
