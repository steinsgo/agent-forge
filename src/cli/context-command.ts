import { contextTraceReport } from "../context/trace-report.js";
import { listRuns, readTrace } from "../tracing/recorder.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { formatPct, formatTokens, style, table } from "./format.js";

export const contextCommand: Command = {
  usage: "context [traceId|latest]",
  summary: "Where did the prompt tokens go? Per-call context composition, cache hit rate and savings tips",
  async run(args, io) {
    const paths = resolvePaths(args, io);
    let id = args.positionals[0] ?? "latest";
    if (id === "latest") {
      const [last] = await listRuns(paths, { limit: 1, rootOnly: true });
      if (!last) {
        io.err("No runs recorded yet.");
        return 1;
      }
      id = last.traceId;
    }
    const events = await readTrace(paths, id);
    if (events.length === 0) {
      io.err(`No events for trace ${id}`);
      return 1;
    }
    const report = contextTraceReport(id, events);
    if (args.values["json"]) {
      printJson(io, report);
      return 0;
    }
    io.out(style(io, "bold", `context report · trace ${id} · ${report.calls} model calls · peak ~${formatTokens(report.peakEstTokens)} tokens (est.)`));
    const groups = Object.entries(report.shares).sort((a, b) => b[1] - a[1]);
    io.out(table(["segment", "share of prompt tokens"], groups.map(([g, s]) => [g, formatPct(s)])));
    const shown = report.rows.length > 12 ? [...report.rows.slice(0, 6), ...report.rows.slice(-6)] : report.rows;
    io.out("");
    io.out(
      table(
        ["agent", "turn", "est. prompt", "tool results", "cache read"],
        shown.map((r) => [
          r.agent,
          String(r.turn),
          formatTokens(r.estInputTokens),
          formatTokens(r.segments["history:tool_result"] ?? 0),
          r.cacheReadTokens !== undefined ? formatTokens(r.cacheReadTokens) : "-",
        ]),
      ),
    );
    if (report.rows.length > shown.length) io.out(style(io, "gray", `(${report.rows.length - shown.length} middle calls omitted)`));
    io.out(`\ncache hit rate ${formatPct(report.cacheHitRate)} · skill loads ${report.skillLoads}`);
    for (const c of report.compactions) io.out(`compaction ${c.strategy}: ${c.count}× · ~${formatTokens(c.tokensRemoved)} tokens removed`);
    io.out("");
    for (const s of report.suggestions) io.out(`→ ${s}`);
    return 0;
  },
};
