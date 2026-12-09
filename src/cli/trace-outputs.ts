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
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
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
  const here = await lstat(real, { bigint: true });
  const folder = { dev: here.dev.toString(), ino: here.ino.toString() };
  if (force) {
    // Exactly the files an earlier save from this workspace wrote here go first (forge keeps them under
    // .forge/saves, each with its identity): a partial stand-in left next to this run's final text would read
    // as part of it. A file changed or replaced since, a folder made anew, and any other file stay.
    const before = await readFile(list, "utf8").then((t) => JSON.parse(t) as unknown, () => undefined);
    const rec = before && typeof before === "object" ? (before as { dir?: unknown; folder?: { dev?: unknown; ino?: unknown }; files?: unknown }) : undefined;
    const same = rec?.dir === real && rec.folder?.dev === folder.dev && rec.folder?.ino === folder.ino && Array.isArray(rec.files);
    for (const f of same ? (rec?.files as unknown[]) : []) {
      const e = f && typeof f === "object" ? (f as Partial<SavedFile>) : undefined;
      if (!e || !plainName(e.name)) continue;
      const s = await lstat(join(dir, e.name), { bigint: true }).catch(() => undefined);
      if (!s || s.isDirectory()) continue;
      if (s.isFile() && s.ino.toString() === e.ino && s.size.toString() === e.size && s.mtimeNs.toString() === e.mtime) {
        await unlink(join(dir, e.name)).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err; // another save removed it first
        });
      } else opts.onProblem?.(`${e.name}: kept — it changed after forge saved it there`);
    }
  }
  // What this save wrote, kept up to date file by file (a save stopped half-way is recorded too), for a later
  // save into the same folder with --force; never a link followed in .forge.
  const saved: SavedFile[] = [];
  const remember = async (name: string) => {
    const s = await lstat(join(dir, name), { bigint: true });
    saved.push({ name, ino: s.ino.toString(), size: s.size.toString(), mtime: s.mtimeNs.toString() });
    await assertRealDirs(paths.root, dirname(list));
    await mkdir(dirname(list), { recursive: true });
    await writeFileAtomic(list, `${JSON.stringify({ dir: real, folder, traceId, files: saved })}\n`);
  };
  const written: string[] = [];
  const used = new Set<string>();
  const put = async (name: string, data: Uint8Array | string): Promise<string> => {
    let n = name;
    for (let i = 2; used.has(n.toLowerCase()); i++) n = name.replace(/(\.[^.]+)?$/, ` (${i})$1`);
    used.add(n.toLowerCase());
    if (force) await replaceFile(join(dir, n), data);
    else await writeFile(join(dir, n), data, { flag: "wx" });
    written.push(n);
    await remember(n);
    return n;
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
}

/** A file a save wrote, with what tells it from a file put there later under the same name. */
interface SavedFile {
  name: string;
  ino: string;
  size: string;
  mtime: string;
}

/** A plain file name: no separator, control character, "." or "..". */
function plainName(n: unknown): n is string {
  return typeof n === "string" && n !== "" && n !== "." && n !== ".." && !/[\u0000-\u001f\u007f/\\]/.test(n);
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
