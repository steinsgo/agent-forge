// The animated terminal in the README: real output of read-only forge commands over the
// offline demo workspace, typed and printed as an SVG (CSS animation; shown at once when the
// viewer prefers reduced motion). Usage:
//   npx tsx scripts/demo-workspace.mts <ws> && npx tsx scripts/readme-terminal.mts <ws> docs/assets/terminal.svg
import { writeFile } from "node:fs/promises";
import { main } from "../src/cli/main.ts";
import type { Io } from "../src/cli/format.ts";

const ws = process.argv[2];
const out = process.argv[3];
if (!ws || !out) throw new Error("usage: readme-terminal <workspace> <out.svg>");

const COMMANDS: string[][] = [
  ["skills", "list"],
  ["eval", "history", "faq"],
  ["ledger", "--by", "agent"],
];

// Run each command for real and keep its output (with the CLI's own colors).
const sessions: { command: string; lines: string[] }[] = [];
for (const argv of COMMANDS) {
  const lines: string[] = [];
  const io: Io = { out: (s) => lines.push(...s.split("\n")), err: (s) => lines.push(...s.split("\n")), cwd: ws, env: {}, color: true };
  const code = await main([...argv, "--root", ws], io);
  if (code !== 0) throw new Error(`forge ${argv.join(" ")} exited ${code}`);
  while (lines.length && lines.at(-1)?.trim() === "") lines.pop();
  sessions.push({ command: `forge ${argv.join(" ")}`, lines });
}

// ANSI SGR → styled segments.
type Seg = { text: string; cls: string[] };
const SGR: Record<string, [string, boolean]> = { "1": ["b", true], "2": ["g", true], "22": ["b", false], "31": ["red", true], "32": ["green", true], "33": ["yellow", true], "36": ["cyan", true], "90": ["g", true], "39": ["", false] };
function segments(line: string): Seg[] {
  const segs: Seg[] = [];
  const on = new Set<string>();
  let color = "";
  for (const part of line.split(/(\u001b\[[0-9;]*m)/)) {
    const m = /^\u001b\[([0-9;]*)m$/.exec(part);
    if (!m) {
      if (part) segs.push({ text: part, cls: [...on, ...(color ? [color] : [])] });
      continue;
    }
    for (const code of (m[1] || "0").split(";")) {
      const s = SGR[code];
      if (code === "0") {
        on.clear();
        color = "";
      } else if (!s) continue;
      else if (code === "39") color = "";
      else if (code === "22") {
        on.delete("b");
        if (color === "g") color = "";
      } else if (s[0] === "b") on.add("b");
      else color = s[0];
    }
  }
  return segs;
}
const plain = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");
/** A terminal this many columns wide: longer lines wrap, as they would there (the tables fit). */
const COLS = 110;
function wrap(segs: Seg[]): Seg[][] {
  const rows: Seg[][] = [[]];
  let used = 0;
  for (const seg of segs) {
    let text = seg.text;
    while (text.length) {
      if (used === COLS) {
        rows.push([]);
        used = 0;
      }
      const take = text.slice(0, COLS - used);
      (rows.at(-1) as Seg[]).push({ text: take, cls: seg.cls });
      used += take.length;
      text = text.slice(take.length);
    }
  }
  return rows;
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Layout.
const FONT = 13;
const CHAR = FONT * 0.6; // monospace advance, approximately
const LINE = 18;
const PAD_X = 20;
const TOP = 46; // title bar
const cols = Math.min(COLS, Math.max(...sessions.flatMap((s) => [s.command.length + 2, ...s.lines.map((l) => plain(l).length)])));
const width = Math.ceil(PAD_X * 2 + cols * CHAR);

// Timeline: type a command, print its output line by line, pause, next.
let t = 0.6;
let y = TOP;
const body: string[] = [];
const css: string[] = [];
let k = 0;
for (const s of sessions) {
  const typeDur = Math.max(0.6, s.command.length * 0.045);
  const w = Math.ceil((s.command.length + 2) * CHAR) + 2;
  css.push(`#k${k}{animation:k${k} ${typeDur.toFixed(2)}s steps(${s.command.length},end) ${t.toFixed(2)}s both}@keyframes k${k}{0%{width:${Math.ceil(2 * CHAR)}px}95%{width:${w}px}100%{width:${width}px}}`);
  body.push(
    `<clipPath id="c${k}"><rect id="k${k}" x="0" y="${y - LINE + 4}" width="${width}" height="${LINE}"/></clipPath>`,
    `<text xml:space="preserve" class="r" style="animation-delay:${(t - 0.3).toFixed(2)}s" clip-path="url(#c${k})" x="${PAD_X}" y="${y}"><tspan class="p">$ </tspan><tspan class="cmd">${esc(s.command)}</tspan></text>`,
  );
  t += typeDur + 0.35;
  y += LINE;
  for (const line of s.lines) {
    for (const row of wrap(segments(line))) {
      const spans = row.map((seg) => (seg.cls.length ? `<tspan class="${seg.cls.join(" ")}">${esc(seg.text)}</tspan>` : esc(seg.text))).join("");
      body.push(`<text xml:space="preserve" class="r" style="animation-delay:${t.toFixed(2)}s" x="${PAD_X}" y="${y}">${spans}</text>`);
      y += LINE;
    }
    t += 0.03;
  }
  t += 1.1;
  y += LINE * 0.5;
  k++;
}
body.push(`<text class="r" style="animation-delay:${t.toFixed(2)}s" x="${PAD_X}" y="${y}"><tspan class="p">$ </tspan></text>`);
body.push(`<rect class="r cur" style="animation-delay:${t.toFixed(2)}s,${t.toFixed(2)}s" x="${(PAD_X + 2 * CHAR).toFixed(1)}" y="${y - LINE + 5}" width="${CHAR.toFixed(1)}" height="${LINE - 3}"/>`);
const height = Math.ceil(y + LINE);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title" xml:space="preserve">
<title id="title">A terminal running forge skills list, forge eval history faq and forge ledger --by agent over the offline demo workspace</title>
<style>
text{font:${FONT}px ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono","DejaVu Sans Mono",monospace;fill:#c9d1d9;white-space:pre}
.b{font-weight:700;fill:#f0f6fc}.g{fill:#8b949e}.red{fill:#ff7b72}.green{fill:#3fb950}.yellow{fill:#d29922}.cyan{fill:#39c5cf}
.p{fill:#7ee787;font-weight:700}.cmd{fill:#f0f6fc}
.title{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;font-size:12px;fill:#8b949e}
.r{animation:r 1ms both}@keyframes r{from{opacity:0}to{opacity:1}}
.cur{fill:#c9d1d9;animation:r 1ms both,blink 1.1s steps(1) infinite}@keyframes blink{50%{opacity:0}}
${css.join("\n")}
@media (prefers-reduced-motion:reduce){.r,.cur,clipPath rect{animation:none!important}}
</style>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="#0d1117" stroke="#30363d"/>
<circle cx="20" cy="18" r="6" fill="#ff5f57"/><circle cx="40" cy="18" r="6" fill="#febc2e"/><circle cx="60" cy="18" r="6" fill="#28c840"/>
<text class="title" x="${width / 2}" y="22" text-anchor="middle">forge · demo workspace (offline: costs are simulated)</text>
${body.join("\n")}
</svg>
`;
await writeFile(out, svg, "utf8");
console.log(`${out}: ${width}×${height}, ${sessions.reduce((n, s) => n + s.lines.length + 1, 0)} lines, ${t.toFixed(1)}s`);
