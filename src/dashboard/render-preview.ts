import { ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { CARDS_MAX, planCards } from "../orchestration/cards.js";
import { coverFields, DEFAULT_COVER_SIZE, isCoverTheme, parseCoverSize, parseHexColor, renderCoverSvg, type CoverFields, type CoverLogo } from "../orchestration/cover.js";
import { coverLogoFromDataUri } from "../orchestration/logo.js";

/** Longest text the preview takes (a long post is a few thousand characters). */
export const PREVIEW_TEXT_MAX = 100_000;
const FIELD_MAX = 2_000;
const FIELDS = ["title", "subtitle", "kicker", "footer", "theme", "accent"] as const;

export interface RenderPreview {
  template: "cover" | "cards";
  width: number;
  height: number;
  images: { name: string; svg: string }[];
  notes: string[];
}

/**
 * The dashboard's "Covers & cards" page: a request body (`{ template, fields, text?, size? }`) drawn with
 * the workflow render templates. Nothing is saved and no model is called. Throws a ValidationError (a 400)
 * naming what is missing or wrong.
 */
export function renderPreview(body: Record<string, unknown>): RenderPreview {
  const template = body["template"];
  if (template !== "cover" && template !== "cards") throw new ValidationError('template must be "cover" or "cards"');
  const size = body["size"] === undefined ? DEFAULT_COVER_SIZE : parseCoverSize(body["size"]);
  if (!size) throw new ValidationError("size must look like 1080x1440 (each side 200–4096 px)");
  const raw = body["fields"] ?? {};
  if (!isRecord(raw)) throw new ValidationError("fields must be an object");
  const fields: Record<string, string> = {};
  for (const k of FIELDS) {
    const v = raw[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || v.length > FIELD_MAX) throw new ValidationError(`fields.${k} must be a string of at most ${FIELD_MAX} characters`);
    fields[k] = v;
  }
  if (fields["theme"] !== undefined && !isCoverTheme(fields["theme"])) throw new ValidationError("theme must be one of warm, cool, mint, dark, mono");
  if (fields["accent"] !== undefined && !parseHexColor(fields["accent"])) throw new ValidationError('the brand colour must be a hex colour such as "#FF2442"');
  // A logo the viewer picked: a data: URI of a PNG or SVG (at most 256 KB), checked like a workflow's.
  const rawLogo = body["logo"];
  if (rawLogo !== undefined && rawLogo !== null && rawLogo !== "" && typeof rawLogo !== "string") throw new ValidationError("logo must be a data: URI");
  const logo: CoverLogo | undefined = typeof rawLogo === "string" && rawLogo ? coverLogoFromDataUri(rawLogo) : undefined;
  const opts = logo ? { logo } : {};
  const base = { template, width: size.width, height: size.height } as const;
  if (template === "cover") {
    const f = coverFields(fields);
    if (!f.title) throw new ValidationError("the cover needs a title");
    return { ...base, images: [{ name: "cover.svg", svg: renderCoverSvg(f as CoverFields, size, opts) }], notes: [] };
  }
  const text = body["text"];
  if (typeof text !== "string" || !text.trim()) throw new ValidationError("the cards need text: bullet lines or paragraphs");
  if (text.length > PREVIEW_TEXT_MAX) throw new ValidationError(`the text is over ${PREVIEW_TEXT_MAX} characters`);
  const { subtitle: _subtitle, ...cardFields } = fields;
  let plan: ReturnType<typeof planCards>;
  try {
    plan = planCards({ body: text, fields: cardFields }, size, opts);
  } catch (err) {
    if (err instanceof ValidationError) throw new ValidationError("the text has no points to put on cards (headings, rules and hashtag lines are left out)");
    throw err;
  }
  const notes: string[] = [];
  const cut = plan.cards.flatMap((c, i) => (c.cut ? [i + 1] : []));
  if (cut.length) notes.push(`${cut.length === 1 ? "Card" : "Cards"} ${cut.join(", ")} cut to fit ("…"): shorter points would fit.`);
  if (plan.dropped) notes.push(`${plan.dropped} ${plan.dropped === 1 ? "point" : "points"} left out: at most ${CARDS_MAX} cards.`);
  return { ...base, images: plan.cards.map((c, i) => ({ name: `cards-${i + 1}.svg`, svg: c.svg })), notes };
}
