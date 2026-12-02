import { formatUsd } from "../pricing/models.js";
import type { ScenarioResult, VariantResult } from "./scenarios.js";

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function delta(v: number, base: number): string {
  if (base === 0) return "–";
  const pct = ((v - base) / base) * 100;
  if (Math.abs(pct) < 0.5) return "±0%";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%`;
}

export function scenarioTable(s: ScenarioResult): string {
  const baseOf = (v: VariantResult) =>
    s.variants.find((x) => x.variant === s.baseline && x.group === v.group) ?? (s.variants[0] as VariantResult);
  const grouped = s.variants.some((v) => v.group !== undefined);
  const extraKeys = [...new Set(s.variants.flatMap((v) => Object.keys(v.extra)))];
  const header = [...(grouped ? ["Setup"] : []), "Variant", "Model calls", "Prompt tokens (Σ)", "Δ tokens", "Peak prompt", "Cost", "Δ cost", ...extraKeys];
  const rows = s.variants.map((v) => [
    ...(grouped ? [v.group ?? ""] : []),
    v.variant === s.baseline ? `**${v.variant}** (baseline)` : v.variant,
    String(v.calls),
    fmtTokens(v.promptTokens),
    v === baseOf(v) ? "–" : delta(v.promptTokens, baseOf(v).promptTokens),
    fmtTokens(v.peakPromptTokens),
    formatUsd(v.costUsd),
    v === baseOf(v) ? "–" : delta(v.costUsd, baseOf(v).costUsd),
    ...extraKeys.map((k) => {
      const x = v.extra[k];
      return x === undefined ? "" : typeof x === "number" ? fmtTokens(x) : x;
    }),
  ]);
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

export function benchmarkMarkdown(result: { generatedAt: string; model: string; scale: string; scenarios: ScenarioResult[] }): string {
  const parts: string[] = [
    "# Token-savings benchmarks",
    "",
    `Generated ${result.generatedAt.slice(0, 10)} by \`npm run bench\` (scale: ${result.scale}). Model priced: \`${result.model}\`.`,
    "",
    "**How to read this.** Every scenario runs the real agent-forge runtime, skills,",
    "context manager, memory and delegation code against an offline",
    "`ScriptedProvider` with fixed replies, so variants differ only in the technique",
    "being measured. Token counts are agent-forge's heuristic estimates (±15–20% vs",
    "the Claude tokenizer); prompt caching is simulated; costs are list prices. Use",
    "the numbers for *relative* comparisons. Reproduce with `npm run bench` or",
    "`forge bench`.",
    "",
  ];
  for (const s of result.scenarios) {
    parts.push(`## ${s.title}`, "", s.measures, "", scenarioTable(s), "");
    for (const n of s.notes) parts.push(`- ${n}`);
    parts.push("");
  }
  return parts.join("\n");
}
