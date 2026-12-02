/**
 * Runs the offline token-savings benchmarks and writes docs/BENCHMARKS.md and
 * bench/results.json.  Usage: npm run bench [-- --quick]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkMarkdown, runBenchmarks } from "../src/bench/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scale = process.argv.includes("--quick") ? "quick" : "full";
const started = Date.now();
const result = await runBenchmarks({ scale });
await mkdir(join(root, "bench"), { recursive: true });
await writeFile(join(root, "bench", "results.json"), JSON.stringify(result, null, 2) + "\n");
await writeFile(join(root, "docs", "BENCHMARKS.md"), benchmarkMarkdown(result));
console.log(benchmarkMarkdown(result));
console.log(`\n(wrote docs/BENCHMARKS.md and bench/results.json in ${((Date.now() - started) / 1000).toFixed(1)}s)`);
