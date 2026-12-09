import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { assertRealDirs, writeFileAtomic } from "../storage/safe-write.js";
import { errorMessage, ValidationError } from "../core/errors.js";
import type { ForgeEvent } from "../core/events.js";
import { readArtifact } from "../orchestration/artifacts.js";
import { requirePngDrawer, svgSize, type PngDrawer } from "../orchestration/png.js";
import { recordedOutputs } from "../orchestration/rerun.js";
import type { ResolvedOutput } from "../orchestration/workflow.js";
import type { WorkspacePaths } from "../storage/workspace.js";
import type { CommandArgs } from "./commands.js";
import { printJson } from "./commands.js";
import { style, truncate, type Io } from "./format.js";
import { terminalSafe } from "./session.js";

/** Declared outputs on the terminal: their text on stdout (as the run printed it), where the images are and what is partial or missing on stderr. */
export function printOutputs(io: Io, outputs: readonly ResolvedOutput[]): void {
  const texts = outputs.filter((o) => o.type === "text" && o.status !== "missing").map((o) => o.text ?? "");
  if (texts.length) io.out(texts.join("\n\n"));
  for (const o of outputs) {
    const name = o.label ? `${o.label} (${o.node})` : o.node;
    if (o.status === "missing") io.err(style(io, "red", `${name}: missing — ${o.reason}`));
    else if (o.status === "partial") io.err(style(io, "yellow", `${name}: partial — ${o.reason}; ${o.type === "image" ? "images" : "printed"}: ${o.from}'s result instead`));
    for (const a of o.artifacts ?? []) io.err(`${name}: .forge/artifacts/${a.path}${a.width && a.height ? ` (${a.width}×${a.height})` : ""}`);
    for (const u of o.unattached ?? []) io.err(style(io, "yellow", `${name}: not attached: ${u.file} — ${u.reason}`));
  }
}

/**
 * A file name from a label or a file's name: path and control characters out, the rest (CJK included)
 * kept — as the dashboard's Download all names them. A long one is cut in its stem, by whole characters,
 * to 80 characters and 200 UTF-8 bytes, so its extension stays and the name fits every file system
 * (255 bytes, with the "01 " and " (partial).txt" put around it).
 */
export function outputFileName(s: string): string {
  // Path and control characters, C1 controls and the marks that turn text around (a name that reads "txt.exe").
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(clean)?.[0] ?? "";
  let stem = "";
  let bytes = Buffer.byteLength(ext);
  let chars = 0;
  for (const ch of clean.slice(0, clean.length - ext.length)) {
    const b = Buffer.byteLength(ch);
    if (chars + 1 > 80 || bytes + b > 200) break;
    stem += ch;
    bytes += b;
    chars++;
  }
  stem = stem.trim();
  if (!stem || stem === "." || stem === "..") return `output${ext}`;
  return `${stem}${ext}`;
}

/**
 * Write a file in a folder the user chose, replacing one that is there: the old entry is removed first
 * and the new one created afresh (never written through: a symlink left there would point elsewhere).
 */
export async function replaceFile(path: string, data: Uint8Array | string): Promise<void> {
  await unlink(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  await writeFile(path, data, { flag: "wx" });
}

/**
 * The outputs written into `dir` as the dashboard's Download all lays them out: `01 <label>.txt` for each
 * text, each image as it is, and outputs.txt saying what is what. Nothing is overwritten unless `force`.
 * With `png`, each SVG gets a PNG next to it, drawn at its size; one that cannot be drawn is noted in
 * outputs.txt and passed to `onProblem`, and the rest is saved all the same.
 */
export async function saveOutputs(
  paths: WorkspacePaths,
  traceId: string,
  r: NonNullable<ReturnType<typeof recordedOutputs>>,
  dir: string,
  force: boolean,
  opts: { png?: PngDrawer; onProblem?: (message: string) => void } = {},
): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  if (!force && (await readdir(dir)).length) throw new ValidationError(`${dir} is not empty (--force writes into it)`);
  const real = await realpath(dir);
  const list = savedListPath(paths, real);
  // One save into a folder at a time: two clean-ups would remove each other's new files.
  await assertRealDirs(paths.root, dirname(list));
  await mkdir(dirname(list), { recursive: true });
  const release = await lockSaves(list.replace(/\.json$/, ".lock"), dir);
  try {
    const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
    if (force) {
      // The files an earlier save from this workspace wrote here, as it wrote them (the sha256 of each is kept
      // under .forge/saves), go first: a partial stand-in left next to this run's final text would read as part
      // of it. A file changed since, and any other file, stays.
      let before: unknown;
      const text = await readFile(list, "utf8").catch(() => undefined);
      if (text !== undefined) {
        try {
          before = JSON.parse(text) as unknown;
        } catch {
          opts.onProblem?.(`${list} is not a record forge can read: nothing an earlier save wrote is removed`);
        }
      }
      const rec = before && typeof before === "object" ? (before as { dir?: unknown; files?: unknown }) : undefined;
      const unchecked: string[] = [];
      for (const f of rec?.dir === real && Array.isArray(rec.files) ? (rec.files as unknown[]) : []) {
        const e = typeof f === "string" ? { name: f } : f && typeof f === "object" ? (f as { name?: unknown; sha256?: unknown }) : undefined;
        if (!e || !plainName(e.name)) continue;
        const s = await lstat(join(dir, e.name)).catch(() => undefined);
        if (!s?.isFile()) continue;
        // A record from before forge kept contents' hashes: those files cannot be told from yours, so they stay.
        if (typeof e.sha256 !== "string" || s.size > 256 * 1024 * 1024) {
          unchecked.push(e.name);
          continue;
        }
        const data = await readFile(join(dir, e.name)).catch(() => undefined);
        if (data && sha(data) === e.sha256) {
          await unlink(join(dir, e.name)).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err; // another save removed it first
          });
        } else opts.onProblem?.(`${e.name}: kept — it changed after forge saved it there`);
      }
      if (unchecked.length) opts.onProblem?.(`kept ${unchecked.join(", ")}: saved before forge recorded what it wrote, so it cannot tell them from yours`);
    }
    // What this save wrote, kept up to date file by file (a save stopped half-way is recorded too), for a later
    // save into the same folder with --force; never a link followed in .forge.
    const saved: { name: string; sha256: string }[] = [];
    const remember = async (name: string, data: Uint8Array | string) => {
      saved.push({ name, sha256: sha(data) });
      await assertRealDirs(paths.root, dirname(list));
      await mkdir(dirname(list), { recursive: true });
      await writeFileAtomic(list, `${JSON.stringify({ v: 2, dir: real, traceId, files: saved })}\n`);
    };
    const written: string[] = [];
    const used = new Set<string>();
    // A file is only ever created, never written over: a name taken by anything forge did not save there as it is
    // (a file you changed or put there, outputs.txt of your own) stays, and this save's file goes next to it.
    const put = async (name: string, data: Uint8Array | string): Promise<string> => {
      for (let i = 1; i < 1000; i++) {
        const n = i === 1 ? name : name.replace(/(\.[^.]+)?$/, ` (${i})$1`);
        if (used.has(n.toLowerCase())) continue;
        if (force && (await lstat(join(dir, n)).then(() => true, () => false))) continue;
        try {
          await writeFile(join(dir, n), data, { flag: "wx" });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") continue; // made meanwhile (another save)
          throw err;
        }
        used.add(n.toLowerCase());
        written.push(n);
        await remember(n, data);
        if (n !== name && !used.has(name.toLowerCase())) opts.onProblem?.(`${name} in the folder is not a file forge saved there as it is: kept, and this save's is ${n}`);
        return n;
      }
      throw new ValidationError(`${dir}: no free name for ${name}`);
    };
    const lines = [r.task, `${r.workflow} · ${traceId}${r.ended ? "" : " · the run had not finished"}`, ""];
    for (const [i, o] of r.outputs.entries()) {
      const no = String(i + 1).padStart(2, "0");
      const title = o.label ?? o.node;
      const state = o.status === "final" ? `final (from ${o.from})` : o.status === "partial" ? `partial — stand-in from ${o.from}: ${o.reason}` : `not produced: ${o.reason}`;
      const names: string[] = [];
      const notes: string[] = [];
      if (o.status !== "missing" && o.type === "text") names.push(await put(`${no} ${outputFileName(title)}${o.status === "partial" ? " (partial)" : ""}.txt`, o.text ?? ""));
      for (const a of o.status !== "missing" ? (o.artifacts ?? []) : []) {
        const file = await readArtifact(paths.root, paths.forgeDir, a.path).catch(() => undefined);
        if (!file) {
          notes.push(`   ${a.path.split("/").pop()}: not on disk any more (forge prune removes the files of old traces)`);
          continue;
        }
        const name = await put(`${no} ${outputFileName(a.path.split("/").pop() ?? "image")}`, file.data);
        names.push(name);
        if (opts.png && a.mime === "image/svg+xml") {
          try {
            const size = svgSize(Buffer.from(file.data).toString("utf8"), a);
            names.push(await put(`${name.replace(/\.svg$/i, "")}.png`, await opts.png.draw(file.data, size.width, size.height)));
          } catch (err) {
            notes.push(`   ${name}: no PNG — ${errorMessage(err)}`);
            opts.onProblem?.(`${name}: no PNG — ${errorMessage(err)}`);
          }
        }
      }
      lines.push(`${no} ${title} — ${state}${names.length ? `\n   ${names.join(", ")}` : ""}`, ...notes);
      for (const u of o.unattached ?? []) lines.push(`   not attached: ${u.file} — ${u.reason}`);
    }
    lines.push(
      "",
      opts.png
        ? `Each SVG has a PNG next to it, drawn at the image's size with this computer's fonts by ${opts.png.browser}.`
        : "SVG images are saved as SVG: --png adds a PNG of each (drawn by Chrome, Chromium or Edge), as the dashboard's Download all (.zip) does.",
    );
    await put("outputs.txt", `${lines.join("\n")}\n`);
    return written;
  } finally {
    await release();
  }
}

/** A plain file name: no separator, control character, "." or "..". */
function plainName(n: unknown): n is string {
  return typeof n === "string" && n !== "" && n !== "." && n !== ".." && !/[\u0000-\u001f\u007f/\\]/.test(n);
}

/**
 * A lock next to a folder's record of saves, holding forge's pid: a second save into the folder is refused while
 * the first runs; a lock left by a forge that is gone (stopped with Ctrl-C) is taken over.
 */
async function lockSaves(lock: string, dir: string): Promise<() => Promise<void>> {
  const busy = () => new ValidationError(`another save into ${dir} is running (its lock: ${lock}): try again when it has finished`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx" });
      return async () => {
        await unlink(lock).catch(() => undefined);
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const pid = Number((await readFile(lock, "utf8").catch(() => "")).trim());
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        alive = (err as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    if (alive) throw busy();
    await unlink(lock).catch(() => undefined);
  }
  throw busy();
}

/** Where the names of the files a save wrote into `dir` (its real path) are kept. */
function savedListPath(paths: WorkspacePaths, dir: string): string {
  return join(paths.forgeDir, "saves", `${createHash("sha256").update(dir).digest("hex").slice(0, 32)}.json`);
}

/** `forge trace <id> --outputs [--save dir]`: a past workflow run's final outputs, resolved as at the end of the run. */
export async function traceOutputs(io: Io, paths: WorkspacePaths, traceId: string, events: readonly ForgeEvent[], args: CommandArgs): Promise<number> {
  if (!events.length) {
    io.err(`No events for trace ${traceId}`);
    return 1;
  }
  const r = recordedOutputs(events);
  if (!r) {
    io.err(`trace ${traceId} is not a workflow run that declares outputs`);
    return 1;
  }
  const save = args.values["save"] as string | undefined;
  if (args.values["png"] && save === undefined) throw new ValidationError("--png goes with --save: a PNG next to each SVG saved");
  if (save !== undefined) {
    const dir = resolve(io.cwd, save);
    const png = args.values["png"] ? await requirePngDrawer(io.env) : undefined;
    const written = await saveOutputs(paths, traceId, r, dir, Boolean(args.values["force"]), { ...(png ? { png } : {}), onProblem: (m) => io.err(`warning: ${terminalSafe(m)}`) });
    if (args.values["json"]) printJson(io, { traceId, dir, files: written });
    else io.out(`saved ${written.length} files to ${save}: ${written.map(terminalSafe).join(", ")}`);
    return 0;
  }
  if (args.values["json"]) {
    printJson(io, { traceId, ...r });
    return 0;
  }
  io.err(style(io, "gray", `${r.workflow} · ${terminalSafe(truncate(r.task, 80))} · trace ${traceId}${r.ended ? "" : " · not finished"}`));
  printOutputs(io, r.outputs);
  return 0;
}
