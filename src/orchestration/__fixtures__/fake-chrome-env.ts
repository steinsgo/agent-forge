import { fileURLToPath } from "node:url";

// For tests of --png: the stand-in browser (fake-chrome.mjs, run by node) and what it draws.

export const FAKE_CHROME = fileURLToPath(new URL("./fake-chrome.mjs", import.meta.url));

/** An environment whose browser is the stand-in. */
export const fakeChromeEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env["PATH"] ?? "",
  FORGE_CHROME_BIN: process.execPath,
  FORGE_CHROME_ARGS: FAKE_CHROME,
  ...extra,
});

/** Width and height from a PNG's header. */
export const pngSize = (png: Uint8Array): number[] => [Buffer.from(png).readUInt32BE(16), Buffer.from(png).readUInt32BE(20)];
