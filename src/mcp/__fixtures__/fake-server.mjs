// Fake MCP server for tests: newline-delimited JSON-RPC 2.0 over stdio.
// Behaviour switches (environment variables):
//   FAKE_MCP_PROTOCOL=<v>        answer initialize with this protocol version
//   FAKE_MCP_EXIT_ON_START=<code> write to stderr and exit immediately
//   FAKE_MCP_IGNORE_EOF=1         keep running after stdin closes
//   FAKE_MCP_IGNORE_SIGTERM=1     ignore SIGTERM (needs SIGKILL)
import { createInterface } from "node:readline";

const env = process.env;
const stats = {
  clientInfo: null,
  requestedProtocol: null,
  clientCapabilities: null,
  initialized: false,
  pingReplies: [],
  methodNotFoundReplies: [],
  cancelled: [],
  slowIds: [],
  envKeys: Object.keys(env).sort(),
};

const TOOLS = [
  {
    name: "echo",
    description: "Echo the given text back.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "add",
    description: "Add two numbers.",
    inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  },
  { name: "fail", description: "Always reports a tool error.", inputSchema: { type: "object" } },
  // --- page 2 ---
  { name: "slow", description: "Never answers.", inputSchema: { type: "object" } },
  { name: "image", description: "Returns a tiny image and a caption.", inputSchema: { type: "object" } },
  { name: "crash", description: "Exits the server process.", inputSchema: { type: "object" } },
  { name: "big", description: "Returns a large text.", inputSchema: { type: "object", properties: { size: { type: "number" } } } },
  { name: "stats", description: "Reports what the server observed.", inputSchema: { type: "object" } },
  { name: "add_tool", description: "Registers the dynamic tool and notifies the client.", inputSchema: { type: "object" } },
];
const PAGE_SIZE = 3;

const write = (text) => process.stdout.write(text);
const line = (msg) => `${JSON.stringify(msg)}\n`;
const reply = (id, result) => write(line({ jsonrpc: "2.0", id, result }));
const replyError = (id, code, message) => write(line({ jsonrpc: "2.0", id, error: { code, message } }));
const text = (t) => ({ content: [{ type: "text", text: t }] });

process.stderr.write("fake-server: starting\n");

if (env.FAKE_MCP_EXIT_ON_START) {
  process.stderr.write("fake-server: refusing to start (FAKE_MCP_EXIT_ON_START)\n", () => {
    process.exit(Number(env.FAKE_MCP_EXIT_ON_START));
  });
} else {
  if (env.FAKE_MCP_IGNORE_SIGTERM) {
    process.on("SIGTERM", () => process.stderr.write("fake-server: ignoring SIGTERM\n"));
  }
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (raw) => {
    if (!raw.trim()) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      process.stderr.write(`fake-server: bad line ${raw}\n`);
      return;
    }
    handle(msg);
  });
  rl.on("close", () => {
    if (env.FAKE_MCP_IGNORE_EOF) setInterval(() => {}, 1000);
    else process.exit(0);
  });
}

function handle(msg) {
  // Responses to our own requests.
  if (msg.method === undefined) {
    if (msg.id === "srv-ping") stats.pingReplies.push(msg.result ?? msg.error);
    if (msg.id === "srv-roots") stats.methodNotFoundReplies.push(msg.error ?? msg.result);
    return;
  }
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize":
      stats.clientInfo = params.clientInfo;
      stats.requestedProtocol = params.protocolVersion;
      stats.clientCapabilities = params.capabilities;
      return reply(id, {
        protocolVersion: env.FAKE_MCP_PROTOCOL || params.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fake-server", version: "1.2.3" },
        instructions: "Use echo to repeat text.",
      });
    case "notifications/initialized":
      stats.initialized = true;
      // Several messages (and a non-JSON line) in one write.
      write(
        "this line is not JSON\n" +
          line({ jsonrpc: "2.0", id: "srv-ping", method: "ping" }) +
          line({ jsonrpc: "2.0", id: "srv-roots", method: "roots/list" }) +
          line({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello from fake" } }),
      );
      return;
    case "notifications/cancelled":
      stats.cancelled.push(params);
      return;
    case "ping":
      return reply(id, {});
    case "tools/list": {
      if (params.cursor === undefined) {
        // Split the first page across two writes to exercise partial-line handling.
        const out = line({ jsonrpc: "2.0", id, result: { tools: TOOLS.slice(0, PAGE_SIZE), nextCursor: "page-2" } });
        const cut = Math.floor(out.length / 2);
        write(out.slice(0, cut));
        setTimeout(() => write(out.slice(cut)), 20);
        return;
      }
      if (params.cursor === "page-2") return reply(id, { tools: TOOLS.slice(PAGE_SIZE) });
      return replyError(id, -32602, `Invalid cursor: ${params.cursor}`);
    }
    case "tools/call":
      return callTool(id, params.name, params.arguments ?? {});
    default:
      if (id !== undefined) replyError(id, -32601, `Method not found: ${method}`);
  }
}

function callTool(id, name, args) {
  switch (name) {
    case "echo":
      return reply(id, text(String(args.text)));
    case "add": {
      const sum = Number(args.a) + Number(args.b);
      return reply(id, { ...text(String(sum)), structuredContent: { sum } });
    }
    case "fail":
      return reply(id, { ...text("something went wrong"), isError: true });
    case "slow":
      stats.slowIds.push(id);
      return;
    case "image":
      return reply(id, {
        content: [
          { type: "image", data: Buffer.alloc(16, 7).toString("base64"), mimeType: "image/png" },
          { type: "text", text: "a tiny square" },
        ],
      });
    case "crash":
      process.stderr.write("fake-server: fatal: boom\n", () => process.exit(3));
      return;
    case "big":
      return reply(id, text("0123456789".repeat(Math.ceil((args.size ?? 200_000) / 10))));
    case "stats":
      return reply(id, text(JSON.stringify(stats)));
    case "add_tool":
      if (!TOOLS.some((t) => t.name === "dynamic")) {
        TOOLS.push({ name: "dynamic", description: "Added at runtime.", inputSchema: { type: "object" } });
      }
      reply(id, text("added"));
      write(line({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
      return;
    default:
      return replyError(id, -32602, `Unknown tool: ${name}`);
  }
}
