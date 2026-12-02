/** Environment variable names that look like credentials (API keys, tokens, passwords…). */
export const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

/**
 * A copy of `env` without credential-like variables, for child processes the
 * model can influence (commands, MCP servers): they must not be able to print
 * or exfiltrate the parent's secrets. `extra` names more variables to drop.
 */
export function scrubbedEnv(env: NodeJS.ProcessEnv, extra: string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV_PATTERN.test(k) || extra.includes(k)) continue;
    out[k] = v;
  }
  return out;
}
