/**
 * Well-known MCP servers `forge mcp add <id>` can configure in one step.
 * Package names, launch commands and variable names were checked against the
 * npm and PyPI registries and each package's README (2026-12-07); deprecated
 * packages (the archived GitHub and Puppeteer servers, @stripe/mcp) are left out.
 * Keys never appear here: entries that need one read it from the environment
 * through a `${VAR}` reference.
 */
export interface McpCatalogEntry {
  id: string;
  description: string;
  /** The server definition written to the MCP config. */
  server: { command: string; args: string[]; env?: Record<string, string> };
  /** Where the code comes from, for the user to look at before trusting it. */
  package: { registry: "npm" | "pypi"; name: string };
  /** Environment variables the server needs (set them where forge runs). */
  needs?: string[];
  /** Anything else worth knowing before using it. */
  note?: string;
}

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    id: "filesystem",
    description: "Read, write and search files — confined to this workspace",
    server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "${FORGE_ROOT}"] },
    package: { registry: "npm", name: "@modelcontextprotocol/server-filesystem" },
    note: "forge's own read_file/list_files/search_text already cover reading; this adds edits and moves for MCP-only agents",
  },
  {
    id: "git",
    description: "Git status, diff, log, commit … confined to this workspace's repository",
    server: { command: "uvx", args: ["mcp-server-git", "--repository", "${FORGE_ROOT}"] },
    package: { registry: "pypi", name: "mcp-server-git" },
    note: "needs uv (https://docs.astral.sh/uv/); --repository keeps it inside this repository",
  },
  {
    id: "fetch",
    description: "Fetch web pages and convert them to Markdown",
    server: { command: "uvx", args: ["mcp-server-fetch"] },
    package: { registry: "pypi", name: "mcp-server-fetch" },
    note: "needs uv; fetched pages are untrusted input for the agent",
  },
  {
    id: "time",
    description: "Current time and time-zone conversion",
    server: { command: "uvx", args: ["mcp-server-time"] },
    package: { registry: "pypi", name: "mcp-server-time" },
    note: "needs uv",
  },
  {
    id: "memory",
    description: "A knowledge-graph memory (separate from forge's own memory)",
    server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
    package: { registry: "npm", name: "@modelcontextprotocol/server-memory" },
  },
  {
    id: "sequential-thinking",
    description: "A step-by-step thinking scratchpad tool",
    server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] },
    package: { registry: "npm", name: "@modelcontextprotocol/server-sequential-thinking" },
  },
  {
    id: "everything",
    description: "MCP's reference test server (tools, resources, prompts) — for trying MCP out",
    server: { command: "npx", args: ["-y", "@modelcontextprotocol/server-everything"] },
    package: { registry: "npm", name: "@modelcontextprotocol/server-everything" },
  },
  {
    id: "playwright",
    description: "Drive a real browser (Playwright): navigate, click, fill forms, read pages",
    server: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
    package: { registry: "npm", name: "@playwright/mcp" },
    note: "downloads a browser on first use",
  },
  {
    id: "chrome-devtools",
    description: "Chrome DevTools: performance traces, network, console, screenshots",
    server: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
    package: { registry: "npm", name: "chrome-devtools-mcp" },
  },
  {
    id: "context7",
    description: "Up-to-date library documentation and code examples (Context7)",
    server: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
    package: { registry: "npm", name: "@upstash/context7-mcp" },
    note: "works without a key; for higher limits add --env CONTEXT7_API_KEY='${CONTEXT7_API_KEY}'",
  },
  {
    id: "brave-search",
    description: "Web, news and image search (Brave Search API)",
    server: { command: "npx", args: ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"], env: { BRAVE_API_KEY: "${BRAVE_API_KEY}" } },
    package: { registry: "npm", name: "@brave/brave-search-mcp-server" },
    needs: ["BRAVE_API_KEY"],
  },
  {
    id: "notion",
    description: "Search and edit a Notion workspace",
    server: { command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "${NOTION_TOKEN}" } },
    package: { registry: "npm", name: "@notionhq/notion-mcp-server" },
    needs: ["NOTION_TOKEN"],
  },
  {
    id: "sentry",
    description: "Sentry issues, events and releases",
    server: { command: "npx", args: ["-y", "@sentry/mcp-server@latest"], env: { SENTRY_AUTH_TOKEN: "${SENTRY_AUTH_TOKEN}" } },
    package: { registry: "npm", name: "@sentry/mcp-server" },
    needs: ["SENTRY_AUTH_TOKEN"],
    note: "needs Node.js 22.15 or later",
  },
];

export function catalogEntry(id: string): McpCatalogEntry | undefined {
  return MCP_CATALOG.find((e) => e.id === id);
}
