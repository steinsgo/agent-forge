/**
 * Well-known secrets files. Every forge reader that hands file contents to a
 * model — the workspace file tools, `repo_map`, skill resources — refuses
 * these, so their contents reach neither a model nor a trace, whatever the
 * permission rules of an agent CLI the tools are bridged into (they run in
 * forge, see docs/BACKENDS.md). It is a deny list of common names, not a
 * guarantee: keep secrets in the environment, not in the workspace.
 */

/** Credential stores and VCS internals: nothing under these directories is read. */
const SECRET_DIRS = new Set([".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"]);
/** Credential stores under `.config/` (a workspace that is a home directory). */
const SECRET_CONFIG_DIRS = new Set(["gh", "gcloud", "hub"]);
/** Credential files by name (public keys such as `id_rsa.pub` are not among them). */
const SECRET_FILES = new Set([
  ".envrc",
  ".dev.vars",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pgpass",
  "credentials",
  "credentials.toml",
  "credentials.json",
]);
/** OpenSSH private keys, including FIDO (`_sk`) ones. */
const SSH_KEY = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/;
/** Keys, keystores, PuTTY and Apple (.p8) keys, Terraform state and variables. */
const SECRET_EXTENSION = /\.(?:pem|key|p12|p8|pfx|jks|keystore|ppk|tfstate|tfvars)$|\.tfstate\.backup$/;
/** Cloud service-account key files (`service-account.json`, `ci-service_account-key.json`). */
const SERVICE_ACCOUNT = /service[-_]?account.*\.json$/;
/** `.env`, `.env.local`, `.env-prod`, `.env~` … */
const ENV_FILE = /^\.env(?:[.\-_~].*)?$/;
/** … but not the templates meant to be read and committed. */
const ENV_TEMPLATE = /^\.env[.\-_](?:example|sample|template|dist)$/;

/**
 * Whether a relative path names a well-known secrets file: `.env` files (not
 * `.env.example`), private keys, credential files and Terraform state, or
 * anything in `.git/`, `.ssh/`, `.aws/` and similar. Case-insensitive; `/` or
 * `\` separators.
 */
export function isSecretPath(relPath: string): boolean {
  const parts = relPath
    .split(/[\\/]+/)
    .filter((p) => p && p !== ".")
    .map((p) => p.toLowerCase());
  const name = parts.at(-1);
  if (!name) return false;
  if (parts.some((p) => SECRET_DIRS.has(p))) return true;
  if (parts.some((p, i) => p === ".config" && SECRET_CONFIG_DIRS.has(parts[i + 1] ?? ""))) return true;
  // Claude Code's local settings can hold API keys (`env`); the shared settings.json cannot.
  if (name === "settings.local.json" && parts.at(-2) === ".claude") return true;
  if (SECRET_FILES.has(name) || SSH_KEY.test(name) || SERVICE_ACCOUNT.test(name)) return true;
  if (ENV_FILE.test(name) && !ENV_TEMPLATE.test(name)) return true;
  return SECRET_EXTENSION.test(name);
}
