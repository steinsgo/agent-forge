import { BudgetGuard, CostLedger, LEDGER_GROUP_BYS, loadBudgetPolicy, saveBudgetPolicy, simulatedSpend, summarizeLedger, unpricedCalls, type BudgetLimit, type LedgerGroupBy } from "../budget/index.js";
import { ValidationError } from "../core/errors.js";
import { totalInputTokens } from "../core/types.js";
import { join } from "node:path";
import { loadPricingFile } from "../pricing/file.js";
import { formatUsd, hasPrice } from "../pricing/models.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { formatDuration, formatPct, formatTokens, style, table } from "./format.js";

export const ledgerCommand: Command = {
  usage: "ledger [--by agent|model|day|trace|run|hour] [--since 7d|date] [--until date] [--agent name] [--model id]",
  summary: "Cost, token and prompt-cache statistics from the ledger",
  options: { by: { type: "string" }, since: { type: "string" }, until: { type: "string" }, agent: { type: "string" }, model: { type: "string" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const by = (args.values["by"] as string | undefined) ?? "agent";
    if (!(LEDGER_GROUP_BYS as readonly string[]).includes(by)) throw new ValidationError(`--by must be one of ${LEDGER_GROUP_BYS.join(", ")}`);
    const filter: Record<string, string> = {};
    for (const k of ["since", "until", "agent", "model"]) if (typeof args.values[k] === "string") filter[k] = args.values[k] as string;
    const entries = await new CostLedger(paths.ledgerFile).read(filter);
    const summary = summarizeLedger(entries, by as LedgerGroupBy);
    const unpriced = unpricedCalls(entries);
    const simulated = simulatedSpend(entries);
    if (args.values["json"]) {
      printJson(io, { ...summary, ...(unpriced.length ? { unpriced } : {}), ...(simulated.calls ? { simulated } : {}) });
      return 0;
    }
    if (entries.length === 0) {
      io.out("Ledger is empty — no model calls recorded yet.");
      return 0;
    }
    const row = (r: typeof summary.totals, label?: string) => [
      label ?? r.key,
      String(r.calls),
      formatTokens(r.usage.inputTokens),
      formatTokens(r.usage.cacheReadTokens),
      formatTokens(r.usage.cacheWriteTokens),
      formatTokens(r.usage.outputTokens),
      formatPct(r.cacheHitRate),
      formatUsd(r.cacheSavingsUsd),
      formatUsd(r.costUsd),
      formatDuration(r.avgLatencyMs),
    ];
    io.out(
      table(
        [by, "calls", "input", "cache read", "cache write", "output", "cache hit", "cache saved", "cost", "avg latency"],
        [...summary.rows.map((r) => row(r)), row(summary.totals, style(io, "bold", "TOTAL"))],
      ),
    );
    io.out(style(io, "gray", `${formatTokens(totalInputTokens(summary.totals.usage) + summary.totals.usage.outputTokens)} tokens across ${summary.totals.calls} calls (list prices).`));
    if (simulated.calls) {
      io.out(
        style(io, "yellow", `${simulated.calls} of these calls (${formatUsd(simulated.costUsd)}) ${simulated.calls === 1 ? "was" : "were"} simulated by an offline provider (--provider echo, scripted): not real spend, though budgets count them.`),
      );
    }
    if (unpriced.length) {
      const calls = unpriced.reduce((n, u) => n + u.calls, 0);
      // A model priced since then: its new calls are priced, the recorded ones stay $0.
      const prices = (await loadPricingFile(join(paths.forgeDir, "pricing.json"))).models;
      const pricedNow = new Set(unpriced.filter((u) => hasPrice(u.model, prices)).map((u) => u.model));
      const advice = pricedNow.size === unpriced.length ? "" : pricedNow.size ? "; add the others to .forge/pricing.json" : "; add them to .forge/pricing.json";
      io.out(
        style(io, "yellow", `costs incomplete: ${calls} call(s) had no price and count as $0 — ${unpriced.map((u) => `${u.model} (${u.calls}${pricedNow.has(u.model) ? ", priced now" : ""})`).join(", ")}${advice}`),
      );
    }
    return 0;
  },
};

export const budgetCommand: Command = {
  usage: "budget [show|set|rm] [--id id] [--scope run|trace|agent|global] [--max-usd n] [--max-tokens n] [--window day|month|all] [--agent name] [--warn-at 0.8]",
  summary: "Show budget limits with current usage, or add/update/remove a limit",
  options: {
    id: { type: "string" },
    scope: { type: "string" },
    "max-usd": { type: "string" },
    "max-tokens": { type: "string" },
    window: { type: "string" },
    agent: { type: "string" },
    "warn-at": { type: "string" },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const action = args.positionals[0] ?? "show";
    const policy = await loadBudgetPolicy(paths.budgetsFile);
    if (action === "set") {
      const scope = args.values["scope"] as BudgetLimit["scope"] | undefined;
      if (!scope) throw new ValidationError("budget set needs --scope");
      const limit: Record<string, unknown> = { scope };
      const id = (args.values["id"] as string | undefined) ?? `${scope}${args.values["agent"] ? `-${String(args.values["agent"])}` : ""}${args.values["window"] ? `-${String(args.values["window"])}` : ""}`;
      limit["id"] = id;
      if (args.values["max-usd"] !== undefined) limit["maxUsd"] = Number(args.values["max-usd"]);
      if (args.values["max-tokens"] !== undefined) limit["maxTokens"] = Number(args.values["max-tokens"]);
      if (args.values["window"] !== undefined) limit["window"] = args.values["window"];
      if (args.values["agent"] !== undefined) limit["agent"] = args.values["agent"];
      if (args.values["warn-at"] !== undefined) limit["warnAt"] = Number(args.values["warn-at"]);
      const limits = policy.limits.filter((l) => l.id !== id);
      limits.push(limit as unknown as BudgetLimit);
      await saveBudgetPolicy(paths.budgetsFile, { limits });
      io.out(`Saved limit "${id}" to ${paths.budgetsFile}`);
      return 0;
    }
    if (action === "rm") {
      const id = (args.values["id"] as string | undefined) ?? args.positionals[1];
      if (!id) throw new ValidationError("budget rm needs an id");
      const limits = policy.limits.filter((l) => l.id !== id);
      if (limits.length === policy.limits.length) throw new ValidationError(`no limit with id "${id}"`);
      await saveBudgetPolicy(paths.budgetsFile, { limits });
      io.out(`Removed limit "${id}"`);
      return 0;
    }
    if (action !== "show") throw new ValidationError(`unknown budget action "${action}"`);
    const guard = new BudgetGuard(policy);
    guard.seed(await new CostLedger(paths.ledgerFile).read());
    const status = guard.status();
    if (args.values["json"]) {
      printJson(io, { limits: policy.limits, status });
      return 0;
    }
    if (policy.limits.length === 0) {
      io.out("No budget limits. Add one: forge budget set --scope run --max-usd 0.5");
      return 0;
    }
    io.out(
      table(
        ["id", "scope", "window", "max $", "max tokens", "warn at"],
        policy.limits.map((l, i) => [
          l.id ?? `${l.scope}#${i}`,
          l.scope + (l.agent ? `:${l.agent}` : ""),
          l.window ?? "all",
          l.maxUsd !== undefined ? formatUsd(l.maxUsd) : "-",
          l.maxTokens !== undefined ? formatTokens(l.maxTokens) : "-",
          formatPct(l.warnAt ?? 0.8),
        ]),
      ),
    );
    const persistent = status.filter((s) => s.scope === "agent" || s.scope === "global");
    if (persistent.length) {
      io.out("");
      io.out(
        table(
          ["limit", "bucket", "used", "limit", "%", "state"],
          persistent.map((s) => [
            s.limitId,
            s.key,
            s.metric === "usd" ? formatUsd(s.used) : formatTokens(s.used),
            s.metric === "usd" ? formatUsd(s.limit) : formatTokens(s.limit),
            `${s.pct.toFixed(0)}%`,
            style(io, s.state === "ok" ? "green" : s.state === "warn" ? "yellow" : "red", s.state),
          ]),
        ),
      );
    }
    return 0;
  },
};
