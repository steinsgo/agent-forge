import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import { listRuns, readTrace } from "../tracing/recorder.js";
import { sendOtlp, traceToOtlp } from "../tracing/otlp.js";
import { printJson, resolvePaths, type Command } from "./commands.js";

export const exportCommand: Command = {
  usage: "export <traceId|latest> [--out file.json] [--endpoint http://host:4318/v1/traces]",
  summary: "Export a trace as OpenTelemetry (OTLP/JSON) spans — file, stdout or an OTLP/HTTP collector",
  options: { out: { type: "string" }, endpoint: { type: "string" } },
  async run(args, io) {
    const paths = resolvePaths(args, io);
    let id = args.positionals[0] ?? "latest";
    if (id === "latest") {
      const [last] = await listRuns(paths, { limit: 1, rootOnly: true });
      if (!last) throw new ValidationError("no runs recorded yet");
      id = last.traceId;
    }
    const events = await readTrace(paths, id);
    if (events.length === 0) throw new ValidationError(`no events for trace ${id}`);
    const payload = traceToOtlp(id, events);
    const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans.length ?? 0;
    const endpoint = args.values["endpoint"] as string | undefined;
    const out = args.values["out"] as string | undefined;
    if (endpoint) {
      if (!/^https?:\/\//.test(endpoint)) throw new ValidationError("--endpoint must be an http(s) URL");
      await sendOtlp(endpoint, payload);
      io.out(`sent ${spans} spans for trace ${id} to ${endpoint}`);
    } else if (out) {
      await writeFile(resolve(io.cwd, out), JSON.stringify(payload, null, 2), "utf8");
      io.out(`wrote ${spans} spans for trace ${id} to ${out}`);
    } else {
      printJson(io, payload);
    }
    return 0;
  },
};
