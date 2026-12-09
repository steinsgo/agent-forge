import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../cli/format.js";
import { main } from "../cli/main.js";
import type { EventOf } from "../core/events.js";
import type { TraceResponse, WorkflowsResponse } from "../dashboard/api-types.js";
import { startDashboard, type DashboardHandle } from "../dashboard/server.js";
import { Forge } from "../forge.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { forgeMcpTools } from "../serve/forge-tools.js";
import type { ResolvedOutput } from "./workflow.js";

// Issue #2 end to end: final outputs (an edited post, a rendered cover) from the CLI, the dashboard
// (trace events, the image route) and forge mcp serve; `forge prune` takes the files with their trace.

/** A promote workflow whose cover needs no model JSON: it works with the offline echo provider. */
const ECHO_PROMOTE = `name: promote
nodes:
  - { id: draft, agent: assistant, prompt: "Write a post about: {{task}}" }
  - { id: review, agent: assistant, deps: [draft], prompt: "Edit: {{draft}}" }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}", kicker: Launch } }
outputs:
  - { node: review, label: Final post }
  - { node: cover, type: image, label: Cover }
`;

let dir: string;
let dash: DashboardHandle | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "forge-final-")));
});
afterEach(async () => {
  await dash?.close();
  dash = undefined;
  await rm(dir, { recursive: true, force: true });
});
function testIo(cwd: string): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { out: (s) => stdout.push(s), err: (s) => stderr.push(s), cwd, env: {}, color: false, stdout, stderr };
}
const until = async <T>(what: string, probe: () => Promise<T | undefined>): Promise<T> => {
  for (let i = 0; i < 200; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("final outputs from the CLI", () => {
  it("prints the post, says where the cover is, and lists them in JSON", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), ECHO_PROMOTE);
    const show = testIo(dir);
    expect(await main(["workflow", "show", "promote", "--provider", "echo"], show)).toBe(0);
    expect(show.stdout.join("\n")).toContain("cover (renders a cover)");
    expect(show.stdout.join("\n")).toContain("outputs: Final post ← review · Cover ← cover (image)");

    const io = testIo(dir);
    expect(await main(["workflow", "run", "promote", "Spring launch", "--provider", "echo"], io)).toBe(0);
    expect(io.stdout[0]).toBe("echo: Edit: echo: Write a post about: Spring launch");
    const where = io.stderr.find((l) => l.startsWith("Cover (cover): .forge/artifacts/"));
    expect(where).toMatch(/^Cover \(cover\): \.forge\/artifacts\/trace_[\w]+\/cover\.svg \(1080×1440\)$/);
    const file = join(dir, (where ?? "").replace(/^Cover \(cover\): /, "").replace(/ \(.*$/, ""));
    const svg = await readFile(file, "utf8");
    expect(svg).toMatch(/>Spring( launch)?<\/text>/);
    expect(svg).toContain(">Launch</text>");

    const json = testIo(dir);
    expect(await main(["workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json"], json)).toBe(0);
    const outputs = (JSON.parse(json.stdout.join("\n")) as { outputs: ResolvedOutput[] }).outputs;
    expect(outputs.map((o) => [o.label, o.status, o.type])).toEqual([
      ["Final post", "final", "text"],
      ["Cover", "final", "image"],
    ]);
  });

  it("forge init --template promo: a step that fails leaves what it was given, marked partial", async () => {
    const init = testIo(dir);
    expect(await main(["init", "--template", "promo"], init)).toBe(0);
    expect(init.stdout.join("\n")).toContain('forge workflow run promote "<what to promote>"');
    expect((await readdir(join(dir, ".forge", "agents"))).sort()).toEqual(["assistant.md", "copywriter.md", "designer.md", "editor.md"]);
    // The echo provider plans no cover JSON, so the cover step fails and the designer's answer stands in.
    const io = testIo(dir);
    expect(await main(["workflow", "run", "promote", "Spring launch", "--provider", "echo"], io)).toBe(1);
    expect(io.stdout.join("\n")).toContain("echo: Edit this draft into its final version (brief: Spring launch)");
    expect(io.stdout.join("\n")).toContain("echo: Plan the cover of this post");
    expect(io.stderr).toContain("Cover (cover): partial — cover failed: node cover-spec's output has no JSON object: the cover needs at least {\"title\": \"…\"}; printed: cover-spec's result instead");
    // Its eval suite gates on that: the cover is a stand-in, so the case fails (and no judge is paid for).
    expect(await readdir(join(dir, ".forge", "evals"))).toEqual(["promote-check.yaml"]);
    const ev = testIo(dir);
    expect(await main(["eval", "run", "promote-check", "--provider", "echo"], ev)).toBe(1);
    expect(ev.stderr.join("\n")).toMatch(/finalOutputs all: Cover is partial — cover failed/);
    expect(ev.stdout.join("\n")).toMatch(/launch\s+FAIL/);
  });
});

describe("final outputs in the dashboard", () => {
  it("are in the trace, and their images are served safely", async () => {
    expect(await main(["init", "--template", "promo"], testIo(dir))).toBe(0);
    const provider = new ScriptedProvider((req): string => {
      const system = req.system.map((b) => b.text).join("\n");
      if (system.includes("You design covers")) return '{"title": "春季上新", "subtitle": "全场八折", "kicker": "新品", "theme": "warm"}';
      if (system.includes("You edit drafts")) return "最终文案";
      return "草稿";
    });
    dash = await startDashboard({ root: dir, port: 0, userSkills: false, runs: { provider } } as never);
    const headers = { "content-type": "application/json", "x-forge-token": dash.token };

    const wfs = ((await (await fetch(`${dash.url}/api/workflows`)).json()) as WorkflowsResponse).workflows;
    const promote = wfs.find((w) => w.name === "promote");
    expect(promote?.outputs).toEqual([
      { node: "review", type: "text", label: "Final post" },
      { node: "cover", type: "image", label: "Cover" },
    ]);
    expect(promote?.nodes.find((n) => n.id === "cover")).toEqual({ id: "cover", render: "cover", deps: ["cover-spec"] });

    const started = await fetch(`${dash.url}/api/workflows/promote/runs`, { method: "POST", headers, body: JSON.stringify({ task: "春季上新" }) });
    expect(started.status).toBe(202);
    const { traceId } = (await started.json()) as { traceId: string };
    const trace = await until("the workflow to end", async () => {
      const t = (await (await fetch(`${dash!.url}/api/traces/${traceId}`)).json()) as TraceResponse;
      return t.events.some((e) => e.type === "workflow.end") ? t : undefined;
    });
    const start = trace.events.find((e): e is EventOf<"workflow.start"> => e.type === "workflow.start");
    expect(start?.outputs?.map((o) => o.node)).toEqual(["review", "cover"]);
    const coverDone = trace.events.find((e): e is EventOf<"workflow.node"> => e.type === "workflow.node" && e.node === "cover" && e.status === "ok");
    const art = coverDone?.artifacts?.[0];
    expect(art).toMatchObject({ path: `${traceId}/cover.svg`, mime: "image/svg+xml", width: 1080, height: 1440 });
    expect(trace.events.find((e) => e.type === "workflow.node" && e.node === "review" && e.status === "ok")).toMatchObject({ output: "最终文案" });

    const img = await fetch(`${dash.url}/api/artifacts/${art?.path}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/svg+xml");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    // Opened on its own, an SVG must not run script on the dashboard's origin (the control token lives there).
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    expect(img.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(img.headers.get("content-disposition")).toBe('inline; filename="cover.svg"');
    expect(await img.text()).toContain(">春季上新</text>");
    const download = await fetch(`${dash.url}/api/artifacts/${art?.path}?download`);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="cover.svg"');
    await download.arrayBuffer();

    for (const bad of ["..%2F..%2Fpackage.json", `${traceId}/..%2F..%2Fbudgets.json`, `${traceId}/cover.txt`, "..%2Fcover.svg", `${traceId}/.%2E%2Fcover.svg`]) {
      const res = await fetch(`${dash.url}/api/artifacts/${bad}`);
      expect(res.status, bad).toBe(400);
      await res.arrayBuffer();
    }
    const missing = await fetch(`${dash.url}/api/artifacts/${traceId}/nope.svg`);
    expect(missing.status).toBe(404);
    await missing.arrayBuffer();
    // A symlink planted in the artifacts folder is not followed.
    await writeFile(join(dir, "secret.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await symlink(join(dir, "secret.svg"), join(dir, ".forge", "artifacts", traceId, "planted.svg"));
    const planted = await fetch(`${dash.url}/api/artifacts/${traceId}/planted.svg`);
    expect(planted.status).toBe(403);
    await planted.arrayBuffer();
  });
});

describe("final outputs elsewhere", () => {
  it("forge mcp serve's run_workflow answers with the post and the cover's path", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), ECHO_PROMOTE);
    const forge = await Forge.open({ root: dir, provider: "echo", userSkills: false, bundledSkills: false });
    try {
      const served = await forgeMcpTools(forge);
      const r = await served.call("run_workflow", { workflow: "promote", task: "Spring launch" });
      expect(r.isError).toBe(false);
      expect(r.content).toContain("## Final post (review)\necho: Edit: echo: Write a post about: Spring launch");
      expect(r.content).toMatch(new RegExp(`## Cover \\(cover\\)\\n${join(dir, ".forge", "artifacts").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}[/\\\\]trace_\\w+[/\\\\]cover\\.svg \\(SVG, 1080×1440\\)`));
      const list = JSON.parse((await served.call("list_workflows", {})).content) as { workflows: { steps: unknown[]; outputs: unknown[] }[] };
      expect(list.workflows[0]?.steps).toContainEqual({ id: "cover", render: "cover", after: ["draft"] });
      expect(list.workflows[0]?.outputs).toEqual([
        { node: "review", type: "text", label: "Final post" },
        { node: "cover", type: "image", label: "Cover" },
      ]);
    } finally {
      await forge.close();
    }
  });

  it("forge prune removes a pruned trace's files, and never deletes through a symlinked folder", async () => {
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "promote.yaml"), ECHO_PROMOTE);
    const io = testIo(dir);
    expect(await main(["workflow", "run", "promote", "Spring launch", "--provider", "echo", "--json"], io)).toBe(0);
    const traceId = (JSON.parse(io.stdout.join("\n")) as { traceId: string }).traceId;
    const old = new Date(Date.now() - 40 * 86_400_000);
    await utimes(join(dir, ".forge", "traces", `${traceId}.jsonl`), old, old);
    const pruned = testIo(dir);
    expect(await main(["prune", "--older-than", "30d"], pruned)).toBe(0);
    expect(pruned.stdout.join("\n")).toMatch(/removed 1 trace\(s\), 2 run summaries, 1 trace file folder\(s\)/);
    expect(await readdir(join(dir, ".forge", "artifacts"))).toEqual([]);

    // A repository can ship .forge/traces as a link to anywhere: prune leaves what is behind it alone.
    const outside = await realpath(await mkdtemp(join(tmpdir(), "forge-outside-")));
    try {
      await writeFile(join(outside, "keep.jsonl"), "{}\n");
      await utimes(join(outside, "keep.jsonl"), old, old);
      await rm(join(dir, ".forge", "traces"), { recursive: true });
      await symlink(outside, join(dir, ".forge", "traces"));
      const again = testIo(dir);
      expect(await main(["prune", "--older-than", "30d"], again)).toBe(0);
      expect(again.stderr.join("\n")).toMatch(/skipped: .*traces is a symlink/);
      expect(await readdir(outside)).toEqual(["keep.jsonl"]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
