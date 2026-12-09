/**
 * Text cards: the images after the cover of an image-and-text post (Xiaohongshu, Instagram carousels).
 * A step's text — bullet lines or paragraphs — or its JSON (`{"cards": [{"title", "points"}]}`) becomes
 * numbered cards in the cover's themes, each sized so its points fit; SVG, no model call, no network.
 */
import { ValidationError } from "../core/errors.js";
import { cleanText, coverFields, coverPalette, DEFAULT_COVER_SIZE, escapeXml, fitText, FONT_STACK, jsonObjectIn, logoSvg, wrapText, type CoverLogo, type CoverSize, type CoverTheme, type Line } from "./cover.js";

/** The fields a workflow's `render: { template: cards }` takes (each a template over `{{task}}` / `{{<dep>}}`). */
export const CARDS_FIELD_NAMES = ["title", "kicker", "footer", "theme", "accent", "logo", "body"] as const;
export type CardsFieldName = (typeof CARDS_FIELD_NAMES)[number];

export interface CardContent {
  title?: string;
  points: string[];
}
export interface CardsFields {
  /** Every card's title unless the card has its own. */
  title?: string;
  /** Before the page number in the pill: `开源 · 2 / 5`. */
  kicker?: string;
  footer?: string;
  theme?: CoverTheme;
  /** A brand colour (`#RRGGBB` or `#RGB`) in place of the theme's accent. */
  accent?: string;
}

/** At most this many cards (the most an image post takes on the usual platforms). */
export const CARDS_MAX = 18;
const POINT_MAX = 600;
const POINTS_PER_CARD = 5;
/**
 * A list line's marker: `-`, `*`, `+`, `•`, `·` and `1.` / `2)` before a space; `1、`, `①`, `(1)`; and the
 * emoji posts use as bullets (`✅`, `👉`, `📌`, `1️⃣`…), which need no space.
 */
const BULLET = /^\s*(?:[-*+•·](?=\s)|\d{1,2}[.)](?=\s)|\d{1,2}、|[①-⑳]|[（(]\d{1,2}[)）]|[▪▫◆◇■□●○★☆➤➜→►✓✔☑✅👉📌📍💡⭐✨🔹🔸]\uFE0F?|\d\uFE0F?\u20E3|🔟)\s*/u;
const BULLET_RAW = BULLET;
/** A line of hashtags only (`#AI工具 #开源`): no point of its own. */
const HASHTAGS = /^\s*(?:#[^\s#]+\s*)+$/u;
/** Text that ends in Chinese or Japanese (full-width punctuation included) / starts with it: joined without a space. */
const CJK_END = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]$/u;
const CJK_START = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const CJK_ANY = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Points from text: bullet or numbered lines when there are two or more, else paragraphs (a single
 * paragraph is split into sentences). Markdown headings, rules, fences and emphasis marks, and lines of
 * hashtags only, are dropped.
 */
export function pointsFromText(text: string): string[] {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, "")
    .split("\n")
    .map((l) => l.trimEnd());
  const skip = (l: string) => /^\s*(#{1,6}\s|[-*_]{3,}\s*$)/.test(l) || HASHTAGS.test(l);
  const plain = (l: string) => l.replace(/\*\*|__|`/g, "");
  const bulletCount = lines.filter((l) => !skip(l) && BULLET.test(plain(l))).length;
  let points: string[];
  if (bulletCount >= 2) {
    // A bullet keeps the indented lines under it: its wrapped lines, or the explanation under a bold
    // "**Title**" bullet ("Title: explanation"). Other text is left out, and so is a line that is not
    // indented: in a post each line is its own statement ("✅ …" then a closing line).
    points = [];
    let cur: { text: string; title: boolean } | undefined;
    for (const l of lines) {
      if (!l.trim()) continue;
      if (skip(l)) {
        cur = undefined;
        continue;
      }
      const p = plain(l);
      if (BULLET.test(p)) {
        const body = l.replace(/^\s*/, "").replace(BULLET_RAW, "");
        cur = { text: p.replace(BULLET, ""), title: /^(\*\*|__)[^*_]+\1[:：]?\s*$/.test(body) };
        points.push(cur.text);
      } else if (cur && /^(\s{2,}|\t)/.test(l)) {
        const more = p.trim();
        if (cur.title) {
          // "**标题：**" then its explanation: one colon, in the script the explanation starts in (the title's,
          // when it starts with no letter), none after a title that ends a sentence ("**更快！**").
          const head = cur.text.replace(/[:：]\s*$/, "");
          const lead = /\p{L}/u.exec(more)?.[0];
          const cjk = lead ? CJK_START.test(lead) : CJK_ANY.test(head);
          cur.text = `${head}${/[!?.。！？…]$/u.test(head) ? (cjk ? "" : " ") : cjk ? "：" : ": "}${more}`;
        } else cur.text = `${cur.text}${CJK_END.test(cur.text) && CJK_START.test(more) ? "" : " "}${more}`;
        cur.title = false;
        points[points.length - 1] = cur.text;
      } else cur = undefined;
    }
  } else {
    const content = lines.filter((l) => !skip(l)).map(plain);
    points = content.join("\n").split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " "));
    if (points.filter((p) => p.trim()).length === 1) points = sentences(points[0] ?? "");
  }
  return points.map((p) => cleanText(p, POINT_MAX)).filter(Boolean);
}

/**
 * Sentences, the end mark and any closing quote kept (。！？!? and a "." before a space or the end; a
 * "." inside a word or number, as in "1.5" or "e.g", does not end one).
 */
function sentences(text: string): string[] {
  return (text.match(/(?:[^。！？!?.]|\.(?=\S))+(?:[。！？!?]+|\.+(?=\s|$))?[”’」』）)"']*/g) ?? []).map((s) => s.trim()).filter(Boolean);
}

/** At most this many points on one card a step wrote as JSON (more could not be read on it anyway). */
export const JSON_POINTS_MAX = 12;

/**
 * Cards a step wrote as JSON: `{"cards": [{title?, points | body}]}`, or one `{title?, points | body}`.
 * At most CARDS_MAX cards of JSON_POINTS_MAX points: `dropped` counts the points past them.
 */
export function cardsFromJson(json: Record<string, unknown>): { cards: CardContent[]; dropped: number } | undefined {
  let dropped = 0;
  const record = (raw: unknown): Record<string, unknown> | undefined => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined);
  // A card's points as they are read: its `points` strings, or its `body` split like text.
  const pointsOf = (r: Record<string, unknown>): string[] =>
    Array.isArray(r["points"])
      ? r["points"].filter((p): p is string => typeof p === "string").map((p) => cleanText(p, POINT_MAX)).filter(Boolean)
      : typeof r["body"] === "string"
        ? pointsFromText(r["body"])
        : [];
  const one = (raw: unknown): CardContent | undefined => {
    const r = record(raw);
    if (!r) return undefined;
    const all = pointsOf(r);
    if (!all.length) return undefined;
    dropped += Math.max(0, all.length - JSON_POINTS_MAX);
    const title = typeof r["title"] === "string" ? cleanText(r["title"], 200) : "";
    return { ...(title ? { title } : {}), points: all.slice(0, JSON_POINTS_MAX) };
  };
  const raw = Array.isArray(json["cards"]) ? json["cards"] : [json];
  const cards: CardContent[] = [];
  for (const item of raw) {
    if (cards.length === CARDS_MAX) {
      // Past the last card: only counted, each one's points as they would have been read.
      const r = record(item);
      dropped += r ? pointsOf(r).length : 0;
      continue;
    }
    const c = one(item);
    if (c) cards.push(c);
  }
  return cards.length ? { cards, dropped } : undefined;
}

/** Card fields from untrusted values (a model's JSON, rendered templates): as for a cover, without the subtitle. */
export function cardsFields(raw: Record<string, unknown>): CardsFields {
  const { title, kicker, footer, theme, accent } = coverFields(raw);
  return { ...(title ? { title } : {}), ...(kicker ? { kicker } : {}), ...(footer ? { footer } : {}), ...(theme ? { theme } : {}), ...(accent ? { accent } : {}) };
}

export interface CardsPlan {
  cards: CardContent[];
  /** Points left out: past CARDS_MAX cards (or JSON_POINTS_MAX points on a JSON card). */
  dropped: number;
  fields: CardsFields;
  /** The cards came from a step's JSON (where JSON_POINTS_MAX applies), not from text. */
  fromJson?: true;
}

export interface PlannedCards {
  cards: { svg: string; cut: boolean }[];
  /** Points left out: past CARDS_MAX cards (or JSON_POINTS_MAX points on a JSON card). */
  dropped: number;
  fields: CardsFields;
  /** The cards came from a step's JSON (where JSON_POINTS_MAX applies), not from text. */
  fromJson?: true;
}

/** Why points were left out, for a note: the card limit, and the per-card one for JSON cards. */
export function droppedNote(plan: Pick<CardsPlan, "dropped" | "fromJson">): string {
  return `${plan.dropped} ${plan.dropped === 1 ? "point" : "points"} left out: at most ${CARDS_MAX} cards${plan.fromJson ? `, ${JSON_POINTS_MAX} points on a card` : ""}`;
}

/**
 * What a render step puts on its cards. `body` (a rendered template) is the text when it has any; else
 * `from`, a dependency's output: its JSON's cards (`{"cards": [...]}`, or one card's `points` / `body`)
 * when it holds them, else its text. Text is split into points and packed into cards. Fields from the
 * JSON (title, kicker, footer, theme, accent) apply under `fields`. Throws a ValidationError naming what
 * is missing.
 */
export function planCardContents(src: { from?: { node: string; text: string }; body?: string; fields?: Record<string, string> }, size: CoverSize = DEFAULT_COVER_SIZE, opts: { logo?: boolean } = {}): CardsPlan {
  const body = src.body?.trim() ? src.body : undefined;
  const json = body === undefined && src.from ? jsonObjectIn(src.from.text) : undefined;
  const fields: CardsFields = { ...(json ? cardsFields(json) : {}), ...cardsFields(src.fields ?? {}) };
  const fromJson = json ? cardsFromJson(json) : undefined;
  if (fromJson) return { ...fromJson, fields, fromJson: true };
  let text: string;
  if (body !== undefined) text = body;
  else if (src.from) {
    const whole = src.from.text.trim();
    if (json && (whole.startsWith("{") || whole.startsWith("```"))) throw new ValidationError(`node ${src.from.node}'s output is a JSON object without "cards", "points" or "body": nothing to put on cards`);
    text = src.from.text;
  } else throw new ValidationError(`the cards have no text (fields.body is empty)`);
  const points = pointsFromText(text);
  if (!points.length) throw new ValidationError(src.from && body === undefined ? `node ${src.from.node}'s output has no text to put on cards` : `the cards have no text (fields.body is empty)`);
  return { ...packCards(points, fields, size, opts), fields };
}

/** {@link planCardContents}, each card drawn ({@link renderCardSvg}), with the logo on each when there is one. */
export function planCards(src: { from?: { node: string; text: string }; body?: string; fields?: Record<string, string> }, size: CoverSize = DEFAULT_COVER_SIZE, opts: { logo?: CoverLogo } = {}): PlannedCards {
  const plan = planCardContents(src, size, { logo: Boolean(opts.logo) });
  return { cards: plan.cards.map((card, i) => renderCardSvg(card, { index: i + 1, count: plan.cards.length }, plan.fields, size, opts)), dropped: plan.dropped, fields: plan.fields, ...(plan.fromJson ? { fromJson: true as const } : {}) };
}

// ---------------------------------------------------------------- layout

interface Metrics {
  width: number;
  height: number;
  S: number;
  pad: number;
  contentW: number;
}
const metrics = (size: CoverSize): Metrics => {
  const S = Math.min(size.width, size.height);
  const pad = Math.round(S * 0.08);
  return { width: size.width, height: size.height, S, pad, contentW: size.width - pad * 2 };
};
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Where the points may go on a card with this title: [top, bottom] in px. */
function pointsArea(m: Metrics, title: string | undefined, footer: boolean): { top: number; bottom: number; title?: { size: number; lines: Line[] } } {
  let top = m.pad + Math.round(m.S * 0.034 * 1.9) + Math.round(m.S * 0.05); // the pill and the gap under it
  let t: { size: number; lines: Line[] } | undefined;
  if (title) {
    t = fitText(title, m.contentW, { max: Math.round(m.S * 0.072), min: Math.round(m.S * 0.05) }, 3, 1.08);
    top += t.lines.length * t.size * 1.2 + Math.round(m.S * 0.035) + Math.max(4, Math.round(m.S * 0.012)) + Math.round(m.S * 0.05);
  }
  const bottom = m.height - m.pad - (footer ? Math.round(m.S * 0.03 * 2.4) : 0);
  return { top, bottom, ...(t ? { title: t } : {}) };
}

/** The points at one font size: their lines and the height they take. */
function setPoints(points: readonly string[], m: Metrics, size: number): { lines: Line[][]; height: number } {
  const textW = m.contentW - size * 1.1;
  const lines = points.map((p) => fitText(p, textW, { max: size, min: size }, 1000, 1.02).lines);
  const height = lines.reduce((a, l) => a + l.length * size * 1.45, 0) + Math.max(0, points.length - 1) * size * 0.75;
  return { lines, height };
}

const sizesOf = (m: Metrics) => ({ max: Math.round(m.S * 0.058), comfortable: Math.round(m.S * 0.044), min: Math.round(m.S * 0.034) });

/**
 * Points packed into cards that fit at a comfortable size, in order, at most POINTS_PER_CARD a card; a
 * point too long for a card of its own is split at its sentence ends. At most CARDS_MAX cards: points
 * past them are left out (`dropped`).
 */
export function packCards(points: readonly string[], fields: CardsFields = {}, size: CoverSize = DEFAULT_COVER_SIZE, opts: { logo?: boolean } = {}): { cards: CardContent[]; dropped: number } {
  const m = metrics(size);
  const area = pointsArea(m, fields.title, Boolean(fields.footer) || Boolean(opts.logo));
  const room = area.bottom - area.top;
  const { comfortable, min } = sizesOf(m);
  const fits = (ps: readonly string[], at: number) => setPoints(ps, m, at).height <= room;
  // A point that cannot fit a card on its own even at the smallest size: its sentences, as several points.
  // Worked out point by point while cards are being filled: nothing is measured past the last card.
  const partsOf = (p: string) => (fits([p], min) ? [p] : sentences(p).length > 1 ? sentences(p) : [p]);
  const placed: string[] = [];
  const cards: CardContent[] = [];
  let cur: string[] = [];
  let dropped = 0;
  outer: for (const [i, point] of points.entries()) {
    const parts = partsOf(point);
    for (const [j, p] of parts.entries()) {
      if (cur.length && (cur.length >= POINTS_PER_CARD || !fits([...cur, p], comfortable))) {
        cards.push({ points: cur });
        cur = [];
        if (cards.length === CARDS_MAX) {
          dropped = parts.length - j + (points.length - i - 1);
          break outer;
        }
      }
      cur.push(p);
      placed.push(p);
    }
  }
  if (cur.length) cards.push({ points: cur });
  // As many cards, the points spread evenly (6 points: 3 + 3, not 5 + 1) when each card still fits.
  // (`placed` is exactly the cards' points, in order.)
  if (cards.length > 1) {
    const even: CardContent[] = [];
    let at = 0;
    for (let i = 0; i < cards.length; i++) {
      const n = Math.ceil((placed.length - at) / (cards.length - i));
      even.push({ points: placed.slice(at, at + n) });
      at += n;
    }
    if (even.every((c) => c.points.length <= POINTS_PER_CARD && fits(c.points, comfortable))) cards.splice(0, cards.length, ...even);
  }
  return { cards, dropped };
}

/**
 * One card as an SVG document of exactly `size` pixels: the page pill (`kicker · 2 / 5`), the title, an
 * accent bar and the points as a list, at the largest size from 5.8% down to 3.4% of the short side at
 * which they all fit. When they do not fit even then, the last point that fits is cut with "…" (`cut`).
 */
export function renderCardSvg(card: CardContent, page: { index: number; count: number }, fields: CardsFields = {}, size: CoverSize = DEFAULT_COVER_SIZE, opts: { logo?: CoverLogo } = {}): { svg: string; cut: boolean } {
  const m = metrics(size);
  const t = coverPalette(fields.theme, fields.accent);
  const title = card.title ?? fields.title;
  // A logo sits bottom right, on the footer's line: the points stop above it as they do above a footer.
  const area = pointsArea(m, title, Boolean(fields.footer) || Boolean(opts.logo));
  const parts: string[] = [];

  // Page pill, top left.
  const pillFs = Math.round(m.S * 0.034);
  const pillText = `${fields.kicker ? `${fields.kicker.replace(/\n/g, " ")} · ` : ""}${page.index} / ${page.count}`;
  const pill = fitText(pillText, m.contentW - pillFs * 1.6, { max: pillFs, min: pillFs }, 1, 1.04).lines[0] as Line;
  const pillH = Math.round(pillFs * 1.9);
  const pillW = Math.min(m.contentW, Math.round(pill.em * pillFs * 1.04 + pillFs * 1.6));
  parts.push(
    `<rect x="${m.pad}" y="${m.pad}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="${t.accent}"/>`,
    `<text x="${r1(m.pad + pillFs * 0.8)}" y="${r1(m.pad + pillH / 2 + pillFs * 0.36)}" font-size="${pillFs}" font-weight="700" fill="${t.accentInk}">${escapeXml(pill.text)}</text>`,
  );

  // Title and accent bar.
  if (area.title) {
    let y = m.pad + pillH + Math.round(m.S * 0.05);
    for (const line of area.title.lines) {
      parts.push(`<text x="${m.pad}" y="${r1(y + area.title.size * 0.98)}" font-size="${area.title.size}" font-weight="800" fill="${t.ink}">${escapeXml(line.text)}</text>`);
      y += area.title.size * 1.2;
    }
    y += Math.round(m.S * 0.035);
    const barH = Math.max(4, Math.round(m.S * 0.012));
    parts.push(`<rect x="${m.pad}" y="${r1(y)}" width="${Math.round(m.S * 0.11)}" height="${barH}" rx="${r1(barH / 2)}" fill="${t.accent}"/>`);
  }

  // The points: the largest size at which all fit; else the smallest, cut where the room ends.
  const { max, min } = sizesOf(m);
  const room = area.bottom - area.top;
  // Bisection over whole pixel sizes (a smaller size never takes more room): ~5 layouts, not ~25.
  let fs = min;
  let set = setPoints(card.points, m, min);
  const atMax = setPoints(card.points, m, max);
  if (atMax.height <= room) {
    fs = max;
    set = atMax;
  } else if (set.height <= room) {
    let lo = min; // fits
    let hi = max; // does not
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const tried = setPoints(card.points, m, mid);
      if (tried.height <= room) {
        lo = mid;
        set = tried;
      } else hi = mid;
    }
    fs = lo; // and `set` is its layout
  }
  // Line by line; when the room ends with lines still to come, the last one that fits ends in "…".
  const lh = fs * 1.45;
  const gap = fs * 0.75;
  const flat = set.lines.flatMap((lines, i) => lines.map((line, j) => ({ line, first: j === 0, gapBefore: i > 0 && j === 0 })));
  let cut = false;
  let y = area.top;
  for (const [k, item] of flat.entries()) {
    const before = item.gapBefore ? gap : 0;
    if (y + before + lh > area.bottom) {
      cut = true;
      break;
    }
    y += before;
    const next = flat[k + 1];
    const lastThatFits = next !== undefined && y + lh + (next.gapBefore ? gap : 0) + lh > area.bottom;
    if (item.first) parts.push(`<circle cx="${r1(m.pad + fs * 0.32)}" cy="${r1(y + fs * 0.62)}" r="${r1(fs * 0.17)}" fill="${t.accent}"/>`);
    const text = lastThatFits ? `${trimToFit(item.line, wrapEm(m, fs))}…` : item.line.text;
    parts.push(`<text x="${r1(m.pad + fs * 1.1)}" y="${r1(y + fs)}" font-size="${fs}" font-weight="500" fill="${t.ink}">${escapeXml(text)}</text>`);
    y += lh;
    if (lastThatFits) {
      cut = true;
      break;
    }
  }

  let logoW = 0;
  if (opts.logo) {
    const lh = Math.round(m.S * 0.05);
    const drawn = logoSvg(opts.logo, m.width - m.pad, m.height - m.pad - lh + Math.round(m.S * 0.008), lh, m.contentW * 0.35);
    parts.push(drawn.svg);
    logoW = drawn.width + Math.round(m.S * 0.03);
  }
  if (fields.footer) {
    const ffs = Math.round(m.S * 0.03);
    const dot = ffs * 0.32;
    const line = fitText(fields.footer.replace(/\n/g, " "), m.contentW - logoW - dot * 4, { max: ffs, min: ffs }, 1, 1).lines[0] as Line;
    const bottom = m.height - m.pad;
    parts.push(
      `<circle cx="${r1(m.pad + dot)}" cy="${r1(bottom - ffs * 0.36)}" r="${r1(dot)}" fill="${t.accent}"/>`,
      `<text x="${r1(m.pad + dot * 3.2)}" y="${bottom}" font-size="${ffs}" font-weight="600" fill="${t.muted}">${escapeXml(line.text)}</text>`,
    );
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${m.width}" height="${m.height}" viewBox="0 0 ${m.width} ${m.height}">`,
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.bg1}"/><stop offset="1" stop-color="${t.bg2}"/></linearGradient><clipPath id="card"><rect width="${m.width}" height="${m.height}"/></clipPath></defs>`,
    `<g clip-path="url(#card)">`,
    `<rect width="${m.width}" height="${m.height}" fill="url(#bg)"/>`,
    `<circle cx="${r1(m.width * 0.98)}" cy="${r1(m.height * 0.02)}" r="${r1(m.S * 0.22)}" fill="${t.blob1}" opacity="0.22"/>`,
    `<g font-family="${FONT_STACK}">`,
    ...parts,
    `</g>`,
    `</g>`,
    `</svg>`,
    "",
  ].join("\n");
  return { svg, cut };
}

const wrapEm = (m: Metrics, fs: number) => (m.contentW - fs * 1.1) / (fs * 1.02);

/** A line shortened so that "…" still fits after it. */
function trimToFit(line: Line, maxEm: number): string {
  if (line.em + 1 <= maxEm) return line.text.trimEnd();
  const shorter = wrapText(line.text, Math.max(1, maxEm - 1))[0];
  return (shorter?.text ?? "").trimEnd();
}
