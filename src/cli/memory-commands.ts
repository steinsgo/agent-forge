import { ValidationError } from "../core/errors.js";
import { FileMemoryStore, isMemoryKind, type MemoryKind } from "../memory/index.js";
import { positiveInt, printJson, resolvePaths, type Command } from "./commands.js";
import { table, truncate } from "./format.js";

export const memoryCommand: Command = {
  usage: "memory [list|search <query>|add <text>|forget <id>|compact] [--scope s] [--kind k] [--tags a,b] [--importance 1-5] [--limit N]",
  summary: "Inspect and edit persistent agent memory",
  help: "Scopes: global, project, agent:<name> (agents read global, project and their own scope by default).",
  options: {
    scope: { type: "string" },
    kind: { type: "string" },
    tags: { type: "string" },
    importance: { type: "string" },
    limit: { type: "string" },
  },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const store = new FileMemoryStore(paths.memoryDir);
    const [action = "list", ...rest] = args.positionals;
    const scope = args.values["scope"] as string | undefined;
    const kindArg = args.values["kind"] as string | undefined;
    if (kindArg !== undefined && !isMemoryKind(kindArg)) throw new ValidationError(`--kind must be fact, preference, episode or note`);
    const kind = kindArg as MemoryKind | undefined;
    const limit = positiveInt(args.values["limit"], "limit") ?? 50;

    if (action === "add") {
      const text = rest.join(" ").trim();
      if (!text) throw new ValidationError("memory add needs text");
      const tags = typeof args.values["tags"] === "string" ? (args.values["tags"] as string).split(",").map((t) => t.trim()).filter(Boolean) : undefined;
      const result = await store.add({
        text,
        ...(scope ? { scope } : {}),
        ...(kind ? { kind } : {}),
        ...(tags ? { tags } : {}),
        ...(args.values["importance"] !== undefined ? { importance: Number(args.values["importance"]) } : {}),
      });
      if (args.values["json"]) printJson(io, result);
      else io.out(`${result.action === "created" ? "Remembered" : "Updated"} ${result.record.id} (${result.record.scope})`);
      return 0;
    }
    if (action === "forget") {
      const id = rest[0];
      if (!id) throw new ValidationError("memory forget needs an id");
      const ok = await store.delete(id);
      io.out(ok ? `Forgot ${id}` : `No memory ${id}`);
      return ok ? 0 : 1;
    }
    if (action === "compact") {
      await store.compact();
      io.out("Compacted memory log.");
      return 0;
    }
    if (action === "search") {
      const query = rest.join(" ").trim();
      if (!query) throw new ValidationError("memory search needs a query");
      const hits = await store.search({ query, k: limit, ...(scope ? { scopes: [scope] } : {}), ...(kind ? { kinds: [kind] } : {}) });
      if (args.values["json"]) {
        printJson(io, hits);
        return 0;
      }
      if (hits.length === 0) io.out("No matching memories.");
      else io.out(table(["score", "id", "scope", "kind", "text"], hits.map((h) => [h.score.toFixed(2), h.record.id, h.record.scope, h.record.kind, truncate(h.record.text, 70)])));
      return 0;
    }
    if (action !== "list") throw new ValidationError(`unknown memory action "${action}"`);
    const records = await store.list({ ...(scope ? { scope } : {}), ...(kind ? { kind } : {}), limit });
    if (args.values["json"]) {
      printJson(io, records);
      return 0;
    }
    if (records.length === 0) io.out('No memories yet. Agents with `memory: true` save them via the remember tool, or: forge memory add "…"');
    else
      io.out(
        table(
          ["id", "scope", "kind", "imp", "updated", "text"],
          records.map((r) => [r.id, r.scope, r.kind, String(r.importance), r.updatedAt.slice(0, 10), truncate(r.text, 60)]),
        ),
      );
    return 0;
  },
};
