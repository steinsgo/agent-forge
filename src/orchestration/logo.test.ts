import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRuntime, defineAgent, type AgentSpec } from "../agents/index.js";
import { EventBus } from "../core/events.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { fileArtifactStore } from "./artifacts.js";
import { renderCardSvg } from "./cards.js";
import { renderCoverSvg } from "./cover.js";
import { coverLogo, coverLogoFromDataUri, LOGO_MAX_BYTES } from "./logo.js";
import { buildWorkflow, parseWorkflowFile, workflowFileProblems } from "./workflow-file.js";
import { createDashboardApi } from "../dashboard/server.js";
import { workspacePaths } from "../storage/workspace.js";

// A brand logo on covers and cards: a workspace PNG or SVG named in the workflow file (never by a model).

const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#f24"/></svg>';
const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const imageOf = (svg: string) => /<image href="([^"]+)" x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/.exec(svg);

describe("coverLogo", () => {
  it("takes a PNG or an SVG of at most 256 KB, as a data: URI with its size", () => {
    const svg = coverLogo(Buffer.from(LOGO_SVG));
    expect(svg).toMatchObject({ width: 120, height: 40 });
    expect(svg.href).toBe(`data:image/svg+xml;base64,${Buffer.from(LOGO_SVG).toString("base64")}`);
    expect(coverLogo(PNG_1x1)).toMatchObject({ width: 1, height: 1, href: expect.stringMatching(/^data:image\/png;base64,/) });
    expect(() => coverLogo(Buffer.from("GIF89a…"))).toThrow(/not a PNG or SVG image/);
    expect(() => coverLogo(Buffer.alloc(LOGO_MAX_BYTES + 1))).toThrow(/larger than 256 KB/);
    expect(coverLogoFromDataUri(`data:image/png;base64,${PNG_1x1.toString("base64")}`).width).toBe(1);
    for (const bad of ["data:text/html;base64,PGI+", "https://example.com/logo.png", 'data:image/png;base64,AAA" onload="x']) expect(() => coverLogoFromDataUri(bad)).toThrow(/must be a PNG or SVG image/);
  });

  it("goes top right on a cover, and the kicker keeps clear of it", () => {
    const logo = coverLogo(Buffer.from(LOGO_SVG));
    const svg = renderCoverSvg({ title: "T", kicker: "K".repeat(40) }, { width: 1000, height: 1000 }, { logo });
    const m = imageOf(svg);
    expect(m?.[1]).toBe(logo.href);
    const [x, y, w, h] = [Number(m?.[2]), Number(m?.[3]), Number(m?.[4]), Number(m?.[5])];
    expect(x + w).toBeCloseTo(920, 0); // the right padding (8%)
    expect(y).toBeGreaterThanOrEqual(80);
    expect(w / h).toBeCloseTo(3, 1);
    const pill = Number(/<rect x="80" y="80" width="([\d.]+)"/.exec(svg)?.[1]);
    expect(80 + pill).toBeLessThan(x);
  });

  it("goes bottom right on a card, and the points stop above it", () => {
    const logo = coverLogo(PNG_1x1);
    const { svg } = renderCardSvg({ points: ["one", "two"] }, { index: 1, count: 1 }, { footer: "f" }, { width: 1000, height: 1000 }, { logo });
    const m = imageOf(svg);
    expect(Number(m?.[2]) + Number(m?.[4])).toBeCloseTo(920, 0);
    expect(Number(m?.[3]) + Number(m?.[5])).toBeLessThanOrEqual(930);
  });
});

describe("workflow render steps with fields.logo", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "forge-logo-")));
    await mkdir(join(dir, ".forge"), { recursive: true });
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets", "logo.svg"), LOGO_SVG);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const yaml = (logo: string) => `name: post
nodes:
  - { id: draft, agent: writer }
  - id: cover
    deps: [draft]
    render: { template: cover, fields: { title: "{{task}}", logo: ${logo} } }
  - id: cards
    deps: [draft]
    render: { template: cards, from: draft, fields: { logo: ${logo} } }
outputs:
  - { node: cover, type: image }
  - { node: cards, type: image }
`;
  const run = (text: string) => {
    const runtime = new AgentRuntime({ provider: new ScriptedProvider(() => "- one\n- two"), bus: new EventBus() });
    const artifacts = fileArtifactStore({ root: dir, forgeDir: join(dir, ".forge") });
    const agent = (name: string): AgentSpec => defineAgent({ name, instructions: `You are ${name}.` });
    return buildWorkflow(parseWorkflowFile(text), agent).run(runtime, "Spring", { artifacts });
  };

  it("draw the workspace's logo on the cover and on every card", async () => {
    const r = await run(yaml("assets/logo.svg"));
    expect(r.status).toBe("ok");
    for (const o of r.outputs ?? []) {
      for (const a of o.artifacts ?? []) expect(imageOf(await readFile(join(dir, ".forge", "artifacts", a.path), "utf8"))?.[1]).toBe(`data:image/svg+xml;base64,${Buffer.from(LOGO_SVG).toString("base64")}`);
    }
  });

  it("fail the step, saying why, when the logo cannot be read; and check the path when the file is read", async () => {
    const missing = await run(yaml("assets/nope.png"));
    expect(missing.nodes["cover"]).toMatchObject({ status: "error", error: "no such file: assets/nope.png (checked before the run started: no step ran)" });
    // Found before the run started: the agent step did not run (and cost nothing).
    expect(missing.nodes["draft"]).toMatchObject({ status: "skipped", error: "not started: cover, cards cannot run" });
    expect(missing.modelCalls).toBe(0);
    await writeFile(join(dir, "outside.svg"), LOGO_SVG);
    await symlink(join(dir, "..", "x.svg"), join(dir, "assets", "away.svg")).catch(() => undefined);
    const away = await run(yaml("assets/away.svg"));
    expect(away.nodes["cover"]?.status).toBe("error");
    await writeFile(join(dir, "assets", "big.png"), Buffer.concat([PNG_1x1, Buffer.alloc(LOGO_MAX_BYTES)]));
    expect((await run(yaml("assets/big.png"))).nodes["cover"]?.error).toMatch(/larger than 256 KB/);
    for (const bad of ["/etc/logo.png", "../logo.png", "'{{draft}}.png'", "logo.gif"]) expect(() => parseWorkflowFile(yaml(bad)), bad).toThrow(/fields\.logo must be a relative \.png or \.svg path inside the workspace/);
  });

  it("are reported as workspace problems before anyone runs them (forge doctor, the dashboard)", async () => {
    expect(await workflowFileProblems(parseWorkflowFile(yaml("assets/logo.svg")), dir)).toEqual([]);
    expect(await workflowFileProblems(parseWorkflowFile(yaml("assets/nope.png")), dir)).toEqual([
      "step cover: its logo cannot be used: no such file: assets/nope.png",
      "step cards: its logo cannot be used: no such file: assets/nope.png",
    ]);
    await mkdir(join(dir, ".forge", "workflows"), { recursive: true });
    await writeFile(join(dir, ".forge", "workflows", "post.yaml"), yaml("assets/nope.png"));
    const problems = (await createDashboardApi(workspacePaths(dir)).overview()).problems;
    expect(problems.filter((p) => p.area === "workflows").map((p) => [p.file, p.message])).toEqual([
      [".forge/workflows/post.yaml", "workflow post: step cover: its logo cannot be used: no such file: assets/nope.png"],
      [".forge/workflows/post.yaml", "workflow post: step cards: its logo cannot be used: no such file: assets/nope.png"],
    ]);
  });
});
