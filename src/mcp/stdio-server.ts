import { errorMessage } from "../core/errors.js";
import { classifyJsonRpc, DEFAULT_MAX_LINE_CHARS, LineDecoder, type JsonRpcId } from "./jsonrpc.js";
import { mcpToolAnswerer, type McpServedTools } from "./server.js";

export interface McpStdioServerOptions extends McpServedTools {
  /** Where requests come from (process.stdin for `forge mcp serve`). */
  input: NodeJS.ReadableStream;
  /** Where replies go (process.stdout): nothing else may write to it. */
  output: NodeJS.WritableStream;
  /** Diagnostics (stderr in the CLI): bad lines, write failures. */
  onLog?: (message: string) => void;
  /** Tool calls running at once; more wait their turn (default 4). */
  maxConcurrentCalls?: number;
  /** Longest accepted request line (default 32 Mi characters). */
  maxMessageChars?: number;
}

export interface McpStdioServer {
  /** Resolves once the input has ended (the client went away) and every call has finished or been aborted. */
  readonly done: Promise<void>;
  /** Tool calls served so far. */
  readonly calls: number;
  /** Stop reading, abort the calls still running and wait for them. */
  close(): Promise<void>;
}

type Json = Record<string, unknown>;

/**
 * A tool-serving MCP server over the stdio transport: newline-delimited
 * JSON-RPC on `input`/`output`. Requests are answered concurrently (tool calls
 * up to `maxConcurrentCalls` at a time), `notifications/cancelled` aborts the
 * call it names (no reply is sent for it, as the spec asks), and the end of the
 * input aborts whatever is still running — nobody is left to read the result.
 */
export function serveMcpStdio(opts: McpStdioServerOptions): McpStdioServer {
  const log = opts.onLog ?? (() => {});
  const maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrentCalls ?? 4));
  const running = new Map<JsonRpcId, AbortController>();
  const pending = new Set<Promise<void>>();
  const queue: (() => void)[] = [];
  let active = 0;
  let calls = 0;
  let ended = false;
  let writable = true;

  const answer = mcpToolAnswerer({
    ...opts,
    call: (name, input, signal) => {
      calls++;
      return opts.call(name, input, signal);
    },
  });

  const write = (message: unknown) => {
    if (!writable) return;
    try {
      opts.output.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      writable = false;
      log(`could not write a reply: ${errorMessage(err)}`);
    }
  };
  opts.output.on?.("error", (err: Error) => {
    writable = false;
    log(`output closed: ${errorMessage(err)}`);
    stop();
  });

  /** Wait for a free slot (tool calls only: cheap requests are never queued behind runs). */
  const slot = (): Promise<void> => {
    if (active < maxConcurrent) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) =>
      queue.push(() => {
        active++;
        resolve();
      }),
    );
  };
  const release = () => {
    active--;
    queue.shift()?.();
  };

  const handle = async (message: unknown): Promise<Json | undefined> => {
    const msg = classifyJsonRpc(message);
    if (msg.kind === "notification") {
      if (msg.method === "notifications/cancelled") {
        const id = msg.params?.["requestId"];
        if (typeof id === "string" || typeof id === "number") running.get(id)?.abort(new Error(String(msg.params?.["reason"] ?? "cancelled by the client")));
      }
      return undefined;
    }
    // A request with an id that is neither a string nor a number is not run (it could not be cancelled or queued).
    if (msg.kind === "invalid") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: `invalid request: ${msg.reason}` } };
    if (msg.kind !== "request") return answer(message);
    if (msg.method !== "tools/call") return answer(message);
    const controller = new AbortController();
    if (running.has(msg.id)) return { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `request id ${String(msg.id)} is already in use` } };
    running.set(msg.id, controller);
    await slot();
    try {
      if (controller.signal.aborted) return undefined;
      const reply = await answer(message, controller.signal);
      // A cancelled request gets no reply (the client has stopped waiting for it).
      return controller.signal.aborted ? undefined : reply;
    } finally {
      release();
      running.delete(msg.id);
    }
  };

  const track = (work: Promise<void>) => {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };

  const onLine = (line: string) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${errorMessage(err)}` } });
      return;
    }
    if (Array.isArray(parsed)) {
      // A batch (protocol versions before 2025-06-18): one array of replies, once all are ready.
      if (parsed.length === 0) {
        write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "empty batch" } });
        return;
      }
      track(
        Promise.all(parsed.map((m) => handle(m).catch((err: unknown) => internalError(m, err)))).then((replies) => {
          const out = replies.filter((r): r is Json => r !== undefined);
          if (out.length > 0) write(out);
        }),
      );
      return;
    }
    track(
      handle(parsed)
        .catch((err: unknown) => internalError(parsed, err))
        .then((reply) => {
          if (reply) write(reply);
        }),
    );
  };

  const internalError = (m: unknown, err: unknown): Json | undefined => {
    const msg = classifyJsonRpc(m);
    return msg.kind === "request" ? { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: errorMessage(err) } } : undefined;
  };

  const decoder = new LineDecoder(opts.maxMessageChars ?? DEFAULT_MAX_LINE_CHARS, (chars) => log(`dropped a request of ${chars} characters (over the size limit)`));
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => (resolveDone = resolve));

  const onData = (chunk: string | Buffer) => {
    for (const line of decoder.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) onLine(line);
  };
  const stop = () => {
    if (ended) return;
    ended = true;
    opts.input.removeListener("data", onData);
    (opts.input as NodeJS.ReadableStream & { pause?: () => void }).pause?.();
    for (const c of running.values()) c.abort(new Error("the MCP client disconnected"));
    void (async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
      resolveDone();
    })();
  };
  (opts.input as NodeJS.ReadableStream & { setEncoding?: (e: BufferEncoding) => void }).setEncoding?.("utf8");
  opts.input.on("data", onData);
  opts.input.once("end", stop);
  opts.input.once("close", stop);
  opts.input.once("error", (err: Error) => {
    log(`input failed: ${errorMessage(err)}`);
    stop();
  });

  return {
    done,
    get calls() {
      return calls;
    },
    close: async () => {
      stop();
      // Let go of the input too: a client that keeps stdin open must not keep the process alive.
      (opts.input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      await done;
    },
  };
}
