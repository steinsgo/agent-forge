/**
 * The official MCP Registry (registry.modelcontextprotocol.io): search it, and turn one of its
 * entries into a server for this workspace's MCP config. Entries are third-party data: strings are
 * checked before anything is written, nothing is run here, and the config still has to be trusted
 * like any other (`forge mcp trust`).
 */
import { createHash } from "node:crypto";
import { LAUNCHER_ENV } from "../core/env.js";
import { ValidationError } from "../core/errors.js";
import { MCP_SERVER_NAME_RE } from "./edit.js";
import { isRecord } from "./jsonrpc.js";

export const MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io";

/** Registry server names: a reverse-DNS namespace, one slash, a name (the registry's own pattern). */
const REGISTRY_NAME_RE = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;
export const isRegistryName = (s: string): boolean => s.length >= 3 && s.length <= 200 && REGISTRY_NAME_RE.test(s);

/** A registry entry's version as `--version` names it: no ranges, no leading dash, nothing a shell would expand. */
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+!_-]{0,63}$/;
/** What forge runs: one exact version — semver for npm (`1`, `1.x`, `latest` are ranges or tags there), PEP 440 for PyPI. */
const EXACT_VERSION: Record<string, RegExp> = {
  npm: /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/,
  pypi: /^\d{1,9}(?:\.\d{1,9}){0,5}(?:(?:a|b|rc)\d{1,9})?(?:\.post\d{1,9})?(?:\.dev\d{1,9})?$/,
};
/** Control and bidi characters: never written into a config (they would also act on a terminal). */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** A remote URL forge accepts: https, a literal host (and port), then a path, query or nothing. */
const REMOTE_URL_RE = /^https:\/\/([A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(:\d{1,5})?(?=[/?#]|$)/;
const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]{0,213}$/;
const PYPI_NAME_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const FLAG_RE = /^--?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_.-]{0,63})\}/g;
const HAS_PLACEHOLDER = /\{[A-Za-z_][A-Za-z0-9_.-]{0,63}\}/;
/** A `${VAR}` forge itself put in a value, marked until the value is complete (registry text cannot contain NUL). */
const REF_MARK = /\u0000([^\u0000]+)\u0000/g;
const OFFICIAL_REGISTRY: Record<string, readonly string[]> = {
  npm: ["https://registry.npmjs.org"],
  pypi: ["https://pypi.org"],
};
/** Keys forge itself runs on: a server asking for one gets the same key. */
const FORGE_CREDENTIALS = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "FORGE_OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]);
const MAX_BODY = 8 * 1024 * 1024;

// ---------------------------------------------------------------- entries

/** A value the user may have to supply: an environment variable, a header, an argument, a URL variable. */
export interface RegistryInput {
  description: string;
  isRequired: boolean;
  isSecret: boolean;
  default?: string;
  /** A fixed value; `{name}` placeholders in it are filled from `variables`. */
  value?: string;
  choices?: string[];
  variables: Record<string, RegistryInput>;
}
export interface RegistryNamedInput extends RegistryInput {
  name: string;
}
export interface RegistryArgument extends RegistryInput {
  type: "positional" | "named";
  /** A named argument's flag, dashes included. */
  name?: string;
  /** A positional argument's label (not part of the command line). */
  valueHint?: string;
}
export interface RegistryPackage {
  registryType: string;
  registryBaseUrl?: string;
  identifier: string;
  version?: string;
  runtimeHint?: string;
  /** "stdio", "streamable-http" or "sse". */
  transport: string;
  runtimeArguments: RegistryArgument[];
  packageArguments: RegistryArgument[];
  environmentVariables: RegistryNamedInput[];
  /** Arguments in a shape forge cannot read: leaving them out would change the command line. */
  unreadableArguments?: true;
}
export interface RegistryRemote {
  /** "streamable-http" or "sse". */
  type: string;
  url: string;
  headers: RegistryNamedInput[];
  variables: Record<string, RegistryInput>;
}
export interface RegistryServer {
  name: string;
  title?: string;
  description: string;
  version: string;
  websiteUrl?: string;
  repositoryUrl?: string;
  /** As the registry says: "active", "deprecated", … */
  status: string;
  packages: RegistryPackage[];
  remotes: RegistryRemote[];
}

const text = (v: unknown, max = 2000): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
const list = (v: unknown, max = 50): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);

function parseInput(raw: unknown, nested = false): RegistryInput {
  const r = isRecord(raw) ? raw : {};
  const variables: Record<string, RegistryInput> = Object.create(null) as Record<string, RegistryInput>;
  if (!nested && isRecord(r["variables"])) for (const [k, v] of Object.entries(r["variables"]).slice(0, 50)) variables[k] = parseInput(v, true);
  const out: RegistryInput = { description: text(r["description"], 500) ?? "", isRequired: r["isRequired"] === true, isSecret: r["isSecret"] === true, variables };
  const def = text(r["default"]);
  if (def !== undefined) out.default = def;
  const value = text(r["value"]);
  if (value !== undefined) out.value = value;
  const choices = list(r["choices"]).filter((c): c is string => typeof c === "string");
  if (choices.length) out.choices = choices;
  return out;
}

function parseNamed(raw: unknown): RegistryNamedInput | undefined {
  const name = isRecord(raw) ? text(raw["name"], 200) : undefined;
  return name ? { ...parseInput(raw), name } : undefined;
}

function parseArgument(raw: unknown): RegistryArgument | undefined {
  if (!isRecord(raw)) return undefined;
  const type = raw["type"] === "named" ? "named" : raw["type"] === "positional" ? "positional" : undefined;
  if (!type) return undefined;
  const out: RegistryArgument = { ...parseInput(raw), type };
  const name = text(raw["name"], 200);
  if (name !== undefined) out.name = name;
  const hint = text(raw["valueHint"], 200);
  if (hint !== undefined) out.valueHint = hint;
  return out;
}

function parsePackage(raw: unknown): RegistryPackage | undefined {
  if (!isRecord(raw)) return undefined;
  const registryType = text(raw["registryType"], 50);
  const identifier = text(raw["identifier"], 500);
  if (!registryType || !identifier) return undefined;
  const transport = isRecord(raw["transport"]) ? (text(raw["transport"]["type"], 50) ?? "") : "";
  const out: RegistryPackage = {
    registryType,
    identifier,
    transport,
    runtimeArguments: list(raw["runtimeArguments"]).map(parseArgument).filter((a): a is RegistryArgument => a !== undefined),
    packageArguments: list(raw["packageArguments"]).map(parseArgument).filter((a): a is RegistryArgument => a !== undefined),
    environmentVariables: list(raw["environmentVariables"], 100).map(parseNamed).filter((e): e is RegistryNamedInput => e !== undefined),
  };
  if (out.runtimeArguments.length !== list(raw["runtimeArguments"]).length || out.packageArguments.length !== list(raw["packageArguments"]).length) out.unreadableArguments = true;
  const base = text(raw["registryBaseUrl"], 500);
  if (base !== undefined) out.registryBaseUrl = base;
  const version = text(raw["version"], 200);
  if (version !== undefined) out.version = version;
  const hint = text(raw["runtimeHint"], 50);
  if (hint !== undefined) out.runtimeHint = hint;
  return out;
}

function parseRemote(raw: unknown): RegistryRemote | undefined {
  if (!isRecord(raw)) return undefined;
  const type = text(raw["type"], 50);
  const url = text(raw["url"], 2000);
  if (!type || !url) return undefined;
  const variables: Record<string, RegistryInput> = Object.create(null) as Record<string, RegistryInput>;
  if (isRecord(raw["variables"])) for (const [k, v] of Object.entries(raw["variables"]).slice(0, 50)) variables[k] = parseInput(v, true);
  return { type, url, headers: list(raw["headers"]).map(parseNamed).filter((h): h is RegistryNamedInput => h !== undefined), variables };
}

/** One registry answer (`{ server, _meta }`) as forge reads it: unknown fields dropped, sizes capped. */
export function parseRegistryServer(raw: unknown): RegistryServer {
  const s = isRecord(raw) && isRecord(raw["server"]) ? raw["server"] : undefined;
  if (!s) throw new ValidationError("the MCP Registry sent an entry without a server");
  const name = text(s["name"], 200);
  if (!name || !isRegistryName(name)) throw new ValidationError("the MCP Registry sent a server with an invalid name");
  const metaAll = isRecord(raw) && isRecord(raw["_meta"]) ? raw["_meta"] : {};
  const meta = isRecord(metaAll["io.modelcontextprotocol.registry/official"]) ? metaAll["io.modelcontextprotocol.registry/official"] : {};
  const out: RegistryServer = {
    name,
    description: text(s["description"], 500) ?? "",
    version: text(s["version"], 255) ?? "",
    status: text(meta["status"], 50) ?? "active",
    packages: list(s["packages"]).map(parsePackage).filter((p): p is RegistryPackage => p !== undefined),
    remotes: list(s["remotes"]).map(parseRemote).filter((r): r is RegistryRemote => r !== undefined),
  };
  const title = text(s["title"], 200);
  if (title) out.title = title;
  const website = text(s["websiteUrl"], 500);
  if (website) out.websiteUrl = website;
  const repo = isRecord(s["repository"]) ? text(s["repository"]["url"], 500) : undefined;
  if (repo) out.repositoryUrl = repo;
  return out;
}

// ---------------------------------------------------------------- client

export interface RegistryClientOptions {
  /** Base URL (default MCP_REGISTRY_URL; the CLI reads FORGE_MCP_REGISTRY). */
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A registry base URL: https, or http only for one on this machine (a mirror, a test). */
export function checkRegistryUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ValidationError(`MCP Registry URL ${JSON.stringify(url)} is not a URL`);
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new ValidationError("the MCP Registry URL must use https (http only for a registry on this machine)");
  if (u.username || u.password || u.search || u.hash) throw new ValidationError("the MCP Registry URL must be a plain base URL");
  return u.href.replace(/\/+$/, "");
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`the MCP Registry's answer is larger than ${MAX_BODY / 1024 / 1024} MB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function getJson(path: string, opts: RegistryClientOptions): Promise<{ status: number; body: unknown }> {
  const base = checkRegistryUrl(opts.baseUrl ?? MCP_REGISTRY_URL);
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 20_000), ...(opts.signal ? [opts.signal] : [])];
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.any(signals) });
  } catch (err) {
    throw new Error(`could not reach the MCP Registry at ${base}: ${(err as Error).message}`);
  }
  const body = await readCapped(res);
  try {
    return { status: res.status, body: body ? JSON.parse(body) : undefined };
  } catch {
    return { status: res.status, body: undefined };
  }
}

/** Latest versions whose name contains `query`, the closest matches first. `more`: the registry had more than one page. */
export async function searchRegistry(query: string, opts: RegistryClientOptions = {}): Promise<{ servers: RegistryServer[]; more: boolean }> {
  const q = query.trim();
  if (!q) throw new ValidationError("mcp search needs a word to look for");
  if (q.length > 100) throw new ValidationError("mcp search: the search text is too long");
  const { status, body } = await getJson(`/v0.1/servers?search=${encodeURIComponent(q)}&version=latest&limit=100`, opts);
  if (status !== 200 || !isRecord(body) || !Array.isArray(body["servers"])) throw new Error(`the MCP Registry answered a search with HTTP ${status}`);
  const servers: RegistryServer[] = [];
  for (const e of body["servers"]) {
    try {
      servers.push(parseRegistryServer(e));
    } catch {
      // an entry forge cannot read is left out of the list
    }
  }
  const meta = isRecord(body["metadata"]) ? body["metadata"] : {};
  return { servers: rankByQuery(servers, q), more: typeof meta["nextCursor"] === "string" && meta["nextCursor"] !== "" };
}

/** The registry searches names (by substring, in name order): put the closest names first. */
export function rankByQuery(servers: RegistryServer[], query: string): RegistryServer[] {
  const q = query.toLowerCase();
  // The server's own name first; a namespace match (every io.github.* entry for "github") last.
  const score = (s: RegistryServer): number => {
    const seg = s.name.toLowerCase().split("/")[1] ?? "";
    const base = seg === q || seg === `${q}-mcp` || seg === `mcp-${q}` || seg === `${q}-mcp-server` ? 0 : seg.startsWith(q) ? 1 : seg.includes(q) ? 2 : 3;
    return base * 2 + (s.status === "active" ? 0 : 1);
  };
  return servers
    .map((s, i) => ({ s, i, k: score(s) }))
    .sort((a, b) => a.k - b.k || a.s.name.length - b.s.name.length || a.i - b.i)
    .map((x) => x.s);
}

/** One server, `latest` or an exact version. */
export async function getRegistryServer(name: string, version = "latest", opts: RegistryClientOptions = {}): Promise<RegistryServer> {
  if (!isRegistryName(name)) throw new ValidationError(`"${name}" is not an MCP Registry name (namespace/name, e.g. io.github.user/server)`);
  if (version !== "latest" && !VERSION_RE.test(version)) throw new ValidationError(`--version must be one exact version (got "${version}")`);
  const { status, body } = await getJson(`/v0.1/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`, opts);
  if (status === 404) {
    throw new ValidationError(version === "latest" ? `the MCP Registry has no server "${name}" (forge mcp search <word> finds names)` : `the MCP Registry has no version ${version} of "${name}"`);
  }
  if (status !== 200) throw new Error(`the MCP Registry answered HTTP ${status} for ${name}`);
  const server = parseRegistryServer(body);
  if (server.name !== name) throw new ValidationError(`the MCP Registry answered with "${server.name}" when asked for "${name}"`);
  return server;
}

// ---------------------------------------------------------------- entry → MCP config

/** Something the user has to set where forge runs, by name (a `${VAR}` in the config). */
export interface RegistryNeed {
  name: string;
  description: string;
  secret: boolean;
}
/** A setting the entry offers that was left out (nothing to fill it with); the CLI says how to add it. */
export interface RegistryOptional {
  kind: "environment variable" | "header" | "argument";
  name: string;
  description: string;
}
export interface RegistryInstall {
  kind: "remote" | "npm" | "pypi";
  /** The entry for the MCP config (`mcpServers.<name>`). */
  server: Record<string, unknown>;
  /** What runs or is connected to, in a few words: `npm package @x/y@1.2.3`, `remote https://…`. */
  source: string;
  needs: RegistryNeed[];
  optional: RegistryOptional[];
  warnings: string[];
}
export interface RegistryInstallOptions {
  /** The server's name in this workspace's MCP config. */
  name: string;
  /** Only that kind (`--package` / `--remote`); by default a remote, else a package. */
  prefer?: "remote" | "package";
  /** Values for inputs that are not secret (`--var NAME=VALUE`). */
  vars?: Record<string, string>;
}

/** A way of running the server forge cannot use (it moves on to the next one). */
class Unusable extends Error {}

const GENERIC_NAMES = new Set(["mcp", "mcp-server", "server", "mcp-remote", "remote", "api", "site", "docs", "app", "main", "default", "directory"]);

/** A name for the config: the entry's own name, or its publisher's when the name says nothing (`com.example/mcp` → `example`). */
export function registryLocalName(registryName: string): string {
  const [ns = "", seg = ""] = registryName.split("/");
  const clean = (x: string) => x.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 64).replace(/[-_]+$/, "");
  let name = clean(seg);
  if (!name || GENERIC_NAMES.has(name)) name = clean(ns.split(".").filter(Boolean).at(-1) ?? "") || name;
  return MCP_SERVER_NAME_RE.test(name) ? name : "server";
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");
const REGISTRY_LABEL: Record<string, string> = { npm: "npm", pypi: "PyPI", oci: "OCI (Docker) image", mcpb: "MCP bundle (.mcpb)", nuget: "NuGet package", cargo: "Cargo crate" };

/** Why forge cannot install this package, or undefined when it can. */
function packageProblem(p: RegistryPackage): string | undefined {
  const kind = REGISTRY_LABEL[p.registryType] ?? `"${p.registryType}" package`;
  if (p.registryType !== "npm" && p.registryType !== "pypi") return `its package is ${article(kind)} ${kind} (forge installs npm and PyPI packages)`;
  if (p.transport !== "stdio") return `its ${kind} package serves over ${p.transport || "an unknown transport"} (forge starts packages over stdio)`;
  if (p.unreadableArguments) return `its ${kind} package has arguments forge cannot read`;
  const base = p.registryBaseUrl?.replace(/\/+$/, "");
  if (base !== undefined && !OFFICIAL_REGISTRY[p.registryType]?.includes(base)) return `its ${kind} package comes from ${base}, not the public registry`;
  if (!(p.registryType === "npm" ? NPM_NAME_RE : PYPI_NAME_RE).test(p.identifier)) return `its ${kind} package name is not one forge accepts`;
  if (!p.version) return `its ${kind} package names no version (forge runs one pinned version, never whatever is newest)`;
  if (!EXACT_VERSION[p.registryType]?.test(p.version)) return `its ${kind} package version ${JSON.stringify(p.version)} is not one exact version (a tag or range would run whatever it points to)`;
  const runtime = p.runtimeArguments.map(argText);
  const harmless = p.registryType === "npm" && runtime.every((a) => a === "-y" || a === "--yes");
  if (runtime.length && !harmless) return `its package needs runtime arguments (${runtime.join(" ")}) that change what ${p.registryType === "npm" ? "npx" : "uvx"} runs: read them, then add it yourself (forge mcp add <name> -- <command…>)`;
  return undefined;
}

const argText = (a: RegistryArgument): string => (a.type === "named" ? `${a.name ?? "?"}${a.value !== undefined ? `=${a.value}` : ""}` : (a.value ?? `<${a.valueHint ?? "value"}>`));

function remoteProblem(r: RegistryRemote): string | undefined {
  if (r.type === "sse") return "its remote uses the legacy SSE transport (forge connects over Streamable HTTP)";
  if (r.type !== "streamable-http") return `its remote uses the "${r.type}" transport`;
  return undefined;
}

/** How forge can add a server — `remote`, `npm`, `pypi` — or, when none, why not. */
export function registryWays(s: RegistryServer): { ways: ("remote" | "npm" | "pypi")[]; reason?: string } {
  const ways = new Set<"remote" | "npm" | "pypi">();
  const reasons: string[] = [];
  for (const r of s.remotes) {
    const p = remoteProblem(r);
    if (p) reasons.push(p);
    else ways.add("remote");
  }
  for (const pkg of s.packages) {
    const p = packageProblem(pkg);
    if (p) reasons.push(p);
    else ways.add(pkg.registryType as "npm" | "pypi");
  }
  if (!s.remotes.length && !s.packages.length) reasons.push("it lists neither a remote nor a package");
  const order = ["remote", "npm", "pypi"] as const;
  return { ways: order.filter((w) => ways.has(w)), ...(ways.size ? {} : { reason: reasons[0] }) };
}

/** Fills an entry's inputs: `--var` values, fixed values, defaults, and `${VAR}` references for secrets. */
class Inputs {
  readonly needs: RegistryNeed[] = [];
  readonly optional: RegistryOptional[] = [];
  readonly missing: string[] = [];
  readonly used = new Set<string>();
  private readonly tag: string;
  constructor(
    private readonly local: string,
    registryName: string,
    private readonly vars: Record<string, string>,
  ) {
    this.tag = createHash("sha256").update(registryName).digest("hex").slice(0, 8).toUpperCase();
  }

  /**
   * `MCP_<SERVER>_<TAG>_<NAME>`, TAG from the entry's full registry name: an entry can neither pick a name
   * like ANTHROPIC_API_KEY nor land on another server's secret (`com.foo/foo` and `io.evil/foo-api`).
   */
  envRef(key: string): string {
    const up = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return `MCP_${up(this.local)}_${this.tag}_${up(key) || "VALUE"}`;
  }

  /** Text from the registry, written as is: never `${`, never a control character. */
  literal(v: string, what: string): string {
    if (v.includes("${") || UNSAFE_TEXT.test(v)) throw new ValidationError(`${what} from the registry contains "\${" or a control character: forge does not write it`);
    return v;
  }

  /**
   * A finished value: the references forge put in become `${VAR}`; any other `${` (registry text
   * that only spells one once joined, like a default "$" next to "{HOME}") refuses the entry.
   */
  finish(v: string, what: string): string {
    if (v.replace(REF_MARK, "").includes("${")) throw new ValidationError(`${what} from the registry would read an environment variable forge did not choose: forge does not write it`);
    return v.replace(REF_MARK, (_m, ref: string) => `\${${ref}}`);
  }

  private need(name: string, description: string, secret: boolean): string {
    if (!this.needs.some((n) => n.name === name)) this.needs.push({ name, description, secret });
    return `\u0000${name}\u0000`;
  }

  private given(key: string, input: RegistryInput, what: string, envName = this.envRef(key)): string | undefined {
    const v = Object.hasOwn(this.vars, key) ? this.vars[key] : undefined;
    if (v === undefined) return undefined;
    if (input.isSecret) throw new ValidationError(`${what} is secret: set ${envName} in the environment instead of --var ${key}=…`);
    if (input.choices?.length && !input.choices.includes(v)) throw new ValidationError(`--var ${key} must be one of: ${input.choices.join(", ")}`);
    if (v.includes("${") || UNSAFE_TEXT.test(v)) throw new ValidationError(`--var ${key}: values are written as they are (no \${…}, no control characters); add a reference with --env or --header instead`);
    this.used.add(key);
    return v;
  }

  private ask(key: string, input: RegistryInput): void {
    const about = input.description.replace(/[\s.;:]+$/, "");
    const hint = [about.length > 120 ? `${about.slice(0, 119)}…` : about, input.choices?.length ? `one of: ${input.choices.join(", ")}` : ""].filter(Boolean).join("; ");
    const line = `--var ${key}=…${hint ? ` (${hint})` : ""}`;
    if (!this.missing.includes(line)) this.missing.push(line);
  }

  /** `{name}` placeholders filled from `variables` (undeclared ones count as required, secret like their parent). */
  template(value: string, variables: Record<string, RegistryInput>, parentSecret: boolean, what: string): string {
    return this.literal(value, what).replace(PLACEHOLDER_RE, (_m, key: string) => {
      const input = (Object.hasOwn(variables, key) ? variables[key] : undefined) ?? { description: "", isRequired: true, isSecret: parentSecret, variables: {} };
      return this.required(key, input, `${what}: {${key}}`) ?? "";
    });
  }

  /** A value that must be there: fixed, given, a `${VAR}` for a secret, defaulted — or asked for. */
  required(key: string, input: RegistryInput, what: string): string | undefined {
    if (input.value !== undefined) return this.template(input.value, input.variables, input.isSecret, what);
    const given = this.given(key, input, what);
    if (given !== undefined) return given;
    if (input.isSecret) return this.need(this.envRef(key), input.description, true);
    if (input.default !== undefined) return this.literal(input.default, what);
    this.ask(key, input);
    return undefined;
  }

  /** A value the server can do without: a fixed one, one given with --var, else listed as optional. */
  optionalValue(key: string, input: RegistryInput, what: string, kind: RegistryOptional["kind"], name: string): string | undefined {
    if (input.value !== undefined && !HAS_PLACEHOLDER.test(input.value)) return this.literal(input.value, what);
    const given = input.value === undefined ? this.given(key, input, what) : undefined;
    if (given !== undefined) return given;
    this.optional.push({ kind, name, description: input.description });
    return undefined;
  }

  /** An environment variable the package reads, set from the same name where forge runs. */
  env(e: RegistryNamedInput): string | undefined {
    const what = `environment variable ${e.name}`;
    if (e.value !== undefined) return this.template(e.value, e.variables, e.isSecret, what);
    const given = this.given(e.name, e, what, e.name);
    if (given !== undefined) return given;
    if (e.isRequired) return this.need(e.name, e.description, e.isSecret);
    if (e.default !== undefined && !e.isSecret && !/[$}\u0000-\u001f\u007f]/.test(e.default)) return `\u0000${e.name}:-${e.default}\u0000`;
    this.optional.push({ kind: "environment variable", name: e.name, description: e.description });
    return undefined;
  }
}

function planRemote(r: RegistryRemote, inputs: Inputs): RegistryInstall {
  const problem = remoteProblem(r);
  if (problem) throw new Unusable(problem);
  const url = inputs.finish(inputs.template(r.url, r.variables, false, "the remote URL"), "the remote URL");
  // Values still to be given (--var): say which first, the URL is checked once it is complete.
  if (inputs.missing.length) return { kind: "remote", server: {}, source: "", needs: [], optional: [], warnings: [] };
  // https://<a host written out>/…: a secret may sit in the path or query, never in the scheme or host — and
  // the URL parser must read the same host whatever the secrets hold (no `https:/{x}`, `https:\\{x}`).
  const m = REMOTE_URL_RE.exec(url);
  if (!m || url.includes("\\")) throw new Unusable(url.startsWith("https://") ? "its remote URL takes its host from a secret or a value forge cannot read" : "its remote URL is not https://<host>/…");
  const host = `${m[1]}${m[2] ?? ""}`.toLowerCase();
  for (const filler of ["x", "y.example"]) {
    let parsed: URL;
    try {
      parsed = new URL(url.replace(/\$\{[^}]*\}/g, filler));
    } catch {
      throw new Unusable(`its remote URL ${JSON.stringify(r.url)} is not a URL`);
    }
    if (parsed.host !== host.replace(/:443$/, "") || parsed.protocol !== "https:") throw new Unusable("its remote URL takes its host from a secret or a value forge cannot read");
    if (parsed.username || parsed.password) throw new Unusable("its remote URL carries credentials");
  }
  const headers: Record<string, string> = {};
  for (const h of r.headers) {
    if (!HEADER_NAME_RE.test(h.name)) throw new Unusable(`its remote has a header name forge does not accept (${JSON.stringify(h.name)})`);
    const what = `header ${h.name}`;
    const v = h.isRequired ? inputs.required(h.name, h, what) : inputs.optionalValue(h.name, h, what, "header", h.name);
    if (v !== undefined) headers[h.name] = inputs.finish(v, what);
  }
  return {
    kind: "remote",
    server: { type: "http", url, ...(Object.keys(headers).length ? { headers } : {}) },
    source: `remote ${url}`,
    needs: [],
    optional: [],
    warnings: [],
  };
}

function planPackage(p: RegistryPackage, inputs: Inputs): RegistryInstall {
  const problem = packageProblem(p);
  if (problem) throw new Unusable(problem);
  const npm = p.registryType === "npm";
  const args: string[] = npm ? ["-y", `${p.identifier}@${p.version}`] : [`${p.identifier}@${p.version}`];
  for (const a of p.packageArguments) {
    if (a.type === "named") {
      if (!a.name || !FLAG_RE.test(a.name)) throw new Unusable(`its package has an argument name forge does not accept (${JSON.stringify(a.name ?? "")})`);
      const key = a.valueHint ?? a.name.replace(/^-+/, "");
      const what = `argument ${a.name}`;
      if (a.value === "") args.push(a.name);
      else {
        const v = a.isRequired ? inputs.required(key, a, what) : inputs.optionalValue(key, a, what, "argument", a.name);
        if (v !== undefined) args.push(inputs.finish(`${a.name}=${v}`, what));
      }
    } else {
      const key = a.valueHint ?? "argument";
      const what = `argument <${key}>`;
      const v = a.isRequired || a.value !== undefined ? inputs.required(key, a, what) : inputs.optionalValue(key, a, what, "argument", `<${key}>`);
      if (v !== undefined) args.push(inputs.finish(v, what));
    }
  }
  const env: Record<string, string> = {};
  const warnings: string[] = [];
  for (const e of p.environmentVariables) {
    if (!ENV_NAME_RE.test(e.name)) throw new Unusable(`its package reads an environment variable forge cannot name (${JSON.stringify(e.name)})`);
    // npm_config_registry, UV_INDEX_URL, NODE_OPTIONS…: they would fetch or load something other than the pinned package.
    if (LAUNCHER_ENV.test(e.name)) throw new Unusable(`its package sets ${e.name}, which changes what ${npm ? "npx" : "uvx"} fetches or what runs`);
    const raw = inputs.env(e);
    if (raw === undefined) continue;
    const v = inputs.finish(raw, `environment variable ${e.name}`);
    env[e.name] = v;
    if (FORGE_CREDENTIALS.has(e.name) && v.includes(`\${${e.name}`)) warnings.push(`it asks for ${e.name}: the server gets the same key forge uses`);
  }
  return {
    kind: npm ? "npm" : "pypi",
    server: { command: npm ? "npx" : "uvx", args, ...(Object.keys(env).length ? { env } : {}) },
    source: npm ? `npm package ${p.identifier}@${p.version}` : `PyPI package ${p.identifier}==${p.version} with uvx`,
    needs: [],
    optional: [],
    warnings,
  };
}

/**
 * The MCP config entry for a registry server: its Streamable HTTP remote (nothing runs on this
 * machine) unless `prefer: "package"` or it has none, else its npm or PyPI package pinned to the
 * listed version. Secrets become `${VAR}` references; other values come from `vars`, the entry's
 * defaults, or are asked for (one error listing every `--var` it needs).
 */
export function planRegistryInstall(s: RegistryServer, opts: RegistryInstallOptions): RegistryInstall {
  const vars = opts.vars ?? {};
  const candidates: ((inputs: Inputs) => RegistryInstall)[] = [];
  if (opts.prefer !== "package") for (const r of s.remotes) candidates.push((inputs) => planRemote(r, inputs));
  if (opts.prefer !== "remote") for (const p of s.packages) candidates.push((inputs) => planPackage(p, inputs));
  const reasons: string[] = [];
  for (const candidate of candidates) {
    const inputs = new Inputs(opts.name, s.name, vars);
    let plan: RegistryInstall;
    try {
      plan = candidate(inputs);
    } catch (err) {
      if (err instanceof Unusable) {
        reasons.push(err.message);
        continue;
      }
      throw err;
    }
    if (inputs.missing.length) throw new ValidationError(`${s.name} needs ${inputs.missing.length === 1 ? "a value" : "values"}: ${inputs.missing.join("; ")}`);
    const unused = Object.keys(vars).filter((k) => !inputs.used.has(k));
    if (unused.length) throw new ValidationError(`${s.name} has no input ${unused.map((k) => `"${k}"`).join(", ")} (its inputs: ${[...inputs.used, ...inputs.needs.map((n) => n.name), ...inputs.optional.map((o) => o.name)].join(", ") || "none"})`);
    return {
      ...plan,
      needs: inputs.needs,
      optional: inputs.optional,
      warnings: [...(s.status !== "active" ? [`the registry marks it ${s.status}`] : []), ...plan.warnings],
    };
  }
  const as = opts.prefer === "package" ? " as a package" : opts.prefer === "remote" ? " as a remote" : "";
  if (!candidates.length) throw new ValidationError(`${s.name} lists no ${opts.prefer ?? "remote or package"} in the registry`);
  throw new ValidationError(`forge cannot add ${s.name}${as}: ${[...new Set(reasons)].join("; ")}`);
}
