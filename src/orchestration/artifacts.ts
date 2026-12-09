import { lstat, mkdir, readFile } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import { ValidationError } from "../core/errors.js";
import { isSecretPath } from "../core/secrets.js";
import { assertRealDirs, writeFileAtomic } from "../storage/safe-write.js";
import { resolveInside } from "../tools/fs.js";

/** Image types a workflow can keep as a final output (the dashboard previews and downloads them). */
export type ArtifactMime = "image/svg+xml" | "image/png";

/** A file a workflow step made, kept with its trace in `.forge/artifacts/<traceId>/`. */
export interface ArtifactRef {
  /** `<traceId>/<file>` under the workspace's artifacts folder (the dashboard serves it at `/api/artifacts/<path>`). */
  path: string;
  mime: ArtifactMime;
  bytes: number;
  width?: number;
  height?: number;
}

/** Keeps the files workflow steps make, per trace. */
export interface ArtifactStore {
  /** Save `data` as `<traceId>/<name>` (`.svg` or `.png`; the content must be that kind of image). */
  save(traceId: string, name: string, data: Uint8Array | string, meta?: { width?: number; height?: number }): Promise<ArtifactRef>;
  /**
   * Keep a copy of an image a step wrote in the workspace (`workspacePath`, relative to the workspace root)
   * as `<traceId>/<name>`. With `notBefore` (epoch ms), a file last changed before then is refused: it was
   * not written by this step.
   */
  collect(traceId: string, workspacePath: string, opts: { name: string; notBefore?: number }): Promise<ArtifactRef>;
  /** A copy of another trace's artifact in `traceId` (a resumed run keeps its own copy of what it reuses). */
  adopt(traceId: string, ref: ArtifactRef): Promise<ArtifactRef>;
  /** An image the workspace has, read by the same rules as `collect` (a render step's logo), without keeping a copy. */
  read?(workspacePath: string, opts?: { maxBytes?: number }): Promise<{ data: Buffer; mime: ArtifactMime }>;
}

export const ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;
const TRACE_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.(?:svg|png)$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The folder that holds every trace's artifacts. */
export function artifactsDir(forgeDir: string): string {
  return join(forgeDir, "artifacts");
}

/** The type an artifact file name stands for (by extension), if it is one forge keeps. */
export function artifactMime(name: string): ArtifactMime | undefined {
  const ext = extname(name).toLowerCase();
  return ext === ".svg" ? "image/svg+xml" : ext === ".png" ? "image/png" : undefined;
}

/** Split and check an artifact path (`<traceId>/<file>`); undefined when it is not one. */
export function parseArtifactPath(path: string): { traceId: string; name: string } | undefined {
  const parts = path.split("/");
  if (parts.length !== 2) return undefined;
  const [traceId, name] = parts as [string, string];
  return TRACE_RE.test(traceId) && NAME_RE.test(name) ? { traceId, name } : undefined;
}

/** A safe file name for an artifact: letters, digits, `_ . -`, ending in the image's extension. */
export function artifactName(base: string, mime: ArtifactMime): string {
  const ext = mime === "image/png" ? ".png" : ".svg";
  const stem = base.replace(/\.(?:svg|png)$/i, "").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 100) || "image";
  return `${stem}${ext}`;
}

/** What kind of image `data` is: a PNG by its signature, an SVG by its root element. */
export function sniffImage(data: Uint8Array): ArtifactMime | undefined {
  if (data.length >= 8 && PNG_SIGNATURE.every((b, i) => data[i] === b)) return "image/png";
  let s = new TextDecoder("utf-8", { fatal: false }).decode(data.subarray(0, 64 * 1024)).replace(/^﻿/, "");
  for (;;) {
    s = s.trimStart();
    if (s.startsWith("<?xml")) {
      const end = s.indexOf("?>");
      if (end < 0) return undefined;
      s = s.slice(end + 2);
    } else if (s.startsWith("<!--")) {
      const end = s.indexOf("-->");
      if (end < 0) return undefined;
      s = s.slice(end + 3);
    } else if (/^<!DOCTYPE/i.test(s)) {
      const end = s.indexOf(">");
      // An internal subset ([...]) can declare entities: not something an image needs.
      if (end < 0 || s.slice(0, end).includes("[")) return undefined;
      s = s.slice(end + 1);
    } else break;
  }
  return /^<svg[\s>/]/.test(s) ? "image/svg+xml" : undefined;
}

/** Pixel size of a PNG (from its header) or an SVG (from the root element's width/height or viewBox). */
export function imageSize(data: Uint8Array, mime: ArtifactMime): { width: number; height: number } | undefined {
  if (mime === "image/png") {
    if (data.length < 24) return undefined;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  const head = new TextDecoder().decode(data.subarray(0, 64 * 1024));
  const root = /<svg\b[^>]*>/.exec(head)?.[0];
  if (!root) return undefined;
  const attr = (n: string) => new RegExp(`\\s${n}\\s*=\\s*["']\\s*([0-9.]+)(?:px)?\\s*["']`).exec(root)?.[1];
  const w = Number(attr("width"));
  const h = Number(attr("height"));
  if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
  const vb = /\sviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/.exec(root);
  const vw = Number(vb?.[1]);
  const vh = Number(vb?.[2]);
  return vw > 0 && vh > 0 ? { width: Math.round(vw), height: Math.round(vh) } : undefined;
}

function checkImage(data: Uint8Array, name: string, what: string): ArtifactMime {
  const expected = artifactMime(name);
  if (!expected) throw new ValidationError(`${what}: only .svg and .png files are kept as outputs`);
  if (data.length > ARTIFACT_MAX_BYTES) throw new ValidationError(`${what} is larger than ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB`);
  const got = sniffImage(data);
  if (got !== expected) throw new ValidationError(`${what} is not ${expected === "image/png" ? "a PNG" : "an SVG"} image`);
  return got;
}

/**
 * An image file of the workspace (`workspacePath`, relative to its root): inside the workspace (symlinks
 * resolved), not a secrets file, a regular file, at most `maxBytes`, and the kind of image its extension
 * says. With `notBefore` (epoch ms), a file last changed before then is refused (a step was to write it).
 */
export async function readWorkspaceImage(root: string, workspacePath: string, opts: { notBefore?: number; maxBytes?: number } = {}): Promise<{ data: Buffer; mime: ArtifactMime }> {
  const { notBefore, maxBytes = ARTIFACT_MAX_BYTES } = opts;
  if (isSecretPath(workspacePath.split(sep).join("/"))) throw new ValidationError(`${workspacePath} looks like a secrets file: forge does not keep it as an output`);
  const file = await resolveInside(root, workspacePath).catch((err: unknown) => {
    throw new ValidationError(err instanceof Error ? err.message : String(err));
  });
  if (isSecretPath(relative(root, file).split(sep).join("/"))) throw new ValidationError(`${workspacePath} looks like a secrets file: forge does not keep it as an output`);
  const st = await lstat(file).catch(() => undefined);
  // With notBefore the step was to write it (an agent's file: output); without, it was to be there already (attach).
  if (!st) throw new ValidationError(notBefore !== undefined ? `the step did not write ${workspacePath}` : `no such file: ${workspacePath}`);
  if (!st.isFile()) throw new ValidationError(`${workspacePath} is not a regular file`);
  // File times can be coarser than the clock: allow a second of slack.
  if (notBefore !== undefined && st.mtimeMs < notBefore - 1000) throw new ValidationError(`${workspacePath} was not written by this step (it is older than the step)`);
  if (st.size > maxBytes) throw new ValidationError(`${workspacePath} is larger than ${maxBytes >= 1024 * 1024 ? `${maxBytes / 1024 / 1024} MB` : `${Math.round(maxBytes / 1024)} KB`}`);
  const data = await readFile(file);
  const mime = sniffImage(data);
  if (!mime) throw new ValidationError(`${workspacePath} is not a PNG or SVG image`);
  if (artifactMime(basename(workspacePath)) !== mime) throw new ValidationError(`${workspacePath} is not ${artifactMime(basename(workspacePath)) === "image/png" ? "a PNG" : "an SVG"} image`);
  return { data, mime };
}

/** Read one artifact file, confined to the artifacts folder: a regular file (no symlinks), of the type its name says. */
export async function readArtifact(root: string, forgeDir: string, path: string): Promise<{ data: Buffer; mime: ArtifactMime } | undefined> {
  const p = parseArtifactPath(path);
  if (!p) throw new ValidationError(`not an artifact path: ${path}`);
  const dir = join(artifactsDir(forgeDir), p.traceId);
  await assertRealDirs(root, dir);
  const file = join(dir, p.name);
  const st = await lstat(file).catch(() => undefined);
  if (!st) return undefined;
  if (!st.isFile()) throw new ValidationError(`${path} is not a regular file`);
  if (st.size > ARTIFACT_MAX_BYTES) throw new ValidationError(`${path} is too large`);
  const data = await readFile(file);
  return { data, mime: checkImage(data, p.name, path) };
}

/** Artifacts kept on disk in `<forgeDir>/artifacts/<traceId>/`; `collect` reads only inside the workspace `root`. */
export function fileArtifactStore(opts: { root: string; forgeDir: string }): ArtifactStore {
  const { root, forgeDir } = opts;
  const save = async (traceId: string, name: string, data: Uint8Array | string, meta?: { width?: number; height?: number }): Promise<ArtifactRef> => {
    if (!TRACE_RE.test(traceId)) throw new ValidationError(`invalid trace id for an artifact: ${traceId}`);
    if (!NAME_RE.test(name)) throw new ValidationError(`invalid artifact file name: ${name}`);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const mime = checkImage(bytes, name, name);
    const dir = join(artifactsDir(forgeDir), traceId);
    await assertRealDirs(root, dir);
    await mkdir(dir, { recursive: true });
    await assertRealDirs(root, dir);
    await writeFileAtomic(join(dir, name), bytes);
    const size = meta?.width && meta.height ? { width: meta.width, height: meta.height } : imageSize(bytes, mime);
    return { path: `${traceId}/${name}`, mime, bytes: bytes.length, ...(size ?? {}) };
  };
  return {
    save,
    async collect(traceId, workspacePath, { name, notBefore }) {
      const { data, mime } = await readWorkspaceImage(root, workspacePath, notBefore !== undefined ? { notBefore } : {});
      return save(traceId, artifactName(name, mime), data);
    },
    read: (workspacePath, opts) => readWorkspaceImage(root, workspacePath, opts),
    async adopt(traceId, ref) {
      const p = parseArtifactPath(ref.path);
      if (!p) throw new ValidationError(`not an artifact path: ${ref.path}`);
      if (p.traceId === traceId) return ref;
      const found = await readArtifact(root, forgeDir, ref.path);
      if (!found) throw new ValidationError(`${ref.path} is no longer on disk`);
      return save(traceId, p.name, found.data, ref.width && ref.height ? { width: ref.width, height: ref.height } : undefined);
    },
  };
}
