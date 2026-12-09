import { spawn } from "node:child_process";
import { access, constants, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { scrubbedEnv } from "../core/env.js";
import { ValidationError } from "../core/errors.js";
import { descendants, processRef, signalProcesses } from "../core/process-tree.js";

/** Longest a browser gets to draw one image. */
export const PNG_DRAW_TIMEOUT_MS = 60_000;
/** Largest side drawn, in pixels (render steps go up to 4096). */
const SIDE_MAX = 8192;
/** Command names tried on PATH, in order. */
const BROWSER_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "microsoft-edge", "msedge"];

/** Draws SVG images as PNG files — the CLI's counterpart of the dashboard's Download PNG. */
export interface PngDrawer {
  /** The browser that draws them (its path), for messages. */
  readonly browser: string;
  /** The SVG drawn at `width`×`height` pixels, as PNG bytes. */
  draw(svg: string | Uint8Array, width: number, height: number): Promise<Uint8Array>;
}

type Env = Readonly<Record<string, string | undefined>>;

/** An environment variable by name, any case (Windows names are case-insensitive). */
function envValue(env: Env, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

async function runnable(path: string): Promise<boolean> {
  const s = await stat(path).catch(() => undefined);
  if (!s?.isFile()) return false;
  return process.platform === "win32" || (await access(path, constants.X_OK).then(() => true, () => false));
}

async function onPath(name: string, env: Env): Promise<string | undefined> {
  const exts = process.platform === "win32" ? ["", ...(envValue(env, "PATHEXT") ?? ".EXE").split(";").filter(Boolean)] : [""];
  for (const dir of (envValue(env, "PATH") ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (await runnable(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Where Chrome, Chromium and Edge are usually installed outside PATH (macOS apps, Windows program folders). */
function usualPlaces(env: Env): string[] {
  if (process.platform === "darwin") {
    return ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"].map((p) => `/Applications/${p}`);
  }
  if (process.platform === "win32") {
    const roots = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].map((n) => envValue(env, n)).filter((r): r is string => Boolean(r));
    return roots.flatMap((r) => [join(r, "Google", "Chrome", "Application", "chrome.exe"), join(r, "Microsoft", "Edge", "Application", "msedge.exe")]);
  }
  return [];
}

/**
 * The browser that draws PNGs: FORGE_CHROME_BIN (a path, or a name looked up on PATH) when set — with
 * FORGE_CHROME_ARGS put first on its command line — else Chrome, Chromium or Edge on PATH or where they
 * are usually installed. Undefined when there is none; a FORGE_CHROME_BIN that runs nothing is an error.
 */
export async function findBrowser(env: Env): Promise<{ bin: string; args: string[] } | undefined> {
  const args = (envValue(env, "FORGE_CHROME_ARGS") ?? "").split(/\s+/).filter(Boolean);
  const set = envValue(env, "FORGE_CHROME_BIN")?.trim();
  if (set) {
    const bin = isAbsolute(set) || /[\\/]/.test(set) ? ((await runnable(set)) ? set : undefined) : await onPath(set, env);
    if (!bin) throw new ValidationError(`FORGE_CHROME_BIN: ${set} is not a program forge can run`);
    return { bin, args };
  }
  for (const name of BROWSER_NAMES) {
    const bin = await onPath(name, env);
    if (bin) return { bin, args };
  }
  for (const bin of usualPlaces(env)) if (await runnable(bin)) return { bin, args };
  return undefined;
}

/** Whether these bytes start like a PNG file. */
function isPng(data: Uint8Array): boolean {
  return data.length > 24 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => data[i] === b);
}

/**
 * A {@link PngDrawer} on `browser`: each image is a page of its own in a headless run with a throwaway
 * profile, the SVG shown through an `<img>` (as the dashboard draws it: no script in it runs, nothing
 * outside it loads), screenshot at the image's size with the system's fonts. As root, Chrome only starts
 * without its sandbox (`--no-sandbox`), as in containers. The browser gets the environment minus anything
 * credential-like.
 */
export function pngDrawer(browser: { bin: string; args: readonly string[] }, env: Env, opts: { timeoutMs?: number } = {}): PngDrawer {
  const timeoutMs = opts.timeoutMs ?? PNG_DRAW_TIMEOUT_MS;
  return {
    browser: browser.bin,
    async draw(svg, width, height) {
      const w = Math.round(width);
      const h = Math.round(height);
      if (!(w >= 1 && h >= 1 && w <= SIDE_MAX && h <= SIDE_MAX)) throw new Error(`cannot draw ${width}×${height} (each side 1–${SIDE_MAX} px)`);
      const dir = await mkdtemp(join(tmpdir(), "forge-png-"));
      try {
        const page = join(dir, "page.html");
        const out = join(dir, "out.png");
        const data = Buffer.from(svg).toString("base64");
        await writeFile(
          page,
          `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}img{display:block}</style><img src="data:image/svg+xml;base64,${data}" width="${w}" height="${h}" alt="">`,
        );
        const args = [
          ...browser.args,
          "--headless=new",
          "--disable-gpu",
          "--hide-scrollbars",
          "--mute-audio",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-extensions",
          "--disable-sync",
          "--disable-background-networking",
          "--disable-component-update",
          "--force-device-scale-factor=1",
          `--window-size=${w},${h}`,
          "--default-background-color=00000000",
          `--user-data-dir=${join(dir, "profile")}`,
          `--screenshot=${out}`,
          ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
          pathToFileURL(page).href,
        ];
        const stderr = await runBrowser(browser.bin, args, scrubbedEnv(env as NodeJS.ProcessEnv), timeoutMs);
        const png = await readFile(out).catch(() => undefined);
        if (!png || !isPng(png)) {
          const why = stderr.split("\n").map((l) => l.trim()).filter((l) => l && !/component_updater|^Written to file/i.test(l)).pop();
          throw new Error(`the browser drew no PNG${why ? `: ${why.slice(0, 300)}` : ""}`);
        }
        return new Uint8Array(png);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    },
  };
}

/** Runs the browser to its end (its stderr), stopping it and everything it started after `timeoutMs`. */
function runBrowser(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (s: string) => {
      stderr = (stderr + s).slice(-8000);
    });
    const timer = setTimeout(() => {
      // The browser and its helpers (renderer, GPU, zygote): all of them, not only the first.
      if (child.pid !== undefined) signalProcesses([...descendants(child.pid), processRef(child.pid)], "SIGKILL");
      child.kill("SIGKILL");
      reject(new Error(`the browser took longer than ${Math.round(timeoutMs / 1000)} s to draw it`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`could not start ${bin}: ${err.message}`));
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stderr);
    });
  });
}

/** The size to draw an SVG at: its width and height attributes, else its viewBox, else the dashboard's 1080 wide, 3:4. */
export function svgSize(svg: string, known?: { width?: number; height?: number }): { width: number; height: number } {
  if (known?.width && known.height) return { width: known.width, height: known.height };
  const root = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const attr = (name: string) => {
    const v = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(px)?\\s*["']`, "i").exec(root)?.[1];
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const box = /\sviewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(root);
  const [bw, bh] = box ? [Number(box[1]), Number(box[2])] : [NaN, NaN];
  const width = attr("width") ?? (bw > 0 ? bw : undefined) ?? 1080;
  const height = attr("height") ?? (bh > 0 && bw > 0 ? (width * bh) / bw : undefined) ?? Math.round((width * 4) / 3);
  return { width: Math.round(width), height: Math.round(height) };
}

/** The PNG drawer `--png` asks for, or an error saying how to get one (said before anything runs). */
export async function requirePngDrawer(env: Env): Promise<PngDrawer> {
  const browser = await findBrowser(env);
  if (!browser) throw new ValidationError("--png draws with Chrome, Chromium or Edge, and none was found: install one, or set FORGE_CHROME_BIN to its path");
  return pngDrawer(browser, env);
}
