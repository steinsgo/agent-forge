import { ValidationError } from "../core/errors.js";
import { startDashboard, type DashboardHandle } from "../dashboard/server.js";
import { resolvePaths, type Command } from "./commands.js";
import { parseProviderFlags, providerOptions } from "./provider-flags.js";

export const dashboardCommand: Command = {
  usage: "dashboard [--port 4317] [--host 127.0.0.1] [--allow-runs [--provider anthropic|openai|echo|claude-code|codex|gemini] [--access mode]]",
  summary: "Serve the local web dashboard (runs, traces, costs, skills, memory, budgets)",
  help:
    "--allow-runs lets the dashboard start agent and workflow runs (protected by a per-start CSRF token); otherwise it is read-only.\n" +
    "--port 0 picks any free port.",
  options: { port: { type: "string" }, host: { type: "string" }, "allow-runs": { type: "boolean" }, ...providerOptions },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const rawPort = (args.values["port"] as string | undefined) ?? "4317";
    if (!/^\d{1,5}$/.test(rawPort.trim()) || Number(rawPort) > 65_535) {
      throw new ValidationError(`--port must be a whole number from 0 to 65535 (0 picks any free port), got "${rawPort}"`);
    }
    const port = Number(rawPort);
    const host = (args.values["host"] as string | undefined) ?? "127.0.0.1";
    // FORGE_PROVIDER only matters for runs: a read-only dashboard starts whatever it says.
    const runs = args.values["allow-runs"] ? parseProviderFlags(args.values, io.env) : undefined;
    if (!runs) parseProviderFlags(args.values); // an explicit bad --provider/--access is still an error
    if (!runs && (args.values["provider"] !== undefined || args.values["access"] !== undefined)) {
      io.err("warning: --provider and --access only matter with --allow-runs; without it the dashboard starts no runs");
    }
    let dash: DashboardHandle;
    try {
      dash = await startDashboard({ root: paths.root, port, host, ...(runs ? { runs } : {}) });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") throw new ValidationError(`port ${port} on ${host} is in use (another dashboard?): choose one with --port, or --port 0 for any free port`);
      if (code === "EADDRNOTAVAIL" || code === "ENOTFOUND") throw new ValidationError(`cannot listen on host "${host}": not an address of this machine`);
      throw err;
    }
    if (runs) io.out("control plane enabled: runs can be started from the dashboard");
    io.out(`agent-forge dashboard for ${paths.root}\n→ ${dash.url}   (Ctrl+C to stop)`);
    if (host !== "127.0.0.1" && host !== "localhost") {
      io.err("warning: the dashboard has no authentication; only bind to a public interface on a trusted network.");
    }
    await new Promise<void>((resolve) => {
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        void dash.close().then(resolve);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      // Embedders and tests stop it without a signal.
      if (io.signal?.aborted) stop();
      else io.signal?.addEventListener("abort", stop, { once: true });
    });
    return 0;
  },
};
