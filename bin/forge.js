#!/usr/bin/env node
// Thin launcher for the compiled CLI. Build first with `npm run build`,
// or run from source with `npx tsx src/cli/main.ts`.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "cli", "main.js");
if (!existsSync(entry)) {
  console.error("forge: dist/ not found. Run `npm run build` (or `npx tsx src/cli/main.ts`).");
  process.exit(1);
}
const mod = await import(pathToFileURL(entry).href);
const code = await mod.main(process.argv.slice(2));
process.exitCode = typeof code === "number" ? code : 0;
