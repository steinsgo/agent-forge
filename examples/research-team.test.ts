import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listRuns, readTrace, workspacePaths } from "../src/index.js";
import { runResearchTeam, scriptedBrain } from "./research-team.js";

describe("research-team example (offline)", () => {
  it("delegates to two workers using real file tools and records a trace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "forge-example-"));
    await cp(resolve("src"), join(dir, "src"), { recursive: true });
    try {
      const r = await runResearchTeam(scriptedBrain(), dir);
      expect(r.result.status).toBe("ok");
      expect(r.result.output).toContain("# Repository report");
      expect(r.result.output).toMatch(/Found \d+ modules: .*agents/);
      expect(r.result.output).toMatch(/test suites across \d+ colocated/);
      expect(r.modelCalls).toBe(9);
      const paths = workspacePaths(dir);
      const runs = await listRuns(paths);
      expect(runs.map((x) => x.agent).sort()).toEqual(["auditor", "cartographer", "lead"]);
      const events = await readTrace(paths, r.traceId);
      expect(events.filter((e) => e.type === "agent.delegate")).toHaveLength(2);
      expect(events.filter((e) => e.type === "tool.call").map((e) => (e.type === "tool.call" ? e.tool : "")).sort()).toEqual(
        ["delegate", "delegate", "list_files", "read_file", "search_text", "search_text"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
