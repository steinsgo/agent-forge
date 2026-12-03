import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/** A process found as a descendant: its pid and, where the system tells, when it started (its identity). */
export interface ProcessRef {
  pid: number;
  /** Start time (Linux: clock ticks since boot): a later pid with another start is a different process. */
  start?: string;
}

/** ppid and start time from /proc/<pid>/stat (Linux), or undefined (gone, or no /proc). */
function procStat(pid: number): { ppid: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after the command name (which may contain spaces and parentheses): state, ppid, …, starttime (22nd).
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(rest[1]);
    const start = rest[19];
    return Number.isNaN(ppid) || start === undefined ? undefined : { ppid, start };
  } catch {
    return undefined;
  }
}

/** Every process's parent, from /proc (Linux, no `ps` needed) or `ps` elsewhere; undefined when neither works. */
function processTable(): Map<number, { ppid: number; start?: string }> | undefined {
  if (process.platform === "linux") {
    try {
      const table = new Map<number, { ppid: number; start?: string }>();
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const st = procStat(Number(name));
        if (st) table.set(Number(name), st);
      }
      if (table.size > 0) return table;
    } catch {
      // no /proc: try ps
    }
  }
  if (process.platform === "win32") return undefined;
  let out: string;
  try {
    out = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
  } catch {
    return undefined;
  }
  const table = new Map<number, { ppid: number; start?: string }>();
  for (const line of out.split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || pp === undefined || Number.isNaN(pp)) continue;
    table.set(p, { ppid: pp });
  }
  return table;
}

/** Every descendant of `pid`, with its identity where available (empty when the system cannot tell). */
export function descendants(pid: number): ProcessRef[] {
  const table = processTable();
  if (!table) return [];
  const children = new Map<number, number[]>();
  for (const [p, { ppid }] of table) children.set(ppid, [...(children.get(ppid) ?? []), p]);
  const out: ProcessRef[] = [];
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length) {
    const p = stack.pop() as number;
    const start = table.get(p)?.start;
    out.push(start === undefined ? { pid: p } : { pid: p, start });
    stack.push(...(children.get(p) ?? []));
  }
  return out;
}

/** PIDs of every descendant of `pid` (empty where the system cannot tell). */
export function descendantPids(pid: number): number[] {
  return descendants(pid).map((p) => p.pid);
}

/** Send `sig` to each pid, ignoring ones already gone. */
export function signalAll(pids: readonly number[], sig: NodeJS.Signals): void {
  for (const p of pids) {
    try {
      process.kill(p, sig);
    } catch {
      // already gone
    }
  }
}

/**
 * Send `sig` to each process that is still the one that was found: a pid whose start time changed
 * belongs to another process now (pids are reused) and is left alone.
 */
export function signalProcesses(refs: readonly ProcessRef[], sig: NodeJS.Signals): void {
  for (const ref of refs) {
    if (ref.start !== undefined && procStat(ref.pid)?.start !== ref.start) continue;
    try {
      process.kill(ref.pid, sig);
    } catch {
      // already gone
    }
  }
}
