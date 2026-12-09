import { ValidationError } from "../core/errors.js";
import { isRecord } from "../mcp/jsonrpc.js";
import { droppedNote, planCardContents, renderCardSvg } from "../orchestration/cards.js";
import { coverFields, DEFAULT_COVER_SIZE, isCoverTheme, parseCoverSize, parseHexColor, renderCoverSvg, wholeJsonObject, type CoverFields, type CoverLogo } from "../orchestration/cover.js";
import { coverLogoFromDataUri } from "../orchestration/logo.js";

/** Longest text the preview takes: a long post is a few thousand characters, and 18 cards cannot show more than this. */
export const PREVIEW_TEXT_MAX = 60_000;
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
 * The dashboard's "Covers & cards" page: a request body (`{ template, fields, text?, size?, logo? }`) drawn
 * with the workflow render templates. Nothing is saved and no model is called. Cards are drawn one at a
 * time with a turn for the server's other requests in between, and drawing stops when `gone()` says the
 * page no longer waits. The text may also be a step's JSON answer (`{"cards": [...]}`), as in a workflow.
 * Throws a ValidationError (a 400) naming what is missing or wrong.
 */
export async function renderPreview(body: Record<string, unknown>, gone: () => boolean = () => false): Promise<RenderPreview> {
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
  let plan: ReturnType<typeof planCardContents>;
  try {
    // A step's JSON answer pasted in (the whole text, bare or fenced) — or a run's text as "Make cards" loaded it
    // (`asStep`) — is read as a workflow step reads it; any other text is the post itself, JSON quoted in it
    // included, as `forge render cards --text` reads a file.
    const asStep = body["asStep"] === true || wholeJsonObject(text) !== undefined;
    plan = planCardContents(asStep ? { from: { node: "text", text }, fields: cardFields } : { body: text, fields: cardFields }, size, { logo: Boolean(logo) });
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new ValidationError(/JSON object/.test(err.message) ? 'the text is a JSON object without "cards", "points" or "body"' : "the text has no points to put on cards (headings, rules and hashtag lines are left out)");
    }
    throw err;
  }
  const images: { name: string; svg: string }[] = [];
  const cut: number[] = [];
  for (const [i, card] of plan.cards.entries()) {
    await new Promise((resolve) => setImmediate(resolve));
    if (gone()) throw new ValidationError("the page stopped waiting");
    const drawn = renderCardSvg(card, { index: i + 1, count: plan.cards.length }, plan.fields, size, opts);
    if (drawn.cut) cut.push(i + 1);
    images.push({ name: `cards-${i + 1}.svg`, svg: drawn.svg });
  }
  const notes: string[] = [];
  if (cut.length) notes.push(`${cut.length === 1 ? "Card" : "Cards"} ${cut.join(", ")} cut to fit ("…"): shorter points would fit.`);
  if (plan.dropped) notes.push(`${droppedNote(plan)}.`);
  return { ...base, images, notes };
}
