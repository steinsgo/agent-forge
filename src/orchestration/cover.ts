/**
 * A local cover renderer: title, subtitle, a small label and a footer laid out on a
 * themed background, as an SVG (no dependencies, no network, no model call). Text is
 * wrapped and sized to fit: CJK text breaks between characters (keeping closing
 * punctuation off the start of a line), other text between words.
 */

export const COVER_THEMES = {
  warm: { bg1: "#FFF4EC", bg2: "#FFD5C2", blob1: "#FF8A65", blob2: "#FFC46B", ink: "#2B1A14", muted: "#6B4B3E", accent: "#F2552C", accentInk: "#FFFFFF" },
  cool: { bg1: "#EEF4FF", bg2: "#CADCFF", blob1: "#5B8CFF", blob2: "#8FD3FF", ink: "#0F1B33", muted: "#3D4E6E", accent: "#2F6BFF", accentInk: "#FFFFFF" },
  mint: { bg1: "#EEFBF4", bg2: "#C6EFD9", blob1: "#34C38F", blob2: "#A6E8C9", ink: "#0E2A1E", muted: "#3B5E4E", accent: "#12A06B", accentInk: "#FFFFFF" },
  dark: { bg1: "#15161C", bg2: "#2A2340", blob1: "#7C5CFF", blob2: "#FF5C8A", ink: "#FFFFFF", muted: "#C9C6D8", accent: "#FF5C8A", accentInk: "#FFFFFF" },
  mono: { bg1: "#FAFAFA", bg2: "#E9E9E9", blob1: "#B5B5B5", blob2: "#D0D0D0", ink: "#111111", muted: "#555555", accent: "#111111", accentInk: "#FFFFFF" },
} as const;

export type CoverTheme = keyof typeof COVER_THEMES;
export type CoverPalette = { -readonly [K in keyof (typeof COVER_THEMES)["warm"]]: string };
export const COVER_FIELD_NAMES = ["title", "subtitle", "kicker", "footer", "theme", "accent", "logo"] as const;
export type CoverFieldName = (typeof COVER_FIELD_NAMES)[number];

export interface CoverFields {
  title: string;
  subtitle?: string;
  /** A short label above the title ("新品 · 测评", "Release notes"). */
  kicker?: string;
  /** A line at the bottom (an account name, a date). */
  footer?: string;
  theme?: CoverTheme;
  /** A brand colour (`#RRGGBB` or `#RGB`) in place of the theme's accent. */
  accent?: string;
}

export interface CoverSize {
  width: number;
  height: number;
}

/** 3:4 portrait, the usual cover for image-and-text social posts. */
export const DEFAULT_COVER_SIZE: CoverSize = { width: 1080, height: 1440 };
export const COVER_SIZE_LIMITS = { min: 200, max: 4096 };
const FIELD_LIMITS: Record<Exclude<CoverFieldName, "theme" | "accent" | "logo">, number> = { title: 200, subtitle: 300, kicker: 40, footer: 80 };
export const FONT_STACK = "'PingFang SC','Hiragino Sans GB','Noto Sans CJK SC','Source Han Sans SC','Microsoft YaHei','Helvetica Neue',Arial,sans-serif";

export function isCoverTheme(v: unknown): v is CoverTheme {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(COVER_THEMES, v);
}

/** `#RRGGBB` (upper case) from `#RRGGBB` or `#RGB`; undefined for anything else (names, rgb(), stray text). */
export function parseHexColor(v: unknown): string | undefined {
  const m = typeof v === "string" ? /^\s*#([0-9a-f]{3}|[0-9a-f]{6})\s*$/i.exec(v) : null;
  if (!m) return undefined;
  const hex = (m[1] as string).toUpperCase();
  return `#${hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex}`;
}

/** WCAG relative luminance of a `#RRGGBB` colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * A theme's colours, with a brand `accent` in place of its own: the pill, the bar, the dots and both
 * background circles take it (no second colour of the theme to clash with it). The pill's (bold) text is white when it has at least 2.8:1 contrast on the
 * accent, as on most brand reds, blues and greens and every built-in theme's accent; else near-black
 * (yellows, oranges, pastels).
 */
export function coverPalette(theme: CoverTheme = "warm", accent?: string): CoverPalette {
  const base: CoverPalette = { ...COVER_THEMES[theme] };
  const hex = parseHexColor(accent);
  if (!hex) return base;
  const whiteContrast = 1.05 / (luminance(hex) + 0.05);
  return { ...base, accent: hex, blob1: hex, blob2: hex, accentInk: whiteContrast >= 2.8 ? "#FFFFFF" : "#111111" };
}

/** Parse "1080x1440" (also "1080×1440"); undefined when it is not a size within the limits. */
export function parseCoverSize(v: unknown): CoverSize | undefined {
  const m = typeof v === "string" ? /^\s*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$/i.exec(v) : null;
  if (!m) return undefined;
  const width = Number(m[1]);
  const height = Number(m[2]);
  const ok = (n: number) => n >= COVER_SIZE_LIMITS.min && n <= COVER_SIZE_LIMITS.max;
  return ok(width) && ok(height) ? { width, height } : undefined;
}

/**
 * The first JSON object in a model's answer: the whole text, a fenced ```json block,
 * or the span from the first `{` to the last `}`.
 */
export function jsonObjectIn(text: string): Record<string, unknown> | undefined {
  const tryParse = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s);
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(text.trim());
  if (whole) return whole;
  for (const m of text.matchAll(/```[A-Za-z0-9_-]*\s*\n([\s\S]*?)```/g)) {
    const v = tryParse((m[1] ?? "").trim());
    if (v) return v;
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? tryParse(text.slice(start, end + 1)) : undefined;
}

/**
 * The JSON object a text is as a whole — bare, or as the one fenced block it is — as a step's JSON answer
 * pasted in. Unlike {@link jsonObjectIn}, JSON inside prose (a post that quotes some) is not taken.
 */
export function wholeJsonObject(text: string): Record<string, unknown> | undefined {
  const t = text.trim();
  const fenced = /^```[ \t]*[A-Za-z0-9_-]*[ \t]*\n([\s\S]*?)\n?[ \t]*```$/.exec(t);
  const body = (fenced ? (fenced[1] ?? "") : t).trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return undefined;
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Cover fields from untrusted values (a model's JSON): known keys, strings only, cleaned and capped. */
export function coverFields(raw: Record<string, unknown>): Partial<CoverFields> {
  const lower: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) lower[k.toLowerCase()] = v;
  const out: Partial<CoverFields> = {};
  for (const k of ["title", "subtitle", "kicker", "footer"] as const) {
    const v = lower[k];
    if (typeof v !== "string") continue;
    const clean = cleanText(v, FIELD_LIMITS[k]);
    if (clean) out[k] = clean;
  }
  const theme = typeof lower["theme"] === "string" ? lower["theme"].trim().toLowerCase() : undefined;
  if (isCoverTheme(theme)) out.theme = theme;
  const accent = parseHexColor(lower["accent"]);
  if (accent) out.accent = accent;
  return out;
}

export function cleanText(s: string, max: number): string {
  const text = s
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, " ")
    // Bidi marks and overrides: they would reorder the drawn text, and are no glyph to measure.
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c] as string);
}

// ---------------------------------------------------------------- measuring and wrapping

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const NO_LINE_START = new Set([..."，。！？、；：」』）》〉】〕〗”’…—～·．｜,.!?;:)]}%‰"]);
const NO_LINE_END = new Set([..."「『（《〈【〔〖“‘([{"]);

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isEmoji(cp: number): boolean {
  return (cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff);
}

/** Approximate advance of one grapheme, in em (system sans-serif fonts). */
function graphemeEm(g: string): number {
  const cp = g.codePointAt(0) ?? 0x20;
  if ([...g].some((c) => isEmoji(c.codePointAt(0) ?? 0))) return 1.15;
  if (isWide(cp)) return 1;
  if (cp === 0x20) return 0.28;
  if (cp < 0x80) {
    if ("iljtfI.,;:!|'`()[]{}".includes(g)) return 0.32;
    if ("mwMW@%".includes(g)) return 0.9;
    if (g >= "A" && g <= "Z") return 0.7;
    if (g >= "0" && g <= "9") return 0.62;
    return 0.58;
  }
  if (cp === 0x2026 || cp === 0x2014) return 1; // … —
  return 0.6;
}

const breaksAnywhere = (g: string) => {
  const cp = g.codePointAt(0) ?? 0;
  return isWide(cp) || isEmoji(cp);
};

interface Token {
  text: string;
  em: number;
  space: boolean;
}

/**
 * Tokens per paragraph, kept: fitting text lays the same paragraph out many times (each size a balance
 * pass tries, each card's bisection, each packing step), and segmenting it is most of the cost — a long
 * CJK point took ~4 ms a pass, a model's crowded JSON cards tens of seconds in all. Bounded by the
 * characters kept (more than 18 full cards hold); the arrays are frozen (callers copy before changing).
 */
const TOKEN_CACHE_CHARS = 250_000;
const tokenCache = new Map<string, readonly Token[]>();
let tokenCacheChars = 0;
function tokenize(paragraph: string): readonly Token[] {
  const hit = tokenCache.get(paragraph);
  if (hit) return hit;
  const tokens = Object.freeze(tokenizeUncached(paragraph).map((t) => Object.freeze(t)));
  if (paragraph.length > TOKEN_CACHE_CHARS) return tokens;
  if (tokenCacheChars + paragraph.length > TOKEN_CACHE_CHARS) {
    tokenCache.clear();
    tokenCacheChars = 0;
  }
  tokenCache.set(paragraph, tokens);
  tokenCacheChars += paragraph.length;
  return tokens;
}

function tokenizeUncached(paragraph: string): Token[] {
  const raw: Token[] = [];
  let word: Token | undefined;
  const flushWord = () => {
    if (word) raw.push(word);
    word = undefined;
  };
  const em = (s: string) => [...segmenter.segment(s)].reduce((a, g) => a + graphemeEm(g.segment), 0);
  // Word boundaries (ICU's dictionaries split Chinese and Japanese into words) keep "不再" on one line.
  for (const { segment } of wordSegmenter.segment(paragraph)) {
    if (/^\s+$/.test(segment)) {
      flushWord();
      raw.push({ text: " ", em: graphemeEm(" "), space: true });
    } else if (breaksAnywhere([...segmenter.segment(segment)][0]?.segment ?? "")) {
      // A CJK word or an emoji: a line may break before or after it.
      flushWord();
      raw.push({ text: segment, em: em(segment), space: false });
    } else {
      // Anything else (Latin words, digits, ASCII punctuation) joins the word it touches: "agent-forge:" stays whole.
      word = word ? { text: word.text + segment, em: word.em + em(segment), space: false } : { text: segment, em: em(segment), space: false };
    }
  }
  flushWord();
  // Keep closing punctuation with what precedes it, opening punctuation with what follows.
  const out: Token[] = [];
  for (const t of raw) {
    const prev = out[out.length - 1];
    const first = [...t.text][0] ?? "";
    const prevLast = prev ? ([...prev.text].pop() ?? "") : "";
    if (prev && !prev.space && !t.space && (NO_LINE_START.has(first) || NO_LINE_END.has(prevLast))) {
      out[out.length - 1] = { text: prev.text + t.text, em: prev.em + t.em, space: false };
    } else out.push({ ...t });
  }
  return out;
}

/** Split one token wider than a line into line-sized pieces. */
function hardSplit(t: Token, maxEm: number): Token[] {
  const pieces: Token[] = [];
  let cur: Token = { text: "", em: 0, space: false };
  for (const { segment: g } of segmenter.segment(t.text)) {
    const w = graphemeEm(g);
    // Closing punctuation stays on the line it closes, even a little past the width.
    if (cur.text && cur.em + w > maxEm && !NO_LINE_START.has(g)) {
      pieces.push(cur);
      cur = { text: "", em: 0, space: false };
    }
    cur = { text: cur.text + g, em: cur.em + w, space: false };
  }
  if (cur.text) pieces.push(cur);
  return pieces;
}

export interface Line {
  text: string;
  em: number;
}

/** A wrapped block as breaks over each paragraph's tokens: a line is tokens [start, end) of one paragraph. */
interface Layout {
  paras: Token[][];
  spans: { para: number; start: number; end: number }[];
}

/** Greedy line breaking into lines at most `maxEm` wide; the author's newlines are kept. */
function layout(text: string, maxEm: number): Layout {
  const paras: Token[][] = [];
  const spans: Layout["spans"] = [];
  text.split("\n").forEach((paragraph, para) => {
    // A word wider than a whole line is split into line-sized pieces first.
    const toks = tokenize(paragraph).flatMap((t) => (!t.space && t.em > maxEm ? hardSplit(t, maxEm) : [t]));
    paras.push(toks);
    let start = -1;
    let end = -1;
    let em = 0;
    toks.forEach((t, i) => {
      if (t.space) {
        if (start >= 0) em += t.em; // between two words of the line, if a word follows
        return;
      }
      if (start >= 0 && em + t.em > maxEm) {
        spans.push({ para, start, end });
        start = -1;
      }
      if (start < 0) {
        start = i;
        em = 0;
      }
      em += t.em;
      end = i + 1;
    });
    if (start >= 0) spans.push({ para, start, end });
  });
  return { paras, spans };
}

function lineOf(l: Layout, span: Layout["spans"][number]): Line {
  const toks = (l.paras[span.para] ?? []).slice(span.start, span.end);
  return { text: toks.map((t) => t.text).join(""), em: toks.reduce((a, t) => a + t.em, 0) };
}

/** Greedy line breaking of `text` (newlines kept) into lines at most `maxEm` wide. */
export function wrapText(text: string, maxEm: number): Line[] {
  const l = layout(text, maxEm);
  return l.spans.map((s) => lineOf(l, s));
}

/** A last line of a single character (closing punctuation aside) reads as an orphan. */
function isOrphan(lines: readonly Line[]): boolean {
  const last = lines[lines.length - 1];
  if (lines.length < 2 || !last) return false;
  const core = [...segmenter.segment(last.text)].map((s) => s.segment).filter((g) => g.trim() !== "" && !NO_LINE_START.has(g));
  return core.length <= 1;
}

/**
 * Mend an orphaned last line by moving the break before it back, a word at a time: the words
 * taken from the line above must fit on the last line, that line must keep a word, and an
 * author's own line break is never moved. Undefined when no such break mends it.
 */
function mendOrphan(l: Layout, maxEm: number): Line[] | undefined {
  const n = l.spans.length;
  const prev = l.spans[n - 2];
  const last = l.spans[n - 1];
  if (!prev || !last || prev.para !== last.para) return undefined;
  const toks = l.paras[prev.para] ?? [];
  const wordBefore = (i: number) => {
    let j = i - 1;
    while (j >= prev.start && toks[j]?.space) j--;
    return j;
  };
  let cut = last.start;
  for (;;) {
    const j = wordBefore(cut);
    if (j <= prev.start) return undefined; // the line above would be left empty
    cut = j;
    const moved = lineOf(l, { para: last.para, start: cut, end: last.end });
    if (moved.em > maxEm) return undefined;
    const lines = [...l.spans.slice(0, n - 2).map((s) => lineOf(l, s)), lineOf(l, { para: prev.para, start: prev.start, end: wordBefore(cut) + 1 }), moved];
    if (!isOrphan(lines)) return lines;
  }
}

/**
 * The largest font size from `max` down to `min` at which `text` fits in `maxLines`, with
 * balanced lines and no orphaned last character: one is mended by moving a break (same
 * size), else a size up to 15% smaller that has none is used; failing both, the first fit
 * stands. Nothing fits at `min`: cut with "…".
 */
export function fitText(text: string, widthPx: number, sizes: { max: number; min: number }, maxLines: number, widthFactor: number): { size: number; lines: Line[] } {
  const step = Math.max(1, Math.round((sizes.max - sizes.min) / 12));
  let first: { size: number; lines: Line[] } | undefined;
  for (let size = sizes.max; size >= sizes.min; size -= step) {
    if (first && size < first.size * 0.85) break;
    const maxEm = widthPx / (size * widthFactor);
    const lines = wrapText(text, maxEm);
    if (lines.length > maxLines) continue;
    const balanced = balance(text, lines.length, maxEm);
    const balancedLines = balanced.spans.map((s) => lineOf(balanced, s));
    if (!isOrphan(balancedLines)) return { size, lines: balancedLines };
    const mended = mendOrphan(balanced, maxEm);
    if (mended) return { size, lines: mended };
    first ??= { size, lines: balancedLines };
  }
  if (first) return first;
  const size = sizes.min;
  const maxEm = widthPx / (size * widthFactor);
  const lines = wrapText(text, maxEm).slice(0, maxLines);
  const last = lines[lines.length - 1];
  if (last) {
    const gs = [...segmenter.segment(last.text)].map((s) => s.segment);
    let em = last.em;
    while (gs.length && em + 1 > maxEm) em -= graphemeEm(gs.pop() as string);
    lines[lines.length - 1] = { text: `${gs.join("").trimEnd()}…`, em: em + 1 };
  }
  return { size, lines };
}

/**
 * Even out the lines of a wrapped block (as CSS `text-wrap: balance` does): the narrowest
 * width that still gives the same number of lines.
 */
function balance(text: string, count: number, maxEm: number): Layout {
  if (count < 2) return layout(text, maxEm);
  let lo = 0;
  let hi = maxEm;
  while (hi - lo > 0.05) {
    const mid = (lo + hi) / 2;
    if (layout(text, mid).spans.length <= count) hi = mid;
    else lo = mid;
  }
  return layout(text, hi);
}

// ---------------------------------------------------------------- the cover

const r1 = (n: number) => Math.round(n * 10) / 10;

/** A brand logo to draw on a cover or a card: an image as a `data:` URI and its pixel size (see logo.ts). */
export interface CoverLogo {
  href: string;
  width: number;
  height: number;
}

/**
 * The logo as an <image>, `height` px tall (narrower when it would pass `maxWidth`), its right edge at
 * `right` and its top at `top`; and the width it takes.
 */
export function logoSvg(logo: CoverLogo, right: number, top: number, height: number, maxWidth: number): { svg: string; width: number } {
  const ratio = logo.width > 0 && logo.height > 0 ? logo.width / logo.height : 1;
  let h = height;
  let w = h * ratio;
  if (w > maxWidth) {
    w = maxWidth;
    h = w / ratio;
  }
  // The href is a data: URI built from the file's bytes (base64): nothing in it needs escaping, but it is escaped anyway.
  return { svg: `<image href="${escapeXml(logo.href)}" x="${r1(right - w)}" y="${r1(top + (height - h) / 2)}" width="${r1(w)}" height="${r1(h)}" preserveAspectRatio="xMidYMid meet"/>`, width: w };
}

/** The cover as an SVG document of exactly `size` pixels; a `logo` goes top right. */
export function renderCoverSvg(fields: CoverFields, size: CoverSize = DEFAULT_COVER_SIZE, opts: { logo?: CoverLogo } = {}): string {
  const { width, height } = size;
  const t = coverPalette(fields.theme, fields.accent);
  const S = Math.min(width, height);
  const pad = Math.round(S * 0.08);
  const contentW = width - pad * 2;
  const parts: string[] = [];

  // Logo: top right, as tall as the kicker's pill would be; the kicker keeps clear of it.
  let logoW = 0;
  if (opts.logo) {
    const drawn = logoSvg(opts.logo, width - pad, pad, Math.round(S * 0.065), contentW * 0.4);
    parts.push(drawn.svg);
    logoW = drawn.width + Math.round(S * 0.03);
  }
  // Kicker: one line in a pill, top left.
  let top = pad;
  if (fields.kicker) {
    const fs = Math.round(S * 0.034);
    const padX = fs * 0.8;
    const fitted = fitText(fields.kicker.replace(/\n/g, " "), contentW - logoW - padX * 2, { max: fs, min: fs }, 1, 1.04);
    const line = fitted.lines[0] as Line;
    const pillH = Math.round(fs * 1.9);
    const pillW = Math.min(contentW - logoW, Math.round(line.em * fs * 1.04 + padX * 2));
    parts.push(
      `<rect x="${pad}" y="${top}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="${t.accent}"/>`,
      `<text x="${r1(pad + padX)}" y="${r1(top + pillH / 2 + fs * 0.36)}" font-size="${fs}" font-weight="700" fill="${t.accentInk}">${escapeXml(line.text)}</text>`,
    );
    top += pillH + Math.round(S * 0.06);
  } else if (opts.logo) top += Math.round(S * 0.065) + Math.round(S * 0.06); // the logo's row

  // Footer: one line at the bottom, after an accent dot.
  let bottom = height - pad;
  if (fields.footer) {
    const fs = Math.round(S * 0.03);
    const dot = fs * 0.32;
    const fitted = fitText(fields.footer.replace(/\n/g, " "), contentW - dot * 4, { max: fs, min: fs }, 1, 1);
    parts.push(
      `<circle cx="${r1(pad + dot)}" cy="${r1(bottom - fs * 0.36)}" r="${r1(dot)}" fill="${t.accent}"/>`,
      `<text x="${r1(pad + dot * 3.2)}" y="${bottom}" font-size="${fs}" font-weight="600" fill="${t.muted}">${escapeXml((fitted.lines[0] as Line).text)}</text>`,
    );
    bottom -= Math.round(fs * 2.4);
  }

  // Title, accent bar and subtitle as one block, a little above the middle of what is left: smaller, then
  // in fewer lines, until it fits between the top row and the footer (a wide canvas has little height).
  const barW = Math.round(S * 0.11);
  const barH = Math.max(4, Math.round(S * 0.012));
  const gapA = Math.round(S * 0.045);
  const gapB = Math.round(S * 0.05);
  const titleMin = Math.round(S * 0.058);
  const subMin = Math.round(S * 0.034);
  const layout = (scale: number, titleLines: number, subLines: number) => {
    const title = fitText(fields.title, contentW, { max: Math.max(titleMin, Math.round(S * 0.13 * scale)), min: titleMin }, titleLines, 1.08);
    const sub = fields.subtitle ? fitText(fields.subtitle, contentW, { max: Math.max(subMin, Math.round(S * 0.046 * scale)), min: subMin }, subLines, 1.02) : undefined;
    const blockH = title.lines.length * title.size * 1.2 + gapA + barH + (sub ? gapB + sub.lines.length * sub.size * 1.45 : 0);
    return { title, sub, blockH };
  };
  const room = bottom - top;
  const titleLinesMax = fields.subtitle ? 4 : 5;
  const tries: [number, number, number][] = [
    ...[1, 0.85, 0.72, 0.6, 0.5, 0.4].map((scale): [number, number, number] => [scale, titleLinesMax, 3]),
    [0, titleLinesMax, 2],
    [0, titleLinesMax, 1],
    ...Array.from({ length: titleLinesMax - 1 }, (_, i): [number, number, number] => [0, titleLinesMax - 1 - i, 1]),
  ];
  let block = layout(...(tries[0] as [number, number, number]));
  for (const t of tries.slice(1)) {
    if (block.blockH <= room) break;
    block = layout(...t);
  }
  const { title, sub, blockH } = block;
  const titleLH = title.size * 1.2;
  const subLH = sub ? sub.size * 1.45 : 0;
  const y0 = Math.max(top, top + (bottom - top - blockH) * 0.42);
  title.lines.forEach((line, i) => {
    parts.push(`<text x="${pad}" y="${r1(y0 + i * titleLH + title.size * 0.98)}" font-size="${title.size}" font-weight="800" fill="${t.ink}">${escapeXml(line.text)}</text>`);
  });
  const barY = y0 + title.lines.length * titleLH + gapA;
  parts.push(`<rect x="${pad}" y="${r1(barY)}" width="${barW}" height="${barH}" rx="${r1(barH / 2)}" fill="${t.accent}"/>`);
  if (sub) {
    const subY = barY + barH + gapB;
    sub.lines.forEach((line, i) => {
      parts.push(`<text x="${pad}" y="${r1(subY + i * subLH + sub.size * 1.05)}" font-size="${sub.size}" font-weight="500" fill="${t.muted}">${escapeXml(line.text)}</text>`);
    });
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    // Clipped to the canvas: an <img> box of another shape shows the area around the viewBox too.
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.bg1}"/><stop offset="1" stop-color="${t.bg2}"/></linearGradient><clipPath id="canvas"><rect width="${width}" height="${height}"/></clipPath></defs>`,
    `<g clip-path="url(#canvas)">`,
    `<rect width="${width}" height="${height}" fill="url(#bg)"/>`,
    `<circle cx="${r1(width * 0.94)}" cy="${r1(height * 0.05)}" r="${r1(S * 0.42)}" fill="${t.blob1}" opacity="0.28"/>`,
    `<circle cx="${r1(width * 0.02)}" cy="${r1(height * 0.99)}" r="${r1(S * 0.36)}" fill="${t.blob2}" opacity="0.32"/>`,
    `<g font-family="${FONT_STACK}">`,
    ...parts,
    `</g>`,
    `</g>`,
    `</svg>`,
    "",
  ].join("\n");
}
