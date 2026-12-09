/** Environment variable names that look like credentials (API keys, tokens, passwords…). */
export const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
/** Credential words that only count as whole name segments (DB_PASS, GITHUB_PAT — not PATH). */
const SECRET_SEGMENT = /(^|_)(PASS|PAT|JWT|DSN|COOKIE)(_|$)/i;
/**
 * URLs carrying a credential: any password (scheme://user:pass@host — DATABASE_URL,
 * REDIS_URL, proxies), or a bare username on http(s) (https://TOKEN@github.com).
 * Parsed like a browser would (`me@corp:pw@proxy` has user "me@corp").
 */
function isCredentialUrl(value: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  try {
    const u = new URL(value);
    return u.password !== "" || (u.username !== "" && /^https?:$/.test(u.protocol));
  } catch {
    return /:\/\/[^/\s]*@/.test(value); // unparseable but has userinfo: assume the worst
  }
}

/**
 * Variables that change what a launcher fetches or a runtime loads — npm/npx and other Node package
 * managers, uv/pip, Node, Python, the dynamic loader, shells, git, proxies and TLS trust: a server
 * definition that sets one can run code other than what it names. (`NODE_ENV` only picks a mode.)
 */
export const LAUNCHER_ENV =
  /^(NODE_(?!ENV$)\w*|NPM_CONFIG_\w*|NPX_\w*|COREPACK_\w*|YARN_\w*|PNPM_\w*|BUN_\w*|DENO_\w*|UV_\w*|PIP_\w*|PYTHON\w*|VIRTUAL_ENV|CONDA_\w*|LD_\w*|DYLD_\w*|PATH|HOME|XDG_\w*|BASH_ENV|ENV|SHELLOPTS|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GIT_\w*|(HTTPS?|ALL|NO|FTP)_PROXY|SSL_CERT_\w*|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/i;

/** True for variables that look like they hold a credential, by name or by value. */
export function isSecretEnv(name: string, value: string | undefined): boolean {
  return SECRET_ENV_PATTERN.test(name) || SECRET_SEGMENT.test(name) || (value !== undefined && isCredentialUrl(value));
}

/**
 * A copy of `env` without credential-like variables, for child processes the
 * model can influence (`run_command`). `extra` names more variables to drop.
 * This keeps keys out of the child's environment; it is not a sandbox: on
 * Linux a process running as the same user can still read the parent's
 * initial environment from /proc.
 */
export function scrubbedEnv(env: NodeJS.ProcessEnv, extra: string[] = []): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (isSecretEnv(k, v) || extra.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Names every local child process needs to start (shared by MCP servers and CLI agent backends). */
const BASE_ENV_NAMES = new Set(
  [
    // POSIX basics (the MCP SDK's default inheritance) + locale, temp dirs, XDG dirs
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TEMP", "TMP",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
    // Windows basics
    "APPDATA", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE", "SYSTEMROOT",
    "USERNAME", "USERPROFILE", "PROGRAMFILES", "PROGRAMDATA", "COMSPEC", "PATHEXT", "WINDIR",
    // network plumbing so `npx`/`uvx` can fetch servers behind proxies and custom CAs
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "NIX_SSL_CERT_FILE",
  ].map((n) => n.toUpperCase()),
);
const BASE_ENV_PREFIXES = ["LC_", "NPM_CONFIG_"];

/**
 * Environment for MCP servers: an allowlist (what a server needs to start and
 * fetch packages), minus anything credential-like. Everything else — keys
 * included — reaches a server only through the config's explicit `env`.
 */
export function mcpServerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (!BASE_ENV_NAMES.has(upper) && !BASE_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (isSecretEnv(k, v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Environment for a vendor agent CLI (Claude Code, Codex, Gemini CLI): the same
 * base allowlist, plus that vendor's own variables (`prefixes`, e.g. `OPENAI_`)
 * and any `names` the user chose to pass through. Unlike MCP servers these
 * CLIs must receive their vendor's credentials — but only their own vendor's:
 * a Codex agent never sees ANTHROPIC_API_KEY or GITHUB_TOKEN.
 */
export function cliAgentEnv(env: NodeJS.ProcessEnv, prefixes: readonly string[], names: readonly string[] = []): NodeJS.ProcessEnv {
  const extra = new Set(names.map((n) => n.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (extra.has(upper) || prefixes.some((p) => upper.startsWith(p))) {
      out[k] = v;
      continue;
    }
    if (!BASE_ENV_NAMES.has(upper) && !BASE_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (isSecretEnv(k, v)) continue;
    out[k] = v;
  }
  return out;
}
