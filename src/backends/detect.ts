import { cliAgentEnv } from "../core/env.js";
import { runProcess } from "./process.js";
import { BACKENDS } from "./provider.js";
import { BACKEND_IDS, type BackendId } from "./types.js";

export interface BackendStatus {
  id: BackendId;
  label: string;
  /** The executable that was tried. */
  command: string;
  installed: boolean;
  /** First line of `--version` output when installed. */
  version?: string;
  /** Why it is unavailable, with the setup hint. */
  detail: string;
}

/**
 * Check which agent CLIs can be started. This runs `--version` only: it proves
 * the binary exists, not that it is logged in (finding that out would cost a
 * model call).
 */
export async function detectBackends(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Promise<BackendStatus[]> {
  return Promise.all(
    BACKEND_IDS.map(async (id): Promise<BackendStatus> => {
      const b = BACKENDS[id];
      const command = env[b.commandEnv] ?? b.command;
      let stdout = "";
      const res = await runProcess({
        command,
        args: [...b.versionArgs],
        cwd,
        env: cliAgentEnv(env, b.envPrefixes),
        timeoutMs: 10_000,
        onLine: (line) => {
          if (!stdout && line.trim()) stdout = line.trim();
        },
      });
      const base = { id, label: b.label, command };
      if (res.spawnError) return { ...base, installed: false, detail: `not found — ${b.setupHint}` };
      if (res.timedOut || res.code !== 0) return { ...base, installed: false, detail: `\`${command} --version\` failed — ${b.setupHint}` };
      const version = stdout.slice(0, 80);
      return { ...base, installed: true, ...(version ? { version } : {}), detail: version || "installed" };
    }),
  );
}
