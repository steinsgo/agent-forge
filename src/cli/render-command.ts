import { lstat, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ValidationError } from "../core/errors.js";
import { CARDS_MAX, droppedNote, planCards } from "../orchestration/cards.js";
import { coverFields, DEFAULT_COVER_SIZE, isCoverTheme, jsonObjectIn, parseCoverSize, parseHexColor, renderCoverSvg, type CoverFields, type CoverLogo } from "../orchestration/cover.js";
import { coverLogo, LOGO_MAX_BYTES } from "../orchestration/logo.js";
import { requirePngDrawer } from "../orchestration/png.js";
import { printJson, type Command } from "./commands.js";
import { replaceFile } from "./trace-outputs.js";

/** Largest --text / --spec file read (a post is a few KB). */
const INPUT_MAX = 1_000_000;
const FIELD_FLAGS = ["title", "subtitle", "kicker", "footer", "theme", "accent"] as const;

async function readInput(cwd: string, file: string, flag: string): Promise<string> {
  const path = resolve(cwd, file);
  const s = await stat(path).catch(() => undefined);
  if (!s?.isFile()) throw new ValidationError(`--${flag}: no such file: ${file}`);
  if (s.size > INPUT_MAX) throw new ValidationError(`--${flag}: ${file} is over 1 MB`);
  return readFile(path, "utf8");
}

/**
 * `forge render cover|cards`: the workflow render templates on their own — to try a look before a run
 * spends anything, or to make the images from text you already have. Writes SVG files; nothing else.
 */
export const renderCommand: Command = {
  usage: "render <cover|cards> [--text <file>] [--spec <file>] [--title <t>] [--logo <file>] [--out <dir>] [--png]",
  summary: "Draw a cover or numbered text cards as SVG from text or JSON (no workflow run, no model call)",
  help: [
    "cover: --title (or a JSON spec with \"title\"), and optionally --subtitle, --kicker, --footer.",
    "cards: the text from --text <file> (bullet lines or paragraphs, as a step's output), or the cards",
    "       from --spec <file> (JSON: {\"cards\": [{\"title\", \"points\": […]}]}); --title goes on every card.",
    "Both:  --theme warm|cool|mint|dark|mono, --accent \"#FF2442\" (a brand colour), --size 1080x1440,",
    "       --logo <file> (a PNG or SVG of at most 256 KB: top right on a cover, bottom right on cards),",
    "       --spec <file> (a step's JSON answer: its fields apply under the flags).",
    "Files go to --out <dir> (default: the current folder) as cover.svg or cards-1.svg, cards-2.svg, …;",
    "an existing file is not replaced without --force (which also removes the cards-N.svg an earlier,",
    "longer drawing left). --png writes a PNG of each too (cover.png, cards-1.png …), drawn at the image's",
    "size by Chrome, Chromium or Edge with this computer's fonts (FORGE_CHROME_BIN picks one).",
    "See docs/WORKFLOWS.md, render steps.",
  ].join("\n"),
  options: {
    text: { type: "string" },
    spec: { type: "string" },
    title: { type: "string" },
    subtitle: { type: "string" },
    kicker: { type: "string" },
    footer: { type: "string" },
    theme: { type: "string" },
    accent: { type: "string" },
    size: { type: "string" },
    logo: { type: "string" },
    out: { type: "string" },
    force: { type: "boolean" },
    png: { type: "boolean" },
  },
  async run(args, io) {
    const template = args.positionals[0];
    if (template !== "cover" && template !== "cards") throw new ValidationError('say what to draw: forge render cover … or forge render cards …');
    if (args.positionals.length > 1) throw new ValidationError(`unexpected argument "${args.positionals[1]}" (text goes in a file: --text <file>)`);
    const v = args.values;
    const flags: Record<string, string> = {};
    for (const k of FIELD_FLAGS) if (typeof v[k] === "string") flags[k] = v[k] as string;
    if (flags["theme"] !== undefined && !isCoverTheme(flags["theme"])) throw new ValidationError("--theme must be one of warm, cool, mint, dark, mono");
    if (flags["accent"] !== undefined && !parseHexColor(flags["accent"])) throw new ValidationError('--accent must be a hex colour such as "#FF2442" (quote it: shells read # as a comment)');
    let size = DEFAULT_COVER_SIZE;
    if (typeof v["size"] === "string") {
      const parsed = parseCoverSize(v["size"]);
      if (!parsed) throw new ValidationError("--size must look like 1080x1440 (each side 200–4096 px)");
      size = parsed;
    }
    let logo: CoverLogo | undefined;
    if (typeof v["logo"] === "string") {
      const path = resolve(io.cwd, v["logo"]);
      const s = await stat(path).catch(() => undefined);
      if (!s?.isFile()) throw new ValidationError(`--logo: no such file: ${v["logo"]}`);
      if (s.size > LOGO_MAX_BYTES) throw new ValidationError(`--logo: ${v["logo"]} is larger than ${LOGO_MAX_BYTES / 1024} KB (it is embedded in every image)`);
      logo = coverLogo(await readFile(path), `--logo ${v["logo"]}`);
    }
    const text = typeof v["text"] === "string" ? await readInput(io.cwd, v["text"], "text") : undefined;
    const specText = typeof v["spec"] === "string" ? await readInput(io.cwd, v["spec"], "spec") : undefined;
    const spec = specText !== undefined ? jsonObjectIn(specText) : undefined;
    if (specText !== undefined && !spec) throw new ValidationError("--spec: the file holds no JSON object");

    let files: { name: string; svg: string | Uint8Array }[];
    const notes: string[] = [];
    if (template === "cover") {
      if (text !== undefined) throw new ValidationError("--text is for cards: a cover takes --title (and --subtitle) or a --spec");
      if (flags["accent"] !== undefined) flags["accent"] = parseHexColor(flags["accent"]) as string;
      const fields = { ...coverFields(spec ?? {}), ...coverFields(flags) };
      if (!fields.title) throw new ValidationError(spec ? 'the cover has no title: give --title, or "title" in the --spec JSON' : "the cover needs --title (or a --spec JSON with \"title\")");
      files = [{ name: "cover.svg", svg: renderCoverSvg(fields as CoverFields, size, logo ? { logo } : {}) }];
    } else {
      if (flags["subtitle"] !== undefined) throw new ValidationError("--subtitle is for covers: cards take --title, --kicker and --footer");
      if (text !== undefined && specText !== undefined) throw new ValidationError("give the text (--text) or a JSON spec (--spec), not both");
      if (text === undefined && specText === undefined) throw new ValidationError("cards need --text <file> (bullet lines or paragraphs) or --spec <file> (JSON cards)");
      let plan: ReturnType<typeof planCards>;
      try {
        plan = planCards({ ...(text !== undefined ? { body: text } : { from: { node: "--spec", text: specText ?? "" } }), fields: flags }, size, logo ? { logo } : {});
      } catch (err) {
        // planCards speaks of workflow steps ("node X's output"); here the input is a file.
        if (err instanceof ValidationError) throw new ValidationError(err.message.replace("node --spec's output", "the --spec file").replace("fields.body is empty", "the --text file has no text"));
        throw err;
      }
      files = plan.cards.map((c, i) => ({ name: `cards-${i + 1}.svg`, svg: c.svg }));
      const cut = plan.cards.flatMap((c, i) => (c.cut ? [i + 1] : []));
      if (cut.length) notes.push(`${cut.length === 1 ? "card" : "cards"} ${cut.join(", ")} cut to fit ("…"): fewer or shorter points per card would fit`);
      if (plan.dropped) notes.push(droppedNote(plan));
    }

    // --png: each image drawn as PNG too — all drawn before anything is written, so a failure leaves the folder as it was.
    if (v["png"]) {
      const drawer = await requirePngDrawer(io.env);
      const drawn: { name: string; svg: string | Uint8Array }[] = [];
      for (const f of files) drawn.push({ name: f.name.replace(/\.svg$/, ".png"), svg: await drawer.draw(f.svg, size.width, size.height) });
      files = [...files, ...drawn];
    }
    const images = files.filter((f) => f.name.endsWith(".svg")).length;
    const dir = resolve(io.cwd, typeof v["out"] === "string" ? v["out"] : ".");
    await mkdir(dir, { recursive: true });
    const force = Boolean(v["force"]);
    // The names a drawing of this template writes: an earlier drawing's cards past this one's count would
    // read as part of it. Checked with lstat: a link there, even a broken one, is taken too.
    const bases = template === "cover" ? ["cover"] : Array.from({ length: CARDS_MAX }, (_, i) => `cards-${i + 1}`);
    const names = bases.flatMap((b) => [`${b}.svg`, ...(v["png"] ? [`${b}.png`] : [])]);
    const present: string[] = [];
    const folders: string[] = [];
    for (const name of names) {
      const s = await lstat(join(dir, name)).catch(() => undefined);
      if (s?.isDirectory()) {
        // Not ours to remove, and nothing can be written there: said before any card is written.
        if (files.some((f) => f.name === name)) folders.push(name);
      } else if (s) present.push(name);
    }
    if (folders.length) throw new ValidationError(`${folders.join(", ")} in ${dir} ${folders.length === 1 ? "is a folder" : "are folders"}: move ${folders.length === 1 ? "it" : "them"}, or draw into another --out`);
    // A card PNG with no SVG beside it that this drawing does not write is yours, and --force keeps it: no reason to refuse.
    const blocking = present.filter((name) => files.some((f) => f.name === name) || !name.endsWith(".png") || present.includes(name.replace(/\.png$/, ".svg")));
    if (!force && blocking.length) throw new ValidationError(`${blocking.join(", ")} already ${blocking.length === 1 ? "exists" : "exist"} in ${dir} (--force replaces ${blocking.length === 1 ? "it" : "them"})`);
    for (const f of files) {
      if (force) await replaceFile(join(dir, f.name), f.svg);
      else await writeFile(join(dir, f.name), f.svg, { flag: "wx" });
    }
    // A card PNG goes only with its SVG: a PNG of your own with no SVG beside it stays (with --png too).
    const stale = present.filter((name) => !files.some((f) => f.name === name) && (!name.endsWith(".png") || present.includes(name.replace(/\.png$/, ".svg"))));
    // With --force and without --png, the PNGs of cards past this drawing's count (an earlier --png drawing's) go
    // with their SVGs: they would read as part of it.
    if (force && !v["png"] && template === "cards") {
      for (const b of bases.slice(images)) {
        // Only next to a card SVG that was there: a PNG of your own with no SVG beside it stays.
        const s = await lstat(join(dir, `${b}.png`)).catch(() => undefined);
        if (s && !s.isDirectory() && present.includes(`${b}.svg`)) stale.push(`${b}.png`);
      }
    }
    for (const name of stale) await unlink(join(dir, name));
    if (stale.length) notes.push(`removed ${stale.join(", ")}: left from an earlier drawing with more cards`);
    // Without --png, a PNG an earlier --png drawing left next to an SVG drawn now shows the old image.
    if (!v["png"]) {
      const old: string[] = [];
      for (const f of files) {
        const png = f.name.replace(/\.svg$/, ".png");
        if (await lstat(join(dir, png)).then(() => true, () => false)) old.push(png);
      }
      if (old.length) notes.push(`${old.join(", ")} ${old.length === 1 ? "is" : "are"} from an earlier drawing, not this one (--png draws ${old.length === 1 ? "it" : "them"} again)`);
    }
    const paths = files.map((f) => join(dir, f.name));
    if (v["json"]) {
      printJson(io, { template, size, files: paths, notes });
      return 0;
    }
    io.out(`${template === "cover" ? "cover" : `${images} ${images === 1 ? "card" : "cards"}`} (${size.width}×${size.height})${v["png"] ? ", SVG and PNG" : ""}:`);
    for (const p of paths) io.out(`  ${p}`);
    for (const n of notes) io.err(`note: ${n}`);
    return 0;
  },
};
