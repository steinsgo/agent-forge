import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Bm25Index } from "../core/bm25.js";
import { defineTool, optionalNumber, optionalString, type Tool } from "../core/tool.js";
import { estimateTokens } from "../tokens/estimate.js";
import { isSecretPath } from "../core/secrets.js";
import { DEFAULT_IGNORE, resolveInside, walk } from "./fs.js";

export interface RepoMapOptions {
  root: string;
  /** Directory names never scanned (default: node_modules, .git, dist, …). */
  ignore?: string[];
  /** Files larger than this are listed without symbols (default 512 KB). */
  maxFileBytes?: number;
  /** Stop scanning after this many files (default 5000). */
  maxFiles?: number;
  /** Total bytes read for symbol extraction per call (default 32 MB); later files are listed without symbols. */
  maxTotalBytes?: number;
}

/** Top-level declarations per language: cheap regexes, no parser (good enough to navigate). */
const SYMBOL_RULES: { ext: RegExp; patterns: RegExp[] }[] = [
  {
    ext: /\.(?:[cm]?[jt]sx?)$/,
    patterns: [
      /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/,
      /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      /^(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    ],
  },
  { ext: /\.py$/, patterns: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^class\s+([A-Za-z_]\w*)/] },
  { ext: /\.go$/, patterns: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)/] },
  { ext: /\.rs$/, patterns: [/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|type)\s+([A-Za-z_]\w*)/] },
  { ext: /\.(?:java|kt|cs)$/, patterns: [/^\s{0,4}(?:public\s+|internal\s+)?(?:static\s+)?(?:final\s+|abstract\s+|sealed\s+|data\s+)?(?:class|interface|enum|record|object)\s+([A-Za-z_]\w*)/] },
  { ext: /\.rb$/, patterns: [/^\s{0,2}(?:class|module)\s+([A-Z]\w*)/, /^\s{0,2}def\s+([a-z_]\w*[?!]?)/] },
];

/** Top-level symbol names declared in a source file (empty for unknown languages). */
export function extractSymbols(path: string, text: string, max = 40): string[] {
  const rule = SYMBOL_RULES.find((r) => r.ext.test(path));
  if (!rule) return [];
  const out: string[] = [];
  for (const line of text.split("\n")) {
    for (const p of rule.patterns) {
      const m = p.exec(line);
      if (m?.[1] && !out.includes(m[1])) {
        out.push(m[1]);
        break;
      }
    }
    if (out.length >= max) break;
  }
  return out;
}

/**
 * `repo_map`: a compact map of the workspace — each source file with its
 * top-level symbols — within a token budget, optionally ranked by a query
 * (BM25 over paths and symbol names). One call replaces many list/read
 * round trips when an agent needs to find where something lives.
 */
export function repoMapTool(opts: RepoMapOptions): Tool {
  const ignore = new Set(opts.ignore ?? DEFAULT_IGNORE);
  const maxFileBytes = opts.maxFileBytes ?? 512 * 1024;
  const maxFiles = opts.maxFiles ?? 5000;
  const maxTotalBytes = opts.maxTotalBytes ?? 32 * 1024 * 1024;
  return defineTool(
    {
      name: "repo_map",
      description:
        "Map of the codebase: source files with their top-level functions, classes and types, within a token budget. " +
        "Pass `query` (e.g. \"budget enforcement\") to rank files by relevance, `path` to map one directory. Use it before reading files to find where things live.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory to map (default: workspace root)" },
          query: { type: "string", description: "Rank files by relevance to these words" },
          max_tokens: { type: "number", description: "Budget for the map (default 1500, max 8000)" },
        },
      },
    },
    async (input) => {
      const budget = Math.min(8000, Math.max(200, optionalNumber(input, "max_tokens") ?? 1500));
      const query = optionalString(input, "query")?.trim();
      const base = await realpath(resolve(opts.root));
      const dir = await resolveInside(opts.root, optionalString(input, "path") ?? ".");
      const entries: { path: string; symbols: string[] }[] = [];
      let scanned = 0;
      let bytesRead = 0;
      for await (const e of walk(dir, base, ignore, 12)) {
        if (e.isDir) continue;
        if (++scanned > maxFiles) break;
        const full = resolve(base, e.path);
        let symbols: string[] = [];
        // Names only for secrets files (a path under .git/ when mapping it): their contents are never read.
        if (!isSecretPath(e.path) && SYMBOL_RULES.some((r) => r.ext.test(e.path))) {
          const size = (await stat(full).catch(() => undefined))?.size ?? 0;
          if (size <= maxFileBytes && bytesRead + size <= maxTotalBytes) {
            bytesRead += size;
            symbols = extractSymbols(e.path, await readFile(full, "utf8").catch(() => ""));
          }
        }
        entries.push({ path: e.path, symbols });
      }
      if (entries.length === 0) return "(no files)";

      let ordered = entries;
      if (query) {
        // Split identifiers so "BudgetGuard" or "cost_ledger" match "budget".
        const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./-]+/g, " ");
        const index = new Bm25Index(entries.map((x) => ({ id: x.path, text: `${words(x.path)} ${x.symbols.map(words).join(" ")}` })));
        const hits = index.search(query, entries.length);
        const rank = new Map(hits.map((h, i) => [h.id, i]));
        ordered = [...entries].sort((a, b) => (rank.get(a.path) ?? Infinity) - (rank.get(b.path) ?? Infinity));
        if (hits.length === 0) ordered = entries;
      }
      const lines: string[] = [];
      let used = 0;
      for (const [i, x] of ordered.entries()) {
        const line = x.symbols.length ? `${x.path}: ${x.symbols.join(", ")}` : x.path;
        const cost = estimateTokens(line) + 1;
        if (used + cost > budget) {
          lines.push(`… ${ordered.length - i} more files (narrow with path or query, or raise max_tokens)`);
          break;
        }
        lines.push(line);
        used += cost;
      }
      return lines.join("\n");
    },
  );
}
