import { ValidationError } from "../core/errors.js";
import { imageSize, sniffImage } from "./artifacts.js";
import type { CoverLogo } from "./cover.js";

/** Largest logo file drawn on covers and cards (it is embedded in each image: 18 cards carry 18 copies). */
export const LOGO_MAX_BYTES = 256 * 1024;

/**
 * A logo from an image file's bytes: a PNG or an SVG of at most LOGO_MAX_BYTES, embedded as a `data:` URI
 * (inside an SVG <image>, an embedded SVG runs no script and loads nothing). Throws a ValidationError
 * naming what is wrong.
 */
export function coverLogo(data: Uint8Array, what = "the logo"): CoverLogo {
  if (data.length > LOGO_MAX_BYTES) throw new ValidationError(`${what} is larger than ${LOGO_MAX_BYTES / 1024} KB (it is embedded in every image)`);
  const mime = sniffImage(data);
  if (!mime) throw new ValidationError(`${what} is not a PNG or SVG image`);
  const size = imageSize(data, mime) ?? { width: 1, height: 1 };
  return { href: `data:${mime};base64,${Buffer.from(data).toString("base64")}`, width: size.width, height: size.height };
}

/** A logo from a `data:image/png;base64,…` or `data:image/svg+xml;base64,…` URI (the dashboard's file picker). */
export function coverLogoFromDataUri(uri: string): CoverLogo {
  const m = /^data:image\/(?:png|svg\+xml);base64,([A-Za-z0-9+/=]+)$/.exec(uri);
  if (!m) throw new ValidationError("the logo must be a PNG or SVG image");
  return coverLogo(Buffer.from(m[1] as string, "base64"));
}
