// Tests never touch the network (see CLAUDE.md): a fetch to anything but the
// loopback interface fails loudly here instead of reaching a real service.
// Local stand-in servers (dashboard, MCP bridge, OpenAI-compatible fakes) bind 127.0.0.1.
const realFetch = globalThis.fetch;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const host = new URL(href).hostname;
  if (!LOOPBACK.has(host)) throw new Error(`tests must not touch the network: fetch(${new URL(href).origin})`);
  return realFetch(input, init);
}) as typeof fetch;
