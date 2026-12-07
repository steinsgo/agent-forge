import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { ValidationError } from "../core/errors.js";
import { catalogEntry, MCP_CATALOG } from "../mcp/catalog.js";
import { activeMcpConfig, addMcpServer, assertNoLiteralSecret, removeMcpServer } from "../mcp/edit.js";
import { fileMcpTrustStore, mcpConfigDigest } from "../mcp/trust.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import { printJson, type CommandArgs } from "./commands.js";
import { style, table, type Io } from "./format.js";

export const MCP_EDIT_HELP =
  "add: forge mcp add <catalog-id> | forge mcp add <name> -- <command> [args…] | forge mcp add <name> --url https://… [--header 'Name: value']\n" +
  "  --env KEY=VALUE (repeatable; keys as ${VAR} references, never literal: the file is usually committed), --force replaces a server.\n" +
  "  The config stays trusted if it was trusted before (your own edit); otherwise review and `forge mcp trust` as usual.\n" +
  "catalog: well-known servers `add` can set up by id.  remove <name>: take a server out.";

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
