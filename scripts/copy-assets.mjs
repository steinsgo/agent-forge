// Copies non-TypeScript runtime assets (dashboard UI) into dist/ after tsc.
import { cpSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "src", "dashboard", "static");
const to = join(root, "dist", "dashboard", "static");
if (existsSync(from)) {
  cpSync(from, to, { recursive: true });
  console.log(`copied ${from} -> ${to}`);
}
