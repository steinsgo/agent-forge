// Scripted MCP server for tests: newline-delimited JSON-RPC over stdio. Each
// request is answered from SCRIPTED_MCP (JSON): { "<method>": reply | [reply per
// call, the last one repeating] }, where a reply is {"result": …}, {"error": {…}}
// or {"raw": "<a line written as is>"}. Methods not in the script get
// "method not found"; initialize defaults to a plain handshake. A reply may
// also carry "before": ["<line>", …] (written first, as is) and "end": true
// (the reply is written without its newline and the server exits).
import { createInterface } from "node:readline";

const script = JSON.parse(process.env.SCRIPTED_MCP ?? "{}");
const calls = new Map();

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.id === undefined || typeof msg.method !== "string") return; // notifications and replies
  let entry = script[msg.method];
  if (entry === undefined && msg.method === "initialize") {
    entry = { result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "scripted", version: "1" } } };
  }
  if (Array.isArray(entry)) {
    const n = (calls.get(msg.method) ?? 0) + 1;
    calls.set(msg.method, n);
    entry = entry[Math.min(n, entry.length) - 1];
  }
  if (entry === undefined) entry = { error: { code: -32601, message: `no ${msg.method} here` } };
  for (const line of entry.before ?? []) process.stdout.write(`${line}\n`);
  if (entry.raw !== undefined) return void process.stdout.write(`${entry.raw}\n`);
  const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...(entry.error ? { error: entry.error } : { result: entry.result }) });
  if (entry.end) return void process.stdout.write(reply, () => process.exit(0));
  process.stdout.write(`${reply}\n`);
});
rl.on("close", () => process.exit(0));
