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
  /** Whether the CLI says it is logged in (CLIs that can tell without a model call: Claude Code). */
  login?: { loggedIn: boolean; method?: string };
}

/**
 * Check which agent CLIs can be started: `--version`, and for a CLI that can
 * report its login offline (Claude Code's `auth status`) whether it is logged
 * in. No model call is made; a CLI that cannot tell is reported as installed
 * with its login unknown.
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
      let login: BackendStatus["login"];
      if (b.loginStatus) {
        let out = "";
        const status = await runProcess({
          command,
          args: [...b.loginStatus.args],
          cwd,
          env: cliAgentEnv(env, b.envPrefixes),
          timeoutMs: 10_000,
          onLine: (line) => {
            if (out.length < 10_000) out += `${line}\n`;
          },
        });
        if (!status.spawnError && !status.timedOut && status.code === 0) login = b.loginStatus.parse(out);
      }
      return { ...base, installed: true, ...(version ? { version } : {}), detail: version || "installed", ...(login ? { login } : {}) };
    }),
  );
}
