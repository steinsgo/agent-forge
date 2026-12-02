import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "../core/errors.js";
import { loadBudgetPolicy, saveBudgetPolicy, validateBudgetPolicy, type BudgetPolicy } from "./index.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "forge-budget-policy-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const policy: BudgetPolicy = {
  limits: [
    { id: "per-run", scope: "run", maxUsd: 0.5, maxTokens: 200_000 },
    { scope: "trace", maxUsd: 2, warnAt: 0.5 },
    { id: "writer-daily", scope: "agent", agent: "writer", maxUsd: 1, window: "day" },
    { scope: "agent", maxTokens: 1_000_000, window: "month" },
    { id: "global", scope: "global", maxUsd: 50, window: "month", warnAt: 1 },
  ],
};

describe("validateBudgetPolicy", () => {
  it("accepts a valid policy and returns a normalized copy", () => {
    const valid = validateBudgetPolicy(JSON.parse(JSON.stringify(policy)));
    expect(valid).toEqual(policy);
    expect(valid).not.toBe(policy);
    expect(validateBudgetPolicy({ limits: [] })).toEqual({ limits: [] });
    // Field order is canonical (id first) so saved files diff cleanly.
    expect(Object.keys(validateBudgetPolicy({ limits: [{ maxUsd: 1, scope: "run", id: "x" }] }).limits[0] ?? {})).toEqual([
      "id", "scope", "maxUsd",
    ]);
    // Run/trace limits accept (and ignore) a window.
    expect(validateBudgetPolicy({ limits: [{ scope: "run", maxUsd: 1, window: "day" }] }).limits[0]?.window).toBe("day");
  });

  const cases: Array<[string, unknown, RegExp]> = [
    ["null", null, /^invalid budget policy: policy must be an object like \{"limits": \[\.\.\.\]\} \(got null\)$/],
    ["an array", [], /policy must be an object .*\(got an array\)/],
    ["missing limits", {}, /^invalid budget policy: limits must be an array \(got undefined\)$/],
    ["limits object", { limits: {} }, /limits must be an array \(got an object\)/],
    ["unknown top-level field", { limits: [], version: 2 }, /^invalid budget policy: version is not a known field \(allowed: limits\)$/],
    ["non-object limit", { limits: ["run"] }, /^invalid budget policy: limits\[0\] must be an object \(got "run"\)$/],
    ["missing scope", { limits: [{ maxUsd: 1 }] }, /limits\[0\]\.scope must be one of run, trace, agent, global \(got undefined\)/],
    ["unknown scope", { limits: [{ scope: "session", maxUsd: 1 }] }, /limits\[0\]\.scope must be one of .* \(got "session"\)/],
    ["no maximum", { limits: [{ scope: "global", window: "day" }] }, /^invalid budget policy: limits\[0\] needs maxUsd and\/or maxTokens$/],
    ["negative maxUsd", { limits: [{ scope: "run", maxUsd: -1 }] }, /limits\[0\]\.maxUsd must be a positive number \(got -1\)/],
    ["zero maxUsd", { limits: [{ scope: "run", maxUsd: 0 }] }, /maxUsd must be a positive number \(got 0\)/],
    ["string maxUsd", { limits: [{ scope: "run", maxUsd: "5" }] }, /maxUsd must be a positive number \(got "5"\)/],
    ["fractional maxTokens", { limits: [{ scope: "run", maxTokens: 10.5 }] }, /maxTokens must be a positive integer \(got 10\.5\)/],
    ["unknown window", { limits: [{ scope: "global", maxUsd: 1, window: "week" }] }, /window must be one of all, day, month \(got "week"\)/],
    ["percent warnAt", { limits: [{ scope: "run", maxUsd: 1, warnAt: 80 }] }, /limits\[0\]\.warnAt must be a fraction in \(0, 1\] \(got 80\)/],
    ["zero warnAt", { limits: [{ scope: "run", maxUsd: 1, warnAt: 0 }] }, /warnAt must be a fraction in \(0, 1\] \(got 0\)/],
    ["agent on run scope", { limits: [{ scope: "run", maxUsd: 1, agent: "x" }] }, /limits\[0\]\.agent is only valid with scope "agent" \(scope is "run"\)/],
    ["empty agent", { limits: [{ scope: "agent", maxUsd: 1, agent: "" }] }, /limits\[0\]\.agent must be a non-empty string \(got ""\)/],
    ["typo field", { limits: [{ scope: "run", maxUSD: 1 }] }, /limits\[0\]\.maxUSD is not a known field \(allowed: id, scope, agent, maxUsd, maxTokens, window, warnAt\)/],
    ["blank id", { limits: [{ id: " ", scope: "run", maxUsd: 1 }] }, /limits\[0\]\.id must be a non-empty string \(got " "\)/],
    [
      "duplicate id",
      { limits: [{ id: "cap", scope: "run", maxUsd: 1 }, { id: "cap", scope: "trace", maxUsd: 2 }] },
      /limits\[1\]\.id "cap" is already used by another limit/,
    ],
    ["error in a later limit", { limits: [{ scope: "run", maxUsd: 1 }, { scope: "trace", maxTokens: -5 }] }, /limits\[1\]\.maxTokens/],
  ];

  it.each(cases)("rejects %s", (_name, input, message) => {
    expect(() => validateBudgetPolicy(input)).toThrow(ValidationError);
    expect(() => validateBudgetPolicy(input)).toThrow(message);
  });
});

describe("loadBudgetPolicy / saveBudgetPolicy", () => {
  it("round-trips through pretty JSON, creating parent directories atomically", async () => {
    const file = join(dir, "project", ".forge", "budgets.json");
    await saveBudgetPolicy(file, policy);
    expect(await readFile(file, "utf8")).toBe(JSON.stringify(policy, null, 2) + "\n");
    expect(await loadBudgetPolicy(file)).toEqual(policy);
    expect(await readdir(dirname(file))).toEqual(["budgets.json"]); // no temp files left behind

    const tighter: BudgetPolicy = { limits: [{ scope: "global", maxUsd: 5 }] };
    await saveBudgetPolicy(file, tighter);
    expect(await loadBudgetPolicy(file)).toEqual(tighter);
  });

  it("treats a missing or blank file as no limits", async () => {
    expect(await loadBudgetPolicy(join(dir, "nope", "budgets.json"))).toEqual({ limits: [] });
    const blank = join(dir, "blank.json");
    await writeFile(blank, "  \n", "utf8");
    expect(await loadBudgetPolicy(blank)).toEqual({ limits: [] });
  });

  it("names the file when its content is invalid", async () => {
    const file = join(dir, "budgets.json");
    await writeFile(file, "{ limits: [", "utf8");
    await expect(loadBudgetPolicy(file)).rejects.toThrow(ValidationError);
    await expect(loadBudgetPolicy(file)).rejects.toThrow(`${file}: invalid JSON`);

    await writeFile(file, JSON.stringify({ limits: [{ scope: "run", maxUsd: -2 }] }), "utf8");
    await expect(loadBudgetPolicy(file)).rejects.toThrow(
      `${file}: invalid budget policy: limits[0].maxUsd must be a positive number (got -2)`,
    );
  });

  it("refuses to save an invalid policy", async () => {
    const file = join(dir, "budgets.json");
    await expect(saveBudgetPolicy(file, { limits: [{ scope: "run" }] })).rejects.toThrow(/needs maxUsd and\/or maxTokens/);
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
