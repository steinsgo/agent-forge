import { formatUsd } from "../pricing/models.js";
/** Terminal formatting helpers (no dependencies; respects NO_COLOR / non-TTY). */

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
  /** Stops long-running commands (`forge dashboard`) like Ctrl+C would — for tests and embedders. */
  signal?: AbortSignal;
}

/** stdout/stderr whose reader went away (`forge … | head`): writes stop instead of crashing on EPIPE. */
const closedStreams = new Set<NodeJS.WriteStream>();
let guarded = false;
function guardPipes(): void {
  if (guarded) return;
  guarded = true;
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") closedStreams.add(stream);
      else throw err;
    });
  }
}
const write = (stream: NodeJS.WriteStream, s: string) => {
  if (!closedStreams.has(stream)) stream.write(s.endsWith("\n") ? s : s + "\n");
};

export function processIo(): Io {
  guardPipes();
  return {
    out: (s) => write(process.stdout, s),
    err: (s) => write(process.stderr, s),
    cwd: process.cwd(),
    env: process.env,
    color: Boolean(process.stdout.isTTY) && !process.env["NO_COLOR"],
  };
}

const CODES = { bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], cyan: [36, 39], gray: [90, 39] } as const;
export type Style = keyof typeof CODES;

export function style(io: Pick<Io, "color">, s: Style, text: string): string {
  if (!io.color) return text;
  const [a, b] = CODES[s];
  return `\u001b[${a}m${text}\u001b[${b}m`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatPct(x: number): string {
  return `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
}

export function truncate(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : one.slice(0, Math.max(0, max - 1)) + "…";
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
function visibleLength(s: string): number {
  return [...s.replace(ANSI, "")].length;
}

/** Render rows as an aligned plain-text table. Numeric-looking cells right-align. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ""))));
  const isNum = (s: string) => /^[-$]?[\d.,]+[%kMs]?$|^\$|^\d+(ms|s)$/.test(s.replace(ANSI, "").trim());
  const fmt = (cells: string[]) =>
    cells
      .map((c, i) => {
        const pad = " ".repeat(Math.max(0, (widths[i] ?? 0) - visibleLength(c)));
        return isNum(c) ? pad + c : c + pad;
      })
      .join("  ")
      .trimEnd();
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  return [fmt(headers), sep, ...rows.map(fmt)].join("\n");
}

/**
 * After a cost: say how much of it an offline provider (echo, scripted) made up — all of it, or the
 * simulated part — measured from the calls themselves (an agent with its own `model:` still runs for real).
 */
export function simulatedNote(r: { simulatedCostUsd?: number; costUsd: number; simulatedCalls?: number; calls?: number }): string {
  if (!r.simulatedCostUsd && !r.simulatedCalls) return "";
  // By calls when known: a real call with no price costs $0 and must not make the rest look like all of it.
  const all = r.simulatedCalls !== undefined && r.calls !== undefined ? r.simulatedCalls >= r.calls : (r.simulatedCostUsd ?? 0) >= r.costUsd - 1e-9;
  if (all) return " simulated (offline provider, not spent)";
  const usd = formatUsd(r.simulatedCostUsd ?? 0);
  return /^\$0(\.0+)?$/.test(usd) && r.simulatedCalls ? ` (${r.simulatedCalls} call(s) simulated, not spent)` : ` (incl. ${usd} simulated, not spent)`;
}
