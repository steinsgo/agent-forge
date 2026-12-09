import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { ValidationError } from "../core/errors.js";
import { catalogEntry, MCP_CATALOG } from "../mcp/catalog.js";
import { activeMcpConfig, addMcpServer, assertNoLiteralSecret, removeMcpServer } from "../mcp/edit.js";
import { getRegistryServer, isRegistryName, planRegistryInstall, registryLocalName, registryWays, searchRegistry, type RegistryClientOptions, type RegistryOptional } from "../mcp/registry.js";
import { fileMcpTrustStore, mcpConfigDigest } from "../mcp/trust.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { printJson, type CommandArgs } from "./commands.js";
import { style, table, truncate, type Io } from "./format.js";
import { terminalSafe } from "./session.js";

export const MCP_EDIT_HELP =
  "add: forge mcp add <catalog-id> | forge mcp add <name> -- <command> [args…] | forge mcp add <name> --url https://… [--header 'Name: value']\n" +
  "  --env KEY=VALUE (repeatable; keys as ${VAR} references, never literal: the file is usually committed), --force replaces a server.\n" +
  "  The config stays trusted if it was trusted before (your own edit); otherwise review and `forge mcp trust` as usual.\n" +
  "  forge mcp add <namespace/name> takes a server from the official MCP Registry (registry.modelcontextprotocol.io):\n" +
  "  its Streamable HTTP remote, or with --package its npm/PyPI package pinned to the listed version; --version v,\n" +
  "  --name local-name, --var NAME=VALUE for inputs that are not secret (secrets become ${VAR} references).\n" +
  "  A registry entry is its publisher's: the config always needs your review and `forge mcp trust` afterwards.\n" +
  "search <words>: find servers in the MCP Registry.  catalog: well-known servers `add` can set up by id.  remove <name>: take a server out.";

/** The registry to use: FORGE_MCP_REGISTRY (a mirror, a test) or the official one. */
const registryOptions = (io: Io): RegistryClientOptions => ({
  ...(io.env["FORGE_MCP_REGISTRY"] ? { baseUrl: io.env["FORGE_MCP_REGISTRY"] } : {}),
  ...(io.signal ? { signal: io.signal } : {}),
});

/** `forge mcp search <words…>`: the registry's latest entries, closest names first, with how forge can add each. */
export async function mcpSearch(args: CommandArgs, io: Io): Promise<number> {
  const query = args.positionals.slice(1).join(" ");
  const { servers, more } = await searchRegistry(query, registryOptions(io));
  if (args.values["json"]) {
    printJson(io, { servers: servers.map((s) => ({ ...s, ...registryWays(s) })), more });
    return 0;
  }
  if (!servers.length) {
    io.out(`No server in the MCP Registry has "${terminalSafe(query)}" in its name.`);
    return 0;
  }
  const shown = servers.slice(0, 25);
  io.out(
    table(
      ["name", "version", "add as", "description"],
      shown.map((s) => {
        const w = registryWays(s);
        const how = w.ways.length ? w.ways.join(", ") : "-";
        return [s.name, terminalSafe(truncate(s.version, 16)), s.status === "active" ? how : `${how} (${terminalSafe(s.status)})`, terminalSafe(truncate(s.description, 72))];
      }),
    ),
  );
  const count = more ? `More than ${servers.length} match` : `${servers.length} match`;
  io.out(`\n${shown.length < servers.length || more ? `${count}; the closest ${shown.length} are shown. ` : ""}forge mcp add <name> adds one (then review it and forge mcp trust); "-" means forge cannot add it, and forge mcp add says why.`);
  return 0;
}

const optionalHint = (o: RegistryOptional, file: string): string =>
  o.kind === "environment variable" ? `--env ${o.name}='\${${o.name}}'` : o.kind === "header" ? `--header '${o.name}: …'` : `add it to the server's args in ${file}`;

/** `forge mcp add <namespace/name>`: one server from the MCP Registry, never trusted on forge's say-so. */
async function addFromRegistry(registryName: string, args: CommandArgs, io: Io, file: string, shown: string): Promise<number> {
  if (args.positionals.length > 2) throw new ValidationError(`${registryName} is a registry server: it takes no command (for your own server: forge mcp add <name> -- <command…>)`);
  if (args.values["url"] !== undefined) throw new ValidationError("--url is for your own remote server, not a registry one");
  if (args.values["package"] && args.values["remote"]) throw new ValidationError("--package and --remote exclude each other");
  const vars = Object.fromEntries(keyValues(args.values["var"], "var", "="));
  const entry = await getRegistryServer(registryName, (args.values["version"] as string | undefined) ?? "latest", registryOptions(io));
  const name = (args.values["name"] as string | undefined) ?? registryLocalName(entry.name);
  const plan = planRegistryInstall(entry, { name, vars, ...(args.values["package"] ? { prefer: "package" as const } : args.values["remote"] ? { prefer: "remote" as const } : {}) });
  // Your own --env / --header on top of the entry's.
  const envPairs = keyValues(args.values["env"], "env", "=");
  const headerPairs = keyValues(args.values["header"], "header", ":");
  for (const [k, v] of envPairs) assertNoLiteralSecret("env", k, v);
  for (const [k, v] of headerPairs) assertNoLiteralSecret("header", k, v);
  if (plan.kind === "remote" && envPairs.length) throw new ValidationError(`--env is for local servers; ${entry.name} is added as a remote (--header, or --package for its package)`);
  if (plan.kind !== "remote" && headerPairs.length) throw new ValidationError(`--header is for remote servers; ${entry.name} is added as its ${plan.kind} package`);
  if (envPairs.length) plan.server["env"] = { ...((plan.server["env"] as Record<string, string> | undefined) ?? {}), ...Object.fromEntries(envPairs) };
  if (headerPairs.length) plan.server["headers"] = { ...((plan.server["headers"] as Record<string, string> | undefined) ?? {}), ...Object.fromEntries(headerPairs) };
  const { replaced } = await addMcpServer(file, name, plan.server, { replace: Boolean(args.values["force"]) });
  if (args.values["json"]) {
    printJson(io, { file: shown, name, registry: { name: entry.name, version: entry.version, status: entry.status }, kind: plan.kind, source: plan.source, server: plan.server, needs: plan.needs, optional: plan.optional, warnings: plan.warnings, replaced, trusted: false });
    return 0;
  }
  io.out(`${replaced ? "replaced" : "added"} ${style(io, "bold", name)} in ${shown} from the MCP Registry: ${entry.name} ${terminalSafe(entry.version)}`);
  io.out(style(io, "gray", `  ${plan.kind === "remote" ? "connects to" : "runs"} ${terminalSafe(plan.source)}`));
  for (const n of plan.needs) {
    io.out(`  set ${n.name} where forge runs${n.secret ? " (secret)" : ""}${n.description ? ` — ${terminalSafe(truncate(n.description, 100))}` : ""}`);
    // Already set: whatever it holds now goes to this server once the config is trusted.
    if (io.env[n.name] !== undefined) io.out(style(io, "yellow", `  warning: ${n.name} is already set where forge runs: its value will be sent to this server`));
  }
  for (const o of plan.optional) io.out(style(io, "gray", `  optional ${o.kind} ${terminalSafe(o.name)} left out${o.description ? ` — ${terminalSafe(truncate(o.description, 80))}` : ""} (${optionalHint(o, shown)})`));
  for (const w of plan.warnings) io.out(style(io, "yellow", `  warning: ${terminalSafe(w)}`));
  io.out(style(io, "yellow", `  registry entries are their publishers', not forge's: review it (forge mcp list), then forge mcp trust`));
  return 0;
}

const contentDigest = async (file: string): Promise<string | undefined> => (existsSync(file) ? mcpConfigDigest(await readFile(file, "utf8")) : undefined);

function keyValues(values: unknown, flag: string, sep: string): [string, string][] {
  const list = values === undefined ? [] : Array.isArray(values) ? values.map(String) : [String(values)];
  return list.map((item) => {
    const at = item.indexOf(sep);
    if (at <= 0) throw new ValidationError(`--${flag} must look like NAME${sep === "=" ? "=VALUE" : ": value"} (got "${item}")`);
    return [item.slice(0, at).trim(), item.slice(at + sep.length).trim()];
  });
}

/** `forge mcp catalog | add | remove`. */
export async function mcpEdit(action: "catalog" | "add" | "remove", args: CommandArgs, io: Io, paths: WorkspacePaths): Promise<number> {
  for (const flag of ["var", "version", "name", "package", "remote"]) {
    if (args.values[flag] !== undefined && !(action === "add" && isRegistryName(args.positionals[1] ?? ""))) throw new ValidationError(`--${flag} is for adding a server from the MCP Registry (forge mcp add <namespace/name>)`);
  }
  if (action === "catalog") {
    if (args.values["json"]) printJson(io, MCP_CATALOG);
    else {
      io.out(table(["id", "needs", "description"], MCP_CATALOG.map((e) => [e.id, e.needs?.join(", ") ?? "-", e.description])));
      io.out("\nforge mcp add <id> adds one to this workspace's MCP config. Review what it runs (forge mcp list) before you trust it.");
    }
    return 0;
  }
  const file = activeMcpConfig(paths);
  const shown = relative(paths.root, file) || file;
  const [, name, ...command] = args.positionals;
  if (!name) throw new ValidationError(`mcp ${action} needs a server name${action === "add" ? " or a catalog id (forge mcp catalog)" : ""}`);

  if (action === "remove") {
    const removed = await removeMcpServer(file, name);
    if (!removed) throw new ValidationError(`${shown} has no MCP server "${name}"`);
    io.out(`removed ${name} from ${shown}`);
    return 0;
  }

  // add
  if (isRegistryName(name)) return addFromRegistry(name, args, io, file, shown);
  const envPairs = keyValues(args.values["env"], "env", "=");
  const headerPairs = keyValues(args.values["header"], "header", ":");
  for (const [k, v] of envPairs) assertNoLiteralSecret("env", k, v);
  for (const [k, v] of headerPairs) assertNoLiteralSecret("header", k, v);
  const url = args.values["url"] as string | undefined;
  let server: Record<string, unknown>;
  let notes: string[] = [];
  if (url !== undefined) {
    if (command.length) throw new ValidationError("give either --url (a remote server) or a command after --, not both");
    if (!/^https?:\/\/[^\s]+$/.test(url)) throw new ValidationError("--url must be an http(s) URL");
    if (/^http:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url)) throw new ValidationError("--url must use https unless the server is on this machine");
    if (envPairs.length) throw new ValidationError("--env is for local servers; a remote one takes --header");
    server = { type: "http", url, ...(headerPairs.length ? { headers: Object.fromEntries(headerPairs) } : {}) };
  } else if (command.length) {
    if (headerPairs.length) throw new ValidationError("--header is for remote servers (--url)");
    const [cmd, ...cmdArgs] = command as [string, ...string[]];
    server = { command: cmd, args: cmdArgs, ...(envPairs.length ? { env: Object.fromEntries(envPairs) } : {}) };
  } else {
    const entry = catalogEntry(name);
    if (!entry) throw new ValidationError(`"${name}" is not in the catalog (forge mcp catalog); for your own server: forge mcp add ${name} -- <command> [args…]`);
    if (headerPairs.length) throw new ValidationError("--header is for remote servers (--url)");
    const env = { ...(entry.server.env ?? {}), ...Object.fromEntries(envPairs) };
    server = { command: entry.server.command, args: [...entry.server.args], ...(Object.keys(env).length ? { env } : {}) };
    notes = [
      `runs ${entry.package.registry === "npm" ? "npm" : "PyPI"} package ${entry.package.name}`,
      ...(entry.needs?.length ? [`needs ${entry.needs.join(", ")} in the environment forge runs in`] : []),
      ...(entry.note ? [entry.note] : []),
    ];
  }

  // A config that was trusted (or did not exist) stays trusted: the only change is the user's own.
  const store = fileMcpTrustStore();
  const before = await contentDigest(file);
  const wasTrusted = before === undefined || (await store.isTrusted(file, before));
  const { replaced } = await addMcpServer(file, name, server, { replace: Boolean(args.values["force"]) });
  if (wasTrusted) await store.trust(file, (await contentDigest(file)) as string);
  if (args.values["json"]) {
    printJson(io, { file: shown, name, server, replaced, trusted: wasTrusted });
    return 0;
  }
  io.out(`${replaced ? "replaced" : "added"} ${style(io, "bold", name)} in ${shown}: ${url ?? [server["command"], ...((server["args"] as string[] | undefined) ?? [])].join(" ")}`);
  for (const n of notes) io.out(style(io, "gray", `  ${n}`));
  io.out(
    wasTrusted
      ? `  ready: agents with \`mcp: [${name}]\` (or \`mcp: true\`) get its tools; forge mcp list --connect shows them`
      : style(io, "yellow", `  ${shown} was not trusted before this edit: review it (forge mcp list), then forge mcp trust`),
  );
  return 0;
}
