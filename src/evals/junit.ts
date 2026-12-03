import type { EvalCaseResult, EvalRunRecord } from "./runner.js";
import { totalTokens } from "./checks.js";

/** Characters XML 1.0 cannot carry at all (most C0 controls, lone surrogates, U+FFFE/FFFF). */
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function esc(s: string): string {
  return s.replace(INVALID_XML, "�").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

const secs = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);
const OUTPUT_CHARS = 2_000;

function testcase(suite: string, c: EvalCaseResult, repeat: boolean): string {
  const name = repeat ? `${c.id} #${c.attempt}` : c.id;
  const open = `    <testcase classname="${esc(suite)}" name="${esc(name)}" time="${secs(c.durationMs)}">`;
  if (c.status === "skipped") return `${open}\n      <skipped message="${esc(c.error ?? "skipped")}"/>\n    </testcase>`;
  const failed = c.checks.filter((x) => !x.pass && !x.skipped);
  const body: string[] = [];
  if (!c.pass) {
    // A run that crashed is an error; an answer that misses its checks is a failure.
    const tag = c.status === "error" ? "error" : "failure";
    const message = failed[0]?.detail ?? c.error ?? "failed";
    const text = [...failed.map((x) => x.detail), ...(c.error ? [`error: ${c.error}`] : [])].join("\n");
    body.push(`      <${tag} message="${esc(message)}" type="${esc(failed[0]?.kind ?? c.status)}">${esc(text)}</${tag}>`);
  }
  const output = c.output.length > OUTPUT_CHARS ? `${c.output.slice(0, OUTPUT_CHARS)}…` : c.output;
  const stats = [
    `agent: ${c.agent}${c.model ? ` (${c.model})` : ""}`,
    `status: ${c.status} · cost $${c.costUsd.toFixed(6)}${c.judge ? ` + judge $${c.judge.costUsd.toFixed(6)}` : ""} · ${totalTokens(c.usage)} tokens · ${c.turns} turns`,
    ...(c.traceId ? [`trace: ${c.traceId} (forge trace ${c.traceId})`] : []),
    ...(Object.keys(c.tools).length ? [`tools: ${Object.entries(c.tools).map(([t, n]) => `${t}×${n}`).join(", ")}`] : []),
  ];
  body.push(`      <system-out>${esc(`${stats.join("\n")}\n\n${output}`)}</system-out>`);
  return `${open}\n${body.join("\n")}\n    </testcase>`;
}

/**
 * JUnit XML for one eval run, the format CI systems (GitHub Actions test
 * reporters, GitLab, Jenkins, CircleCI) show as test results: one testcase
 * per case attempt, failed checks as <failure>, crashed runs as <error>,
 * cases skipped by the cost cap as <skipped>, the answer in <system-out>.
 */
export function evalRunToJUnit(r: EvalRunRecord): string {
  const t = r.totals;
  const repeat = r.cases.some((c) => c.attempt > 1);
  const errors = r.cases.filter((c) => c.status === "error" && !c.pass).length;
  const failures = t.failed - errors;
  const counts = `tests="${t.attempts}" failures="${failures}" errors="${errors}" skipped="${t.skipped}" time="${secs(t.durationMs)}"`;
  const props = Object.entries({ ...r.settings, ...(r.label ? { label: r.label } : {}), evalRun: r.id, costUsd: (t.costUsd + t.judgeCostUsd).toFixed(6), tokens: t.tokens });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="forge eval" ${counts}>`,
    `  <testsuite name="${esc(r.suite)}" ${counts} timestamp="${esc(r.startedAt)}">`,
    `    <properties>`,
    ...props.map(([k, v]) => `      <property name="${esc(k)}" value="${esc(String(v))}"/>`),
    `    </properties>`,
    ...r.cases.map((c) => testcase(r.suite, c, repeat)),
    `  </testsuite>`,
    `</testsuites>`,
    "",
  ].join("\n");
}
