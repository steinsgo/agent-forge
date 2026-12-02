import { ValidationError } from "../core/errors.js";
import { startDashboard } from "../dashboard/server.js";
import { resolvePaths, type Command } from "./commands.js";

export const dashboardCommand: Command = {
  usage: "dashboard [--port 4317] [--host 127.0.0.1] [--allow-runs [--provider anthropic|echo]]",
  summary: "Serve the local web dashboard (runs, traces, costs, skills, memory, budgets)",
  help: "--allow-runs lets the dashboard start agent and workflow runs (protected by a per-start CSRF token); otherwise it is read-only.",
  options: { port: { type: "string" }, host: { type: "string" }, "allow-runs": { type: "boolean" }, provider: { type: "string" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const port = Number(args.values["port"] ?? 4317);
    const host = (args.values["host"] as string | undefined) ?? "127.0.0.1";
    const provider = args.values["provider"] as string | undefined;
    if (provider !== undefined && provider !== "anthropic" && provider !== "echo") throw new ValidationError("--provider must be anthropic or echo");
    const runs = args.values["allow-runs"] ? { ...(provider ? { provider: provider as "anthropic" | "echo" } : {}) } : undefined;
    const dash = await startDashboard({ root: paths.root, port, host, ...(runs ? { runs } : {}) });
    if (runs) io.out("control plane enabled: runs can be started from the dashboard");
    io.out(`agent-forge dashboard for ${paths.root}\n→ ${dash.url}   (Ctrl+C to stop)`);
    if (host !== "127.0.0.1" && host !== "localhost") {
      io.err("warning: the dashboard has no authentication; only bind to a public interface on a trusted network.");
    }
    await new Promise<void>((resolve) => {
      const stop = () => {
        void dash.close().then(resolve);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return 0;
  },
};
