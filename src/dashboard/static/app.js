/**
 * agent-forge dashboard — zero-build UI.
 *
 * A plain ES module: no dependencies, no build step. It reads the JSON API
 * described in `src/dashboard/api-types.ts` and listens to the SSE stream at
 * `/api/events` for live refreshes (falling back to polling).
 *
 * Safety: data only ever reaches the DOM through `textContent`,
 * `createTextNode`, attribute setters and CSSOM. There is no `innerHTML`.
 */

// ===========================================================================
// DOM helpers
// ===========================================================================

const SVG_NS = "http://www.w3.org/2000/svg";
const tipBuilders = new WeakMap();
const hotLinks = new WeakMap();
const chartDraws = new WeakMap();

function setProps(el, props) {
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") {
      el.setAttribute("class", Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value));
    } else if (key === "style") {
      for (const [prop, v] of Object.entries(value)) if (v !== undefined && v !== null) el.style.setProperty(prop, String(v));
    } else if (key === "dataset") {
      for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) el.dataset[k] = String(v);
    } else if (key === "tip") {
      setTip(el, value);
    } else if (key === "value" || key === "checked" || key === "open") {
      el[key] = value;
    } else if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value);
    } else {
      el.setAttribute(key, value === true ? "" : String(value));
    }
  }
}

function addKids(el, kids) {
  for (const kid of kids) {
    if (kid === undefined || kid === null || kid === false || kid === true) continue;
    if (Array.isArray(kid)) addKids(el, kid);
    else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}

/** Create an HTML element. Strings become text nodes (never parsed as HTML). */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  setProps(el, props);
  addKids(el, kids);
  return el;
}

/** Create an SVG element. */
function svg(tag, props, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  setProps(el, props);
  addKids(el, kids);
  return el;
}

function setTip(el, builder) {
  tipBuilders.set(el, builder);
  el.setAttribute("data-tip", "");
}

/** Marks that should light up while `el` is hovered or focused. */
function linkHot(el, targets) {
  hotLinks.set(el, targets.filter(Boolean));
}

/** A responsive chart slot: `draw(width)` returns an <svg>, redrawn on resize. */
function chartBox(draw, label) {
  const el = h("div", { class: "chart", ...(label ? { role: "group", "aria-label": label } : {}) });
  chartDraws.set(el, draw);
  return el;
}

function redrawCharts(root, force = false) {
  for (const el of root.querySelectorAll(".chart")) {
    const draw = chartDraws.get(el);
    if (!draw) continue;
    const width = Math.floor(el.clientWidth);
    if (width <= 0) continue;
    if (!force && el.dataset.w === String(width) && el.firstChild) continue;
    el.dataset.w = String(width);
    try {
      el.replaceChildren(draw(width));
    } catch (err) {
      console.warn("chart render failed", err);
      el.replaceChildren(h("p", { class: "muted small" }, "This chart could not be drawn; the table view still has the numbers."));
    }
  }
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

// ===========================================================================
// Formatting
// ===========================================================================

const LOCALE = "en-US";
const nfInt = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
const dfDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const dfDayLong = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const dfDateTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const dfTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dfFull = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const num = (v) => (isNum(v) ? v : 0);

/** USD with adaptive precision: $0.0012 / $0.123 / $12.35. */
function fmtUsd(v) {
  if (!isNum(v)) return "—";
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (a === 0) return "$0.00";
  if (a < 0.001) return `${sign}$${a.toFixed(6).replace(/0+$/, "")}`;
  const digits = a >= 1 ? 2 : a >= 0.1 ? 3 : 4;
  return `${sign}$${a.toLocaleString(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Axis ticks for USD: as few decimals as the step needs. */
function usdAxisFormatter(ticks) {
  const step = ticks.length > 1 ? ticks[1] - ticks[0] : 1;
  const allInt = ticks.every((t) => Number.isInteger(t));
  const digits = allInt ? 0 : step >= 0.01 ? 2 : Math.min(6, Math.ceil(-Math.log10(step)));
  return (v) => (v === 0 ? "$0" : `$${v.toLocaleString(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`);
}

/** Tokens: 812 / 12.3k / 1.2M. */
function fmtTok(n) {
  if (!isNum(n)) return "—";
  const a = Math.abs(n);
  const sign = n < 0 ? "−" : "";
  if (a < 1000) return sign + Math.round(a);
  if (a < 999_500) {
    const k = a / 1000;
    return `${sign}${k < 100 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`;
  }
  const m = a / 1e6;
  return `${sign}${m < 100 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}M`;
}

const fmtInt = (n) => (isNum(n) ? nfInt.format(n) : "—");

/** Ratio (0..1) as a percentage with at most one decimal. */
function fmtPct(r) {
  if (!isNum(r)) return "—";
  const p = r * 100;
  if (p !== 0 && Math.abs(p) < 0.1) return "<0.1%";
  return `${p.toFixed(1).replace(/\.0$/, "")}%`;
}

/** Durations: 850 ms / 4.2 s / 41.2 s / 3m 05s / 1h 02m. */
function fmtDur(ms) {
  if (!isNum(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 59.95) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Offset from the trace start for event rows: +0.35s, +12.4s, +1:32.4. */
function fmtOffset(ms) {
  if (!isNum(ms)) return "";
  const v = Math.max(0, ms);
  if (v < 60_000) return `+${(v / 1000).toFixed(v < 10_000 ? 2 : 1)}s`;
  const m = Math.floor(v / 60_000);
  const s = (v % 60_000) / 1000;
  return `+${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/** Short axis label for a time offset: 0, 500ms, 20s, 1m30s. */
function fmtTick(ms) {
  if (ms === 0) return "0";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${Number(s.toFixed(1))}s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  if (m < 60) return r ? `${m}m${r}s` : `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
}

function parseTs(iso) {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : NaN;
}

function fmtAgo(iso) {
  const t = parseTs(iso);
  if (!Number.isFinite(t)) return "—";
  const s = (Date.now() - t) / 1000;
  if (s < 45) return "just now";
  if (s < 90 * 60) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h ago`;
  if (s < 14 * 86400) return `${Math.round(s / 86400)}d ago`;
  return dfDateTime.format(t);
}

const fmtDateTime = (iso) => (Number.isFinite(parseTs(iso)) ? dfDateTime.format(parseTs(iso)) : "—");
const fmtFull = (iso) => (Number.isFinite(parseTs(iso)) ? dfFull.format(parseTs(iso)) : "");

function dayToUtc(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
}
const fmtDay = (key) => (Number.isFinite(dayToUtc(key)) ? dfDay.format(dayToUtc(key)) : String(key));
const fmtDayLong = (key) => (Number.isFinite(dayToUtc(key)) ? dfDayLong.format(dayToUtc(key)) : String(key));

function shortId(id) {
  const s = String(id ?? "");
  if (s.length <= 14) return s;
  const cut = s.indexOf("_");
  return `${cut > 0 && cut < 8 ? s.slice(0, cut + 1) : ""}…${s.slice(-6)}`;
}

const plural = (n, word) => `${fmtInt(n)} ${word}${n === 1 ? "" : "s"}`;

function truncate(s, n) {
  const str = String(s ?? "");
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
}

// ===========================================================================
// Data helpers
// ===========================================================================

function usageOf(u) {
  return {
    inputTokens: num(u?.inputTokens),
    outputTokens: num(u?.outputTokens),
    cacheReadTokens: num(u?.cacheReadTokens),
    cacheWriteTokens: num(u?.cacheWriteTokens),
  };
}

function addUsage(a, b) {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** Prompt-side tokens: uncached input + cache reads + cache writes. */
const promptTokens = (u) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
const hitRate = (u) => (promptTokens(u) > 0 ? u.cacheReadTokens / promptTokens(u) : 0);

const RUN_STATUS = {
  ok: { tone: "good", icon: "check", label: "ok" },
  error: { tone: "critical", icon: "cross", label: "error" },
  budget_exceeded: { tone: "serious", icon: "bang", label: "budget exceeded" },
  max_turns: { tone: "warning", icon: "bang", label: "max turns" },
  aborted: { tone: "neutral", icon: "pause", label: "aborted" },
  stopped: { tone: "neutral", icon: "pause", label: "stopped" },
  running: { tone: "info", icon: "dot", label: "running" },
};
const BUDGET_STATE = {
  ok: { tone: "good", icon: "check", label: "ok" },
  warn: { tone: "warning", icon: "bang", label: "warn" },
  exceeded: { tone: "critical", icon: "cross", label: "exceeded" },
};
const statusInfo = (s) => RUN_STATUS[s] ?? { tone: "neutral", icon: "dot", label: String(s ?? "unknown") };
const budgetInfo = (s) => BUDGET_STATE[s] ?? { tone: "neutral", icon: "dot", label: String(s ?? "unknown") };

/** Nest runs under their parentRunId. Roots sorted by `rootOrder`, children oldest-first. */
function buildRunTree(runs, rootOrder = "desc") {
  const nodes = new Map();
  for (const run of runs) if (run && run.runId && !nodes.has(run.runId)) nodes.set(run.runId, { run, children: [] });
  const roots = [];
  for (const node of nodes.values()) {
    const parentId = node.run.parentRunId;
    const parent = parentId && parentId !== node.run.runId ? nodes.get(parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const start = (n) => parseTs(n.run.startedAt) || 0;
  for (const node of nodes.values()) node.children.sort((a, b) => start(a) - start(b));
  roots.sort((a, b) => (rootOrder === "desc" ? start(b) - start(a) : start(a) - start(b)));
  return roots;
}

function flattenTree(roots) {
  const out = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (seen.has(node.run.runId)) return;
    seen.add(node.run.runId);
    out.push({ run: node.run, depth });
    for (const c of node.children) visit(c, depth + 1);
  };
  for (const r of roots) visit(r, 0);
  return out;
}

const traceHref = (traceId, runId) =>
  `#/trace/${encodeURIComponent(traceId ?? "")}${runId ? `?run=${encodeURIComponent(runId)}` : ""}`;

// ===========================================================================
// API
// ===========================================================================

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function getJson(path, signal) {
  let res;
  try {
    res = await fetch(path, { signal, cache: "no-store", headers: { accept: "application/json" } });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    throw new Error(`Can't reach the dashboard server (${err?.message ?? "network error"}).`);
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      detail = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
    } catch {
      /* body was not JSON */
    }
    throw new HttpError(res.status, `GET ${path} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ""}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`GET ${path} returned something that is not JSON.`);
  }
}

/** CSRF token the server injects into index.html; required by every POST. */
function forgeToken() {
  return document.querySelector('meta[name="forge-token"]')?.getAttribute("content") ?? "";
}

/** POST JSON to the control plane. Rejects with an HttpError carrying the server's message. */
async function postJson(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json", "x-forge-token": forgeToken() },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Can't reach the dashboard server (${err?.message ?? "network error"}).`);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* body was not JSON */
  }
  if (!res.ok) {
    const detail = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : "";
    throw new HttpError(res.status, detail || "request failed");
  }
  return data;
}

/** One line for a failed start: status, the server's message, and what to do next. */
function startErrorText(err) {
  const msg = String(err?.message ?? err ?? "unknown error").replace(/[.\s]+$/, "");
  const status = isNum(err?.status) ? err.status : 0;
  let hint = "";
  if (status === 403 && /token/i.test(msg)) hint = " Reload the page: the dashboard server may have restarted.";
  else if (status === 429) hint = " Wait for a run to finish, then try again.";
  return `${status ? `HTTP ${status}: ` : ""}${msg}.${hint}`;
}

// ===========================================================================
// Tooltip — one floating element; content built with textContent only.
// ===========================================================================

const tooltip = {
  el: null,
  target: null,
  init() {
    this.el = document.getElementById("tooltip");
    document.addEventListener("pointerover", (e) => {
      const t = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
      if (t && t !== this.target) this.show(t, e.clientX, e.clientY);
    });
    document.addEventListener("pointermove", (e) => {
      if (this.target && e.target instanceof Node && this.target.contains(e.target)) this.move(e.clientX, e.clientY);
    });
    document.addEventListener("pointerout", (e) => {
      if (this.target && !(e.relatedTarget instanceof Node && this.target.contains(e.relatedTarget))) this.hide();
    });
    document.addEventListener("focusin", (e) => {
      const t = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
      if (!t) return;
      const r = t.getBoundingClientRect();
      this.show(t, r.left + Math.min(r.width / 2, 40), r.bottom);
    });
    document.addEventListener("focusout", () => this.hide());
    document.addEventListener("keydown", (e) => e.key === "Escape" && this.hide());
    window.addEventListener("scroll", () => this.hide(), { passive: true });
  },
  show(target, x, y) {
    const build = tipBuilders.get(target);
    if (!build || !this.el) return;
    this.hide();
    let content;
    try {
      content = typeof build === "function" ? build() : build;
    } catch {
      return;
    }
    this.el.replaceChildren(renderTip(content));
    this.el.hidden = false;
    this.target = target;
    target.classList.add("is-hot");
    for (const m of hotLinks.get(target) ?? []) m.classList.add("is-hot");
    this.move(x, y);
  },
  move(x, y) {
    if (!this.el || this.el.hidden) return;
    const pad = 8;
    const w = this.el.offsetWidth;
    const hgt = this.el.offsetHeight;
    let left = x + 14;
    if (left + w > window.innerWidth - pad) left = x - w - 14;
    left = Math.max(pad, Math.min(left, window.innerWidth - w - pad));
    let top = y + 14;
    if (top + hgt > window.innerHeight - pad) top = y - hgt - 14;
    top = Math.max(pad, top);
    this.el.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  },
  hide() {
    if (this.target) {
      this.target.classList.remove("is-hot");
      for (const m of hotLinks.get(this.target) ?? []) m.classList.remove("is-hot");
    }
    this.target = null;
    if (this.el) this.el.hidden = true;
  },
};

/** Tooltip content: values lead (strong), labels follow; rows keyed by a short line in the series color. */
function renderTip(c) {
  const frag = document.createDocumentFragment();
  if (c.title) frag.append(h("div", { class: "tt-title" }, c.title));
  if (c.rows?.length) {
    frag.append(
      h(
        "div",
        { class: "tt-rows" },
        c.rows.map((r) => [
          h("span", { class: "tt-key", style: r.color ? { "--c": r.color } : undefined }),
          h("span", { class: "tt-val" }, r.value),
          h("span", { class: "tt-lab" }, r.label ?? ""),
        ]),
      ),
    );
  }
  if (c.foot) frag.append(h("div", { class: "tt-foot" }, c.foot));
  return frag;
}

// ===========================================================================
// Shared components
// ===========================================================================

const ICON_PATHS = {
  check: "M2.6 5.3 4.4 7.1 7.6 3.1",
  cross: "M3.2 3.2 6.8 6.8M6.8 3.2 3.2 6.8",
  bang: "M5 2.5V5.6M5 7.5V7.6",
  pause: "M3.7 3.1V6.9M6.3 3.1V6.9",
  dot: "M5 5V5.05",
};

function icon(name, size = 10) {
  const d = ICON_PATHS[name] ?? ICON_PATHS.dot;
  const p = svg("path", { d });
  if (name === "dot") p.style.setProperty("stroke-width", "3.4");
  return svg("svg", { class: "ico", width: size, height: size, viewBox: "0 0 10 10", "aria-hidden": "true" }, p);
}

/** Status chip: a filled icon in the status color + a text label (never color alone). */
function chip(info, title) {
  return h(
    "span",
    { class: ["chip", `tone-${info.tone}`], title },
    h("span", { class: "chip-dot", "aria-hidden": "true" }, icon(info.icon)),
    info.label,
  );
}

function pageHead(title, sub) {
  const subs = (Array.isArray(sub) ? sub : [sub]).filter(Boolean);
  return h(
    "div",
    { class: "page-head" },
    h("h1", null, title),
    subs.length ? h("div", { class: "page-sub" }, subs.map((s) => (s instanceof Node ? s : h("span", null, s)))) : null,
  );
}

function card(title, sub, ...body) {
  return h(
    "section",
    { class: "card" },
    title ? h("div", { class: "card-head" }, h("div", null, h("h2", { class: "card-title" }, title), sub ? h("div", { class: "card-sub" }, sub) : null)) : null,
    ...body,
  );
}

function kpi(label, value, sub, title) {
  return h(
    "div",
    { class: "kpi" },
    h("div", { class: "kpi-label" }, label),
    h("div", { class: "kpi-value", title }, value),
    sub ? h("div", { class: "kpi-sub", title: typeof sub === "string" ? sub : undefined }, sub) : null,
  );
}

function stat(label, value, title) {
  return h("div", { class: "stat" }, h("div", { class: "stat-k" }, label), h("div", { class: "stat-v", title }, value));
}

function emptyState(title, hint, cmd) {
  return h(
    "div",
    { class: "empty" },
    h("div", { class: "empty-title" }, title),
    hint ? h("p", null, hint) : null,
    cmd ? h("code", { class: "cmd" }, cmd) : null,
  );
}

function errorCallout(err, onRetry) {
  return h(
    "div",
    { class: "callout tone-critical", role: "alert" },
    h("span", { class: "chip-dot" }, icon("cross")),
    h(
      "div",
      null,
      h("strong", null, err?.status === 404 ? "Not found" : "Couldn't load this page"),
      h("p", null, String(err?.message ?? err)),
    ),
    onRetry ? h("button", { class: "btn", type: "button", onclick: onRetry }, "Retry") : null,
  );
}

function legend(items) {
  return h(
    "ul",
    { class: "legend" },
    items.filter(Boolean).map((it) =>
      h("li", null, h("span", { class: ["lg-key", it.kind ? `lg-${it.kind}` : null], style: { "--c": it.color }, "aria-hidden": "true" }), it.label),
    ),
  );
}

/** Inline magnitude bar for table cells (square at the baseline, rounded data end). */
function ibar(value, max, label, opts = {}) {
  const pct = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return h(
    "div",
    { class: ["ibar", opts.small && "sm"], title: opts.title },
    h("div", { class: "ibar-track", "aria-hidden": "true" }, h("div", { class: "ibar-fill", style: { width: `${(pct * 100).toFixed(2)}%`, "--fill": opts.color } })),
    h("span", { class: "ibar-val" }, label),
  );
}

/**
 * Simple data table. `cols`: [{ label, cls?, r? }]; `rows`: arrays of cell
 * content (string | Node | { v, cls, title }).
 */
function dataTable(cols, rows, opts = {}) {
  const thead = h("thead", null, h("tr", null, cols.map((c) => h("th", { class: [c.r && "r", c.cls], scope: "col" }, c.label))));
  const tbody = h(
    "tbody",
    null,
    rows.map((cells) =>
      h(
        "tr",
        null,
        cells.map((cell, i) => {
          const c = cols[i] ?? {};
          const isObj = cell && typeof cell === "object" && !(cell instanceof Node) && !Array.isArray(cell);
          return h("td", { class: [c.r && "r", c.cls, isObj && cell.cls], title: isObj ? cell.title : undefined }, isObj ? cell.v : cell);
        }),
      ),
    ),
  );
  return h("table", { class: ["data", opts.cls] }, opts.caption ? h("caption", { class: "sr-only" }, opts.caption) : null, thead, tbody);
}

/** A chart card with a Chart / Table toggle (the table is the accessible twin). */
function vizCard(pg, { id, title, sub, legend: lg, chart, table }) {
  const mode = pg.viewModes.get(id) ?? "chart";
  const chartPane = h("div", { class: "viz-chart", hidden: mode !== "chart" }, lg, chart);
  const tablePane = h("div", { class: "viz-table table-wrap", hidden: mode !== "table" }, table);
  const btnChart = h("button", { type: "button", "aria-pressed": String(mode === "chart") }, "Chart");
  const btnTable = h("button", { type: "button", "aria-pressed": String(mode === "table") }, "Table");
  const set = (m) => {
    pg.viewModes.set(id, m);
    chartPane.hidden = m !== "chart";
    tablePane.hidden = m !== "table";
    btnChart.setAttribute("aria-pressed", String(m === "chart"));
    btnTable.setAttribute("aria-pressed", String(m === "table"));
    if (m === "chart") redrawCharts(chartPane, true);
  };
  btnChart.addEventListener("click", () => set("chart"));
  btnTable.addEventListener("click", () => set("table"));
  return h(
    "section",
    { class: "card" },
    h(
      "div",
      { class: "card-head" },
      h("div", null, h("h2", { class: "card-title" }, title), sub ? h("div", { class: "card-sub" }, sub) : null),
      h("div", { class: "seg", role: "group", "aria-label": `${title}: view as` }, btnChart, btnTable),
    ),
    chartPane,
    tablePane,
  );
}

/** <details> whose open state survives live re-renders. */
function keptDetails(pg, key, summary, body, cls) {
  const open = pg.state.open?.has(key) ?? false;
  const d = h("details", { class: cls, open }, h("summary", null, summary), body);
  d.addEventListener("toggle", () => {
    pg.state.open ??= new Set();
    if (d.open) pg.state.open.add(key);
    else pg.state.open.delete(key);
  });
  return d;
}

/** Budget usage meters: status color fill + icon + label, same-hue track. */
function budgetMeters(rows) {
  return h(
    "ul",
    { class: "meters" },
    rows.map((b) => {
      const info = budgetInfo(b.state);
      const usd = b.metric === "usd";
      const fmt = usd ? fmtUsd : fmtTok;
      const pct = isNum(b.pct) ? b.pct : num(b.limit) > 0 ? num(b.used) / b.limit : 0;
      const label = `${b.limitId}: ${fmt(b.used)} of ${fmt(b.limit)}${usd ? "" : " tokens"} (${fmtPct(pct)}, ${info.label})`;
      return h(
        "li",
        { class: ["meter-row", `tone-${info.tone}`] },
        h(
          "div",
          { class: "meter-name" },
          h("span", { class: "mn-id", title: b.limitId }, b.limitId),
          h("span", { class: "mn-scope", title: `${b.scope}${b.key ? ` · ${b.key}` : ""}` }, `${b.scope}${b.key ? ` · ${b.key}` : ""} · ${usd ? "USD" : "tokens"}`),
        ),
        h(
          "div",
          {
            class: "meter",
            role: "meter",
            "aria-label": label,
            "aria-valuemin": 0,
            "aria-valuemax": num(b.limit),
            "aria-valuenow": Math.min(num(b.used), num(b.limit)),
            tip: () => ({
              title: `${b.limitId} (${b.scope}${b.key ? ` · ${b.key}` : ""})`,
              rows: [
                { value: fmt(b.used), label: "used" },
                { value: fmt(b.limit), label: "limit" },
                { value: fmtPct(pct), label: info.label },
              ],
            }),
          },
          h("div", { class: "meter-fill", style: { width: `${(Math.min(1, Math.max(0, pct)) * 100).toFixed(2)}%` } }),
        ),
        h(
          "div",
          { class: "meter-fig" },
          chip(info),
          h("span", null, `${fmt(b.used)} / ${fmt(b.limit)}`),
          h("span", { class: "pct" }, fmtPct(pct)),
        ),
      );
    }),
  );
}

// ===========================================================================
// Chart primitives
// ===========================================================================

let FONT_FAMILY = "system-ui, sans-serif";
const measureCtx = document.createElement("canvas").getContext("2d");

function textWidth(text, size = 11, weight = 400) {
  const s = String(text);
  if (!measureCtx) return s.length * size * 0.6;
  measureCtx.font = `${weight} ${size}px ${FONT_FAMILY}`;
  return measureCtx.measureText(s).width;
}

function fitText(text, maxW, size = 12, weight = 400) {
  const s = String(text);
  if (maxW <= 0) return "";
  if (textWidth(s, size, weight) <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textWidth(`${s.slice(0, mid)}…`, size, weight) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${s.slice(0, lo)}…` : "";
}

function niceTicks(max, count = 4) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let i = 0; i * step <= top + step * 1e-6; i++) ticks.push(Number((i * step).toPrecision(12)));
  return { max: top, ticks };
}

function timeTicks(span, maxTicks) {
  const steps = [10, 20, 50, 100, 200, 250, 500, 1e3, 2e3, 5e3, 1e4, 15e3, 2e4, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5, 108e5, 216e5];
  const step = steps.find((s) => span / s <= maxTicks) ?? Math.ceil(span / maxTicks / 36e5) * 36e5;
  const ticks = [];
  for (let t = 0; t <= span + 1e-6; t += step) ticks.push(t);
  return ticks;
}

const crisp = (v) => Math.round(v) + 0.5;
const r2 = (v) => Math.round(v * 100) / 100;

/** Column with a 4px rounded data end, square at the baseline. */
function colPath(x, y, w, hgt, r = 4) {
  const rr = Math.max(0, Math.min(r, w / 2, hgt));
  return `M${r2(x)},${r2(y + hgt)}V${r2(y + rr)}A${r2(rr)},${r2(rr)} 0 0 1 ${r2(x + rr)},${r2(y)}H${r2(x + w - rr)}A${r2(rr)},${r2(rr)} 0 0 1 ${r2(x + w)},${r2(y + rr)}V${r2(y + hgt)}Z`;
}

function yAxis(root, ticks, fmt, { left, right, top, plotH, width }) {
  for (const t of ticks.ticks) {
    const y = top + plotH - (t / ticks.max) * plotH;
    root.append(svg("line", { class: t === 0 ? "baseline" : "gridline", x1: left, x2: width - right, y1: crisp(y), y2: crisp(y) }));
    root.append(svg("text", { class: "axis-text", x: left - 8, y: r2(y + 3.5), "text-anchor": "end" }, fmt(t)));
  }
}

/**
 * Single-series column chart. items: [{ value, xLabel, aria, tip }].
 * Bars <= 24px, value labels only on the peak and the latest column.
 */
function drawColumns(width, { items, fmtAxis, fmtValue, ariaLabel, color = "var(--s1)", height = Math.round(Math.max(200, Math.min(360, width * 0.48))) }) {
  const maxV = Math.max(0, ...items.map((i) => i.value));
  const ticks = niceTicks(maxV, 4);
  const fmtA = fmtAxis(ticks.ticks);
  const left = Math.ceil(Math.max(...ticks.ticks.map((t) => textWidth(fmtA(t), 11)))) + 12;
  const right = 4;
  const top = 18;
  const bottom = 24;
  const plotW = Math.max(40, width - left - right);
  const plotH = height - top - bottom;
  const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": ariaLabel });
  yAxis(root, ticks, fmtA, { left, right, top, plotH, width });

  const n = items.length;
  const band = plotW / n;
  const bw = Math.max(2, Math.min(24, band * 0.62));
  const labelW = Math.max(...items.map((i) => textWidth(i.xLabel, 11))) + 10;
  const every = Math.max(1, Math.ceil(labelW / band));
  const peak = items.reduce((best, it, i) => (it.value > items[best].value ? i : best), 0);
  const hits = [];
  const labels = new Set();
  const lw = (i) => textWidth(fmtValue(items[i].value), 11, 600);
  if (band >= 26 && items[peak].value > 0) labels.add(peak);
  const last = n - 1;
  if (last !== peak && band >= lw(last) + 4 && items[last].value > 0 && (last - peak) * band >= (lw(peak) + lw(last)) / 2 + 8) labels.add(last);

  items.forEach((it, i) => {
    const x0 = left + band * i;
    const cx = x0 + band / 2;
    const bh = maxV > 0 ? (it.value / ticks.max) * plotH : 0;
    const hl = svg("rect", { class: "band-hl", x: r2(x0), y: top, width: r2(band), height: plotH });
    root.append(hl);
    let bar = null;
    if (bh >= 0.5) {
      bar = svg("path", { class: "mark", d: colPath(cx - bw / 2, top + plotH - bh, bw, bh, 4), style: { fill: color } });
      root.append(bar);
    }
    if ((n - 1 - i) % every === 0) {
      root.append(svg("text", { class: "axis-text", x: r2(cx), y: height - 6, "text-anchor": "middle" }, it.xLabel));
    }
    if (labels.has(i)) {
      root.append(svg("text", { class: "value-text", x: r2(cx), y: r2(top + plotH - bh - 6), "text-anchor": "middle" }, fmtValue(it.value)));
    }
    const hit = svg("rect", { class: "hit", x: r2(x0), y: 0, width: r2(band), height: top + plotH, tabindex: 0, role: "img", "aria-label": it.aria });
    setTip(hit, it.tip);
    linkHot(hit, [hl, bar]);
    hits.push(hit);
  });
  root.append(...hits);
  return root;
}

// ===========================================================================
// Page framework
// ===========================================================================

/**
 * A page = optional static controls (mounted once) + a content area that is
 * re-rendered from fetched data. Live refreshes keep the previous render on
 * screen (dimmed) until new data arrives; errors never blank good data.
 */
function createPage(def) {
  const pg = {
    ...def,
    data: undefined,
    viewModes: new Map(),
    state: { open: new Set() },
    ctrl: null,
    rendered: false,
    mount(root) {
      this.content = h("div", { class: "page-content" }, h("div", { class: "loading" }, "Loading…"));
      this.banner = h("div", { hidden: true });
      this.root = h("div", { class: "page" }, def.controls ? def.controls(this) : null, this.banner, this.content);
      root.append(this.root);
    },
    async load({ refresh = false } = {}) {
      this.ctrl?.abort();
      const ctrl = new AbortController();
      this.ctrl = ctrl;
      if (this.rendered) this.content.classList.add("is-stale");
      try {
        const data = await def.fetch(ctrl.signal, this);
        if (ctrl.signal.aborted) return;
        this.data = data;
        this.banner.hidden = true;
        this.render();
        live.markFetched(true);
      } catch (err) {
        if (err?.name === "AbortError" || ctrl.signal.aborted) return;
        live.markFetched(err instanceof HttpError);
        if (this.rendered && refresh) {
          this.banner.replaceChildren(errorCallout(new Error(`Live refresh failed — showing the last good data. ${err.message ?? err}`), () => this.load()));
          this.banner.hidden = false;
        } else {
          this.rendered = false;
          this.content.replaceChildren(errorCallout(err, () => this.load()));
        }
      } finally {
        if (this.ctrl === ctrl) {
          this.content.classList.remove("is-stale");
          this.ctrl = null;
        }
      }
    },
    render() {
      if (this.data === undefined) return;
      const first = !this.rendered;
      let nodes;
      try {
        nodes = def.render(this, this.data);
      } catch (err) {
        console.error(err);
        nodes = errorCallout(new Error(`The response could not be displayed: ${err?.message ?? err}`), () => this.load());
      }
      this.content.replaceChildren(...(Array.isArray(nodes) ? nodes : [nodes]).filter(Boolean));
      if (tooltip.target && !tooltip.target.isConnected) tooltip.hide();
      this.rendered = true;
      redrawCharts(this.content, true);
      def.afterRender?.(this, first);
    },
    destroy() {
      this.ctrl?.abort();
      def.destroy?.(this);
    },
  };
  return pg;
}

// ===========================================================================
// Page: Overview
// ===========================================================================

function overviewPage() {
  return createPage({
    key: "overview",
    nav: "overview",
    title: "Overview",
    fetch: (signal) => getJson("/api/overview", signal),
    render: renderOverview,
  });
}

/** Config files that did not load, linked to the page that shows the area; null when all is well. */
const PROBLEM_PAGES = { agents: "#/agents", evals: "#/evals", skills: "#/skills", budgets: "#/budgets" };
function problemsCard(problems) {
  const list = (Array.isArray(problems) ? problems : []).filter((p) => p && typeof p.message === "string");
  if (!list.length) return null;
  return card(
    `${plural(list.length, "configuration problem")}`,
    "These files did not load (fully) — what forge doctor reports; fix them before trusting the numbers below",
    h(
      "div",
      { class: "table-wrap" },
      dataTable(
        [{ label: "Area" }, { label: "File" }, { label: "Problem" }],
        list.map((p) => [
          PROBLEM_PAGES[p.area] ? { v: h("a", { href: PROBLEM_PAGES[p.area] }, String(p.area)) } : String(p.area ?? ""),
          { v: h("span", { class: "mono" }, String(p.file ?? "")) },
          String(p.message),
        ]),
        { caption: "Configuration problems" },
      ),
    ),
  );
}

function renderOverview(pg, d) {
  const totals = d?.totals ?? {};
  const u = usageOf(totals.usage);
  const promptTok = promptTokens(u);
  const head = pageHead("Overview", [
    d?.workspace ? h("span", { class: "mono", title: "Workspace" }, d.workspace) : null,
    d?.generatedAt ? h("span", { title: fmtFull(d.generatedAt) }, `updated ${fmtAgo(d.generatedAt)}`) : null,
  ]);
  const recent = Array.isArray(d?.recentRuns) ? d.recentRuns : [];
  const problems = problemsCard(d?.problems);
  if (!num(totals.calls) && !recent.length) {
    return [
      head,
      problems,
      h("section", { class: "card" }, emptyState("No runs yet", "Cost, tokens, cache savings and traces appear here once an agent has run. Try", 'forge run "…"')),
    ];
  }
  const runs = num(totals.runs);
  // Calls an offline provider made up (--provider echo, scripted) cost nothing: say how much of the total they are.
  const simulated = (Array.isArray(d?.byBackend) ? d.byBackend : []).find((r) => r && r.key === "offline (simulated)");
  const spendNote = simulated
    ? num(simulated.calls) >= num(totals.calls)
      ? "simulated · not spent"
      : `incl. ${fmtUsd(num(simulated.costUsd))} simulated`
    : runs
      ? `${fmtUsd(num(totals.costUsd) / runs)} per run`
      : null;
  const kpis = h(
    "div",
    { class: "kpis" },
    kpi(
      "Total spend",
      fmtUsd(num(totals.costUsd)),
      spendNote,
      simulated ? `${fmtUsd(num(simulated.costUsd))} of it was made up by an offline provider (--provider echo, scripted runs) at list prices: nothing was spent` : undefined,
    ),
    kpi("Model calls", fmtInt(num(totals.calls)), isNum(totals.avgLatencyMs) ? `avg latency ${fmtDur(totals.avgLatencyMs)}` : null),
    kpi(
      "Total tokens",
      fmtTok(promptTok + u.outputTokens),
      `${fmtTok(promptTok)} in · ${fmtTok(u.outputTokens)} out`,
      `${fmtInt(promptTok)} prompt tokens (${fmtInt(u.inputTokens)} uncached, ${fmtInt(u.cacheReadTokens)} cache read, ${fmtInt(u.cacheWriteTokens)} cache write) · ${fmtInt(u.outputTokens)} output tokens`,
    ),
    kpi("Cache hit rate", fmtPct(isNum(totals.cacheHitRate) ? totals.cacheHitRate : hitRate(u)), `${fmtTok(u.cacheReadTokens)} read from cache`),
    kpi("Cache savings", fmtUsd(num(totals.cacheSavingsUsd)), "vs. paying full input price"),
    kpi("Runs", fmtInt(runs), isNum(totals.traces) ? `${fmtInt(totals.traces)} traces` : null),
  );
  return [
    head,
    problems,
    kpis,
    h("div", { class: "grid grid-main-side" }, costPerDayCard(pg, d?.byDay), budgetsCard(d?.budgets)),
    h("div", { class: "grid grid-2" }, breakdownCard("Cost by agent", d?.byAgent, "agent"), breakdownCard("Cost by model", d?.byModel, "model")),
    backendCard(d?.byBackend),
    recentRunsCard(recent),
  ];
}

/** Fill missing calendar days with zero rows so the time axis stays honest. */
function fillDays(rows) {
  const sorted = [...rows].filter((r) => r && r.key).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  if (sorted.length < 2 || !sorted.every((r) => Number.isFinite(dayToUtc(r.key)))) return sorted;
  const byKey = new Map(sorted.map((r) => [r.key, r]));
  const out = [];
  const end = dayToUtc(sorted[sorted.length - 1].key);
  for (let t = dayToUtc(sorted[0].key); t <= end && out.length < 400; t += 86_400_000) {
    const key = new Date(t).toISOString().slice(0, 10);
    out.push(byKey.get(key) ?? { key, calls: 0, usage: usageOf(), costUsd: 0, cacheHitRate: 0, cacheSavingsUsd: 0, avgLatencyMs: 0 });
  }
  return out;
}

function costPerDayCard(pg, byDay) {
  const days = fillDays(Array.isArray(byDay) ? byDay : []);
  if (days.length < 2) {
    return card(
      "Cost per day",
      null,
      days.length === 1
        ? h("p", null, `All recorded spend is from ${fmtDayLong(days[0].key)}: `, h("strong", null, fmtUsd(num(days[0].costUsd))), ". A daily chart appears from the second day on.")
        : emptyState("No daily spend yet", "Daily cost appears here once model calls are recorded."),
    );
  }
  const total = days.reduce((a, r) => a + num(r.costUsd), 0);
  const items = days.map((r) => {
    const u = usageOf(r.usage);
    return {
      value: num(r.costUsd),
      xLabel: fmtDay(r.key),
      aria: `${fmtDayLong(r.key)}: ${fmtUsd(num(r.costUsd))}, ${fmtInt(num(r.calls))} model calls`,
      tip: () => ({
        title: fmtDayLong(r.key),
        rows: [
          { value: fmtUsd(num(r.costUsd)), label: "cost", color: "var(--s1)" },
          { value: fmtInt(num(r.calls)), label: "model calls" },
          { value: fmtTok(promptTokens(u)), label: "tokens in" },
          { value: fmtTok(u.outputTokens), label: "tokens out" },
          { value: fmtPct(num(r.cacheHitRate)), label: "cache hit rate" },
        ],
      }),
    };
  });
  const chart = chartBox((w) => drawColumns(w, { items, fmtAxis: usdAxisFormatter, fmtValue: fmtUsd, ariaLabel: `Cost per day, ${days.length} days, ${fmtUsd(total)} total` }));
  const table = dataTable(
    [{ label: "Day" }, { label: "Cost", r: true }, { label: "Calls", r: true }, { label: "Tokens in", r: true }, { label: "Tokens out", r: true }, { label: "Cache hit", r: true }],
    [...days].reverse().map((r) => {
      const u = usageOf(r.usage);
      return [fmtDayLong(r.key), fmtUsd(num(r.costUsd)), fmtInt(num(r.calls)), fmtTok(promptTokens(u)), fmtTok(u.outputTokens), fmtPct(num(r.cacheHitRate))];
    }),
    { caption: "Cost per day" },
  );
  return vizCard(pg, { id: "cost-per-day", title: "Cost per day", sub: `USD · ${fmtUsd(total)} over ${days.length} days`, chart, table });
}

function budgetsCard(budgets) {
  const rows = Array.isArray(budgets) ? budgets : [];
  const order = { exceeded: 0, warn: 1, ok: 2 };
  const sorted = [...rows].sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || num(b.pct) - num(a.pct));
  return card(
    "Budgets",
    rows.length ? `${rows.filter((b) => b.state === "exceeded").length} exceeded · ${rows.filter((b) => b.state === "warn").length} warning` : null,
    rows.length ? budgetMeters(sorted) : emptyState("No budgets configured", "Set USD or token limits per run, trace, agent or globally to see live usage here."),
    h("div", { class: "card-foot" }, h("a", { href: "#/budgets" }, "All budgets →")),
  );
}

/** Spend per backend (model API vs vendor agent CLIs) — only when it says more than the model table. */
/** A run's cost, marked when an offline provider (echo, scripted) made all or part of it up: simulated, not spent. */
function runCost(r) {
  const cost = num(r.costUsd);
  const sim = num(r.simulatedCostUsd);
  if (!sim && !num(r.simulatedCalls)) return fmtUsd(cost);
  // By calls when recorded (a real call with no price costs $0), else by cost.
  const all = isNum(r.simulatedCalls) ? num(r.simulatedCalls) >= num(r.turns) : sim >= cost - 1e-9;
  return h(
    "span",
    { title: all ? "Simulated by an offline provider (--provider echo): nothing was spent" : `Includes ${fmtUsd(sim)} simulated by an offline provider: not spent` },
    fmtUsd(cost),
    h("span", { class: "muted" }, all ? " sim" : " ~sim"),
  );
}

/** An eval run's agent + judge cost, marked when an offline provider made all or part of it up. */
function evalCost(t) {
  const cost = num(t?.costUsd) + num(t?.judgeCostUsd);
  const sim = num(t?.simulatedCostUsd);
  if (!sim && !num(t?.simulatedCalls)) return fmtUsd(cost);
  const all = isNum(t?.calls) ? num(t?.simulatedCalls) >= num(t?.calls) : sim >= cost - 1e-9;
  return h(
    "span",
    { title: all ? "Simulated by an offline provider (--provider echo): nothing was spent" : `Includes ${fmtUsd(sim)} simulated by an offline provider: not spent` },
    fmtUsd(cost),
    h("span", { class: "muted" }, all ? " sim" : " ~sim"),
  );
}

function backendCard(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.key === "string") : [];
  const cli = list.some((r) => /CLI$|^Claude Code$|^offline \(simulated\)$/.test(r.key));
  if (list.length < 2 && !cli) return null;
  return breakdownCard("Cost by backend", list, "backend");
}

function breakdownCard(title, rows, kind) {
  const list = [...(Array.isArray(rows) ? rows : [])].sort((a, b) => num(b.costUsd) - num(a.costUsd));
  if (!list.length) return card(title, null, emptyState("Nothing recorded yet", null));
  const max = Math.max(...list.map((r) => num(r.costUsd)));
  const total = list.reduce((a, r) => a + num(r.costUsd), 0);
  const cols = [
    { label: kind === "model" ? "Model" : kind === "backend" ? "Backend" : "Agent" },
    { label: "Calls", r: true, cls: "hide-sm" },
    { label: "Tokens in / out", r: true, cls: "hide-sm" },
    { label: "Cache hit", r: true },
    ...(kind === "model" ? [{ label: "Avg latency", r: true, cls: "hide-sm" }] : []),
    { label: "Cost", r: true },
  ];
  const body = list.map((r) => {
    const u = usageOf(r.usage);
    const share = total > 0 ? num(r.costUsd) / total : 0;
    return [
      { v: kind === "model" ? h("span", { class: "mono" }, r.key) : h("strong", null, r.key), title: r.key },
      fmtInt(num(r.calls)),
      `${fmtTok(promptTokens(u))} / ${fmtTok(u.outputTokens)}`,
      { v: fmtPct(isNum(r.cacheHitRate) ? r.cacheHitRate : hitRate(u)), title: `saved ${fmtUsd(num(r.cacheSavingsUsd))} via cache reads` },
      ...(kind === "model" ? [fmtDur(num(r.avgLatencyMs))] : []),
      ibar(num(r.costUsd), max, fmtUsd(num(r.costUsd)), { title: `${fmtPct(share)} of spend` }),
    ];
  });
  return card(title, `${list.length} ${kind === "model" ? "models" : kind === "backend" ? "backends" : "agents"} · ${fmtUsd(total)}`, h("div", { class: "table-wrap" }, dataTable(cols, body, { caption: title })));
}

/** The newest entries: an agent run, or a workflow run that declares outputs with its steps as one (it opens its Final outputs). */
function recentEntries(runs, max = 10) {
  const out = [];
  const groups = new Map();
  for (const r of runs) {
    const fo = finalOutputsOf(r);
    if (!fo) {
      if (out.length < max) out.push({ run: r });
      continue;
    }
    const g = groups.get(r.traceId);
    if (g) g.runs.push(r);
    else if (out.length < max) {
      const entry = { traceId: r.traceId, outputs: fo, runs: [r] };
      groups.set(r.traceId, entry);
      out.push(entry);
    }
  }
  return out;
}

function recentWorkflowItem(g) {
  // The whole trace's totals when the server sent them (every step, and the runs they delegated to);
  // else what the list holds.
  const T = g.outputs.totals && typeof g.outputs.totals === "object" ? g.outputs.totals : null;
  const u = T ? usageOf(T.usage) : g.runs.reduce((a, r) => addUsage(a, usageOf(r.usage)), usageOf());
  const sum = (k) => (T ? num(T[k]) : g.runs.reduce((a, r) => a + num(r[k]), 0));
  const steps = T ? num(T.steps) : g.runs.length;
  const starts = (T ? [T.startedAt] : g.runs.map((r) => r.startedAt)).map((t) => parseTs(t)).filter(Boolean);
  const ends = (T ? [T.endedAt] : g.runs.map((r) => r.endedAt)).map((t) => parseTs(t)).filter(Boolean);
  const startedAt = starts.length ? new Date(Math.min(...starts)).toISOString() : undefined;
  const st = workflowStatus(g, [...g.runs].reverse());
  return h(
    "li",
    null,
    h(
      "a",
      { class: "run-item", href: outputsHref(g.traceId), title: `Open the final outputs of this ${g.outputs.workflow} run` },
      h("span", { class: "ri-main" }, h("span", { class: "ri-agent" }, h("span", { class: "tag" }, "workflow"), " ", g.outputs.workflow), h("span", { class: "ri-task" }, g.outputs.task)),
      h("span", { class: "ri-cost" }, runCost({ costUsd: sum("costUsd"), simulatedCostUsd: sum("simulatedCostUsd"), simulatedCalls: sum("simulatedCalls"), turns: sum("turns") })),
      h(
        "span",
        { class: "ri-meta" },
        chip(statusInfo(st.status), st.title),
        h("span", null, h("span", { class: "ri-fo" }, `Final outputs (${g.outputs.count}) →`), ` · ${plural(steps, "step")} · ${fmtTok(promptTokens(u) + u.outputTokens)} tokens${starts.length && ends.length ? ` · ${fmtDur(Math.max(0, Math.max(...ends) - Math.min(...starts)))}` : ""}`),
      ),
      startedAt ? h("span", { class: "ri-ago", title: fmtFull(startedAt) }, fmtAgo(startedAt)) : null,
    ),
  );
}

function recentRunsCard(allRuns) {
  const entries = recentEntries(allRuns);
  return card(
    "Recent runs",
    null,
    entries.length
      ? h(
          "ul",
          { class: "run-list" },
          entries.map((e) => {
            if (!e.run) return recentWorkflowItem(e);
            const r = e.run;
            const u = usageOf(r.usage);
            return h(
              "li",
              null,
              h(
                "a",
                { class: "run-item", href: traceHref(r.traceId, r.runId) },
                h("span", { class: "ri-main" }, h("span", { class: "ri-agent" }, r.parentRunId ? `↳ ${r.agent}` : r.agent), h("span", { class: "ri-task" }, r.task)),
                h("span", { class: "ri-cost" }, runCost(r)),
                h("span", { class: "ri-meta" }, chip(statusInfo(r.status)), h("span", null, `${r.model ?? ""} · ${fmtTok(promptTokens(u) + u.outputTokens)} tokens · ${fmtDur(r.durationMs)}`)),
                h("span", { class: "ri-ago", title: fmtFull(r.startedAt) }, fmtAgo(r.startedAt)),
              ),
            );
          }),
        )
      : emptyState("No runs yet", "Try", 'forge run "…"'),
    entries.length ? h("div", { class: "card-foot" }, h("a", { href: "#/runs" }, "All runs →")) : null,
  );
}

// ===========================================================================
// Control plane: start runs and workflows (POST, only with --allow-runs)
// ===========================================================================

/** [value, option label, one-line description] — mirrors CONTEXT_PRESETS in src/context/manager.ts. */
const CONTEXT_PRESETS = [
  ["off", "off", "context off: the full history is sent every turn"],
  ["light", "light", "light context: trims only clear waste (tool results over 8k tokens, duplicates)"],
  ["balanced", "balanced (default)", "balanced context: truncates tool results over 4k tokens, clears old ones past 100k"],
  ["aggressive", "aggressive", "aggressive context: 40k-token working set, summarizes older turns"],
];

/** Runs started from this tab (traceId → what was asked), so their trace page can say "starting". */
const launched = new Map();
const noticed = new Set();

/**
 * A run started from this tab finished while another page is open: a notice says so, with a link to its
 * final outputs (a workflow) or its trace. A workflow ends with workflow.end; an agent run with its root run.end.
 */
function finishedNotice(msg) {
  const traceId = typeof msg.traceId === "string" ? msg.traceId : "";
  const l = traceId ? launched.get(traceId) : undefined;
  if (!l || noticed.has(traceId)) return;
  const isWorkflow = typeof l.workflow === "string";
  if (isWorkflow ? msg.type !== "workflow.end" : msg.type !== "run.end" || msg.parentRunId) return;
  noticed.add(traceId);
  if (page?.traceId === traceId) return; // that page shows it already
  const ok = msg.status === "ok";
  const stopped = msg.status === "stopped" || msg.status === "aborted";
  const name = isWorkflow ? l.workflow : l.agent ?? "agent";
  const href = isWorkflow ? outputsHref(traceId) : traceHref(traceId);
  let box = document.querySelector(".notices");
  if (!box) {
    box = h("div", { class: "notices", role: "status", "aria-live": "polite" });
    document.body.append(box);
  }
  const close = h("button", { class: "notice-close", type: "button", "aria-label": "Dismiss" }, "×");
  const item = h(
    "div",
    { class: ["notice", ok ? "tone-good" : stopped ? "tone-neutral" : "tone-critical"] },
    h("span", { class: "chip-dot", "aria-hidden": "true" }, icon(ok ? "check" : stopped ? "pause" : "cross")),
    // A workflow that was stopped ends "stopped"; an agent run, "aborted".
    h("span", { class: "notice-text" }, h("strong", null, name), ok ? " finished" : msg.status === "stopped" || msg.status === "aborted" ? " stopped" : " ended with an error", l.task ? h("span", { class: "muted" }, ` · ${truncate(l.task, 60)}`) : null),
    // A workflow's link lands on its Final outputs card when it declares outputs (on the trace otherwise).
    h("a", { href, onclick: () => item.remove() }, "Open →"),
    close,
  );
  close.addEventListener("click", () => item.remove());
  box.append(item);
  setTimeout(() => item.remove(), 20_000);
}

function readOnlyNote() {
  return h("p", { class: "ro-note muted small" }, "Read-only dashboard — start with ", h("code", null, "forge dashboard --allow-runs"), " to launch runs here.");
}

function providerTag(provider) {
  if (!provider) return null;
  const label = `provider: ${provider}`;
  return provider === "unconfigured"
    ? chip({ tone: "warning", icon: "bang", label }, "No model provider is configured for new runs")
    : h("span", { class: "tag mono", title: "Model provider for runs started here" }, label);
}

/** Warn before a run is started that it cannot reach a model. */
/** Dashboard runs never prompt: an untrusted MCP config means MCP agents run without their tools. */
function mcpTrustWarning(mcp, agents) {
  if (!mcp || typeof mcp !== "object" || (mcp.trusted && !mcp.error)) return null;
  const users = agents.filter((a) => a.mcp === true || (Array.isArray(a.mcp) && a.mcp.length > 0)).map((a) => a.name);
  return h(
    "div",
    { class: "callout tone-warning" },
    h("span", { class: "chip-dot" }, icon("bang")),
    h(
      "div",
      null,
      h("strong", null, `MCP config ${String(mcp.file ?? "")} is not trusted`),
      h(
        "p",
        null,
        mcp.error ? `${mcp.error}. ` : "",
        users.length ? `${users.join(", ")} will run without MCP tools here. ` : "Its servers will not start for runs started here. ",
        "Review the commands, then run ",
        h("code", null, "forge mcp trust"),
        " in the workspace.",
      ),
    ),
  );
}

function providerWarning(provider) {
  if (provider !== "unconfigured") return null;
  return h(
    "div",
    { class: "callout tone-warning" },
    h("span", { class: "chip-dot" }, icon("bang")),
    h(
      "div",
      null,
      h("strong", null, "No model provider configured"),
      h("p", null, "Runs started here will fail without ANTHROPIC_API_KEY. Set it in the shell that starts the dashboard, or restart with ", h("code", null, "--provider echo"), " for an offline demo."),
    ),
  );
}

/** Inline result next to a submit button (a polite live region, empty when idle). */
function formMsg(id) {
  const el = h("span", { class: "form-msg", id, "aria-live": "polite" });
  return {
    el,
    clear() {
      el.className = "form-msg";
      el.replaceChildren();
    },
    error(text) {
      el.className = "form-msg tone-critical";
      el.replaceChildren(h("span", { class: "chip-dot", "aria-hidden": "true" }, icon("cross")), h("span", null, text));
    },
  };
}

/**
 * Submit handling shared by the run and workflow forms: validate the task,
 * disable the button while the POST is in flight, then open the new trace
 * (202) or show the server's message next to the button (400/403/429/…).
 */
function wireStartForm({ form, field, btn, msg, start, describe }) {
  const label = btn.textContent;
  let busy = false;
  field.addEventListener("input", () => {
    if (field.getAttribute("aria-invalid") === "true" && field.value.trim()) {
      field.removeAttribute("aria-invalid");
      msg.clear();
    }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const task = field.value.trim();
    if (!task) {
      field.setAttribute("aria-invalid", "true");
      msg.error("Enter a task first.");
      field.focus();
      return;
    }
    busy = true;
    btn.disabled = true;
    btn.textContent = "Starting…";
    msg.clear();
    try {
      const res = await start(task);
      if (!res || typeof res.traceId !== "string" || !res.traceId) throw new Error("The server did not return a trace id");
      launched.set(res.traceId, { task, ...describe() });
      location.hash = traceHref(res.traceId);
    } catch (err) {
      msg.error(startErrorText(err));
    } finally {
      busy = false;
      btn.disabled = false;
      btn.textContent = label;
      if (form.isConnected && (!document.activeElement || document.activeElement === document.body)) btn.focus();
    }
  });
}

/** "New run" card for the Runs page; mounted once, so a live refresh never eats a draft. */
function newRunPanel(route) {
  const el = h("div", { class: "newrun-slot" });
  const ctrl = new AbortController();
  const state = { want: route.query.get("new") ?? "", apply: null };
  const load = () => {
    getJson("/api/agents", ctrl.signal).then(
      (d) => {
        el.replaceChildren(buildNewRun(d, state));
        if (state.want) state.apply?.(state.want, true);
      },
      (err) => {
        if (err?.name === "AbortError") return;
        el.replaceChildren(
          h(
            "p",
            { class: "ro-note muted small" },
            `Couldn't load the agents for a new run (${err?.message ?? err}). `,
            h("button", { class: "btn", type: "button", onclick: load }, "Retry"),
          ),
        );
      },
    );
  };
  load();
  return {
    el,
    destroy: () => ctrl.abort(),
    /** `#/runs?new=<agent>`: preselect that agent and put the cursor in the task box. */
    preselect(name) {
      state.want = name;
      state.apply?.(name, true);
    },
  };
}

function buildNewRun(d, state) {
  if (!d?.runsEnabled) return readOnlyNote();
  const agents = (Array.isArray(d.agents) ? d.agents : []).filter((a) => a && typeof a.name === "string" && a.name);
  if (!agents.some((a) => a.name === "assistant")) agents.unshift({ name: "assistant" });
  const byName = new Map(agents.map((a) => [a.name, a]));
  const agentSel = h(
    "select",
    { class: "select", id: "nr-agent", name: "agent", "aria-describedby": "nr-hint" },
    agents.map((a) => h("option", { value: a.name, title: a.description }, a.name)),
  );
  agentSel.value = "assistant";
  const ctxSel = h(
    "select",
    { class: "select", id: "nr-context", name: "context", "aria-describedby": "nr-hint" },
    CONTEXT_PRESETS.map(([v, label, about]) => h("option", { value: v, title: about }, label)),
  );
  ctxSel.value = "balanced";
  const task = h("textarea", {
    class: "input textarea",
    id: "nr-task",
    name: "task",
    rows: 3,
    maxlength: 20000,
    placeholder: "What should the agent do? e.g. “Summarize what this repository does”",
    "aria-describedby": "nr-msg",
  });
  const agentAbout = h("span");
  const ctxAbout = h("span");
  const hint = h("p", { class: "nr-hint muted small", id: "nr-hint" }, agentAbout, ctxAbout);
  const paint = () => {
    const a = byName.get(agentSel.value);
    agentAbout.textContent = a?.description ? `${a.name}: ${a.description}` : `${agentSel.value}: no description`;
    ctxAbout.textContent = CONTEXT_PRESETS.find(([v]) => v === ctxSel.value)?.[2] ?? "";
  };
  agentSel.addEventListener("change", paint);
  ctxSel.addEventListener("change", paint);
  paint();
  const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Run");
  const msg = formMsg("nr-msg");
  const mac = /Mac|iPhone|iPad/.test(navigator.platform ?? "");
  const form = h(
    "form",
    { class: "nr-form", novalidate: true },
    h("div", { class: "field nr-task" }, h("label", { class: "field-label", for: "nr-task" }, "Task"), task),
    h("div", { class: "field nr-agent" }, h("label", { class: "field-label", for: "nr-agent" }, "Agent"), agentSel),
    h("div", { class: "field nr-ctx" }, h("label", { class: "field-label", for: "nr-context" }, "Context"), ctxSel),
    h("div", { class: "nr-actions" }, btn, msg.el, h("span", { class: "kbd-hint muted small" }, h("kbd", null, mac ? "⌘" : "Ctrl"), "+", h("kbd", null, "Enter"), " runs")),
    hint,
  );
  task.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  wireStartForm({
    form,
    field: task,
    btn,
    msg,
    start: (text) => postJson("/api/runs", { task: text, agent: agentSel.value, context: ctxSel.value }),
    describe: () => ({ agent: agentSel.value }),
  });
  state.apply = (name, focus) => {
    if (byName.has(name)) {
      agentSel.value = name;
      paint();
    }
    if (focus) task.focus();
  };
  return h(
    "section",
    { class: "card newrun", "aria-labelledby": "nr-title" },
    h(
      "div",
      { class: "card-head" },
      h("div", null, h("h2", { class: "card-title", id: "nr-title" }, "New run"), h("div", { class: "card-sub" }, "Runs in the background on this server; you'll follow it live on its trace.")),
      h("div", { class: "nr-meta" }, providerTag(d.provider), h("a", { href: "#/agents" }, "Agents & workflows →")),
    ),
    providerWarning(d.provider),
    form,
  );
}

// ===========================================================================
// Page: Runs
// ===========================================================================

function runsPage(route) {
  const st = { q: route.query.get("q") ?? "", agent: route.query.get("agent") ?? "", status: route.query.get("status") ?? "" };
  const search = h("input", {
    class: "input grow",
    type: "search",
    placeholder: "Filter by task, agent, model, status or id…",
    "aria-label": "Filter runs",
    value: st.q,
  });
  const agentSel = h("select", { class: "select", "aria-label": "Agent" });
  const statusSel = h("select", { class: "select", "aria-label": "Status" });
  const count = h("span", { class: "count muted", role: "status" });
  const syncUrl = () => {
    const p = new URLSearchParams();
    if (st.q) p.set("q", st.q);
    if (st.agent) p.set("agent", st.agent);
    if (st.status) p.set("status", st.status);
    const qs = p.toString();
    history.replaceState(null, "", `#/runs${qs ? `?${qs}` : ""}`);
  };
  let pgRef;
  const rerender = () => {
    syncUrl();
    pgRef?.render();
  };
  search.addEventListener("input", debounce(() => {
    st.q = search.value.trim();
    rerender();
  }, 120));
  agentSel.addEventListener("change", () => {
    st.agent = agentSel.value;
    rerender();
  });
  statusSel.addEventListener("change", () => {
    st.status = statusSel.value;
    rerender();
  });
  const panel = newRunPanel(route);
  return createPage({
    key: "runs",
    nav: "runs",
    title: "Runs",
    fetch: (signal) => getJson("/api/runs?limit=200", signal),
    controls: (pg) => {
      pgRef = pg;
      return [
        pageHead("Runs", "Newest first · sub-agent runs nested under the run that delegated them"),
        panel.el,
        h("div", { class: "filters" }, search, agentSel, statusSel, count),
      ];
    },
    render: (pg, data) => renderRuns(data, st, { agentSel, statusSel, count }),
    update(pg, r) {
      const want = r.query.get("new");
      if (want) panel.preselect(want);
      return true;
    },
    destroy: () => panel.destroy(),
  });
}

function fillSelect(sel, values, current, allLabel, labelOf = (v) => v) {
  const opts = [...values];
  if (current && !opts.includes(current)) opts.push(current);
  sel.replaceChildren(h("option", { value: "" }, allLabel), ...opts.map((v) => h("option", { value: v }, labelOf(v))));
  sel.value = current;
}

function renderRuns(data, st, ui) {
  const runs = (Array.isArray(data) ? data : []).filter((r) => r && r.runId);
  fillSelect(ui.agentSel, [...new Set(runs.map((r) => r.agent))].sort(), st.agent, "All agents");
  fillSelect(ui.statusSel, Object.keys(RUN_STATUS).filter((s) => s !== "running"), st.status, "All statuses", (s) => statusInfo(s).label);
  if (!runs.length) {
    ui.count.textContent = "";
    return h("section", { class: "card" }, emptyState("No runs yet", "Runs show up here as soon as an agent finishes. Try", 'forge run "…"'));
  }
  const q = st.q.toLowerCase();
  const hit = (values) => values.some((v) => String(v ?? "").toLowerCase().includes(q));
  // `named`: the filter text names the workflow run this run is a step of, which counts for its steps too.
  const matches = (r, named) =>
    (!st.agent || r.agent === st.agent) &&
    (!st.status || r.status === st.status) &&
    (!q || named || hit([r.task, r.agent, r.model, r.status, statusInfo(r.status).label, r.runId, r.traceId, r.error]));
  const rows = [];
  let shown = 0;
  const visit = (node, depth, named = false) => {
    const self = matches(node.run, named);
    const kids = [];
    for (const c of node.children) kids.push(...visit(c, depth + 1, named));
    if (!self && !kids.length) return [];
    if (self) shown++;
    return [runRow(node.run, depth, !self), ...kids];
  };
  // A workflow run that declares final outputs gets a row of its own, its steps under it in the order
  // they ran: the deliverables belong to the run, not to whichever step finished last.
  const top = [];
  const groups = new Map();
  for (const root of buildRunTree(runs, "desc")) {
    const fo = finalOutputsOf(root.run);
    if (!fo) {
      top.push(root);
      continue;
    }
    let g = groups.get(root.run.traceId);
    if (!g) {
      g = { traceId: root.run.traceId, outputs: fo, roots: [], runs: runs.filter((r) => r.traceId === root.run.traceId) };
      groups.set(g.traceId, g);
      top.push(g);
    }
    g.roots.unshift(root);
  }
  for (const node of top) {
    if (!node.outputs) {
      rows.push(...visit(node, 0));
      continue;
    }
    const named = Boolean(q) && hit(["workflow", node.outputs.workflow, node.outputs.task, node.traceId]);
    const kids = node.roots.flatMap((r) => visit(r, 1, named));
    // The workflow run is no agent and has no status of its own to filter by: only the text filter picks it.
    const self = !st.agent && !st.status && (!q || named);
    if (self || kids.length) rows.push(workflowRow(node, !self), ...kids);
  }
  ui.count.textContent = shown === runs.length ? `${runs.length} runs` : `${shown} of ${runs.length} runs match`;
  if (!rows.length) {
    return h("section", { class: "card" }, emptyState("No runs match these filters", "Clear the filter box or pick another agent or status."));
  }
  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      ["Status", "Agent", "Task", "Model", "Tokens in / out", "Cost", "Turns", "Duration", "Started"].map((l, i) =>
        h("th", { scope: "col", class: [["c-status", "c-agent", "c-task", "c-model", "c-tokens", "c-cost", "c-turns", "c-dur", "c-started"][i], i >= 4 && "r"] }, l),
      ),
    ),
  );
  return h("section", { class: "card" }, h("div", { class: "table-wrap" }, h("table", { class: "data runs-table" }, h("caption", { class: "sr-only" }, "Runs"), thead, h("tbody", null, rows))));
}

/** What GET /api/runs says about the final outputs of a run's workflow (absent for agent runs and older traces). */
function finalOutputsOf(run) {
  const fo = run?.finalOutputs;
  if (!fo || typeof fo !== "object" || typeof fo.workflow !== "string" || !fo.workflow || !(num(fo.count) > 0)) return null;
  return { workflow: fo.workflow, task: typeof fo.task === "string" ? fo.task : "", count: num(fo.count), ...(["ok", "error", "stopped"].includes(fo.status) ? { status: fo.status } : {}) };
}

/** A workflow run's status: how it ended when known (a render step can fail while every agent run is ok), else from its steps' runs. */
function workflowStatus(g, rootsInOrder) {
  const worst = rootsInOrder.find((r) => r.status !== "ok");
  if (g.outputs.status === "error") return { status: "error", title: worst ? `${worst.agent}: ${worst.error ?? statusInfo(worst.status).label}` : "A step failed (see the trace)" };
  if (g.outputs.status === "stopped") return { status: "stopped", title: "Stopped from the dashboard" };
  return { status: worst?.status ?? "ok", title: worst ? `${worst.agent}: ${worst.error ?? statusInfo(worst.status).label}` : undefined };
}

/** Where the Runs list's Final outputs links land: the card at the top of the trace, focused. */
const outputsHref = (traceId) => `#/trace/${encodeURIComponent(traceId ?? "")}?section=outputs`;

/** The row of one workflow run: totals over its steps, and its Final outputs one click away. */
function workflowRow(g, dim) {
  const { workflow, task, count } = g.outputs;
  const href = traceHref(g.traceId);
  const u = g.runs.reduce((a, r) => addUsage(a, usageOf(r.usage)), usageOf());
  const sum = (k) => g.runs.reduce((a, r) => a + num(r[k]), 0);
  const turns = sum("turns");
  const starts = g.runs.map((r) => parseTs(r.startedAt)).filter(Boolean);
  const ends = g.runs.map((r) => parseTs(r.endedAt)).filter(Boolean);
  const startedAt = starts.length ? new Date(Math.min(...starts)).toISOString() : undefined;
  const durationMs = starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : undefined;
  const models = [...new Set(g.runs.map((r) => r.model).filter(Boolean))];
  // How the run ended; while it goes on, the first step that did not end ok speaks for it (as on the trace page).
  const st = workflowStatus(g, g.roots.map((n) => n.run));
  const steps = plural(g.roots.length, "step");
  const modelText = models.length === 1 ? models[0] : models.length ? `${models.length} models` : "";
  const tr = h(
    "tr",
    { class: ["clickable", "wf-row", dim && "dim"], dataset: { depth: 0 } },
    h("td", { class: "c-status" }, chip(statusInfo(st.status), st.title)),
    h(
      "td",
      { class: "c-agent" },
      h("span", { class: "tag" }, "workflow"),
      " ",
      h("a", { class: "strong", href, title: `Open trace ${g.traceId}` }, workflow),
    ),
    h(
      "td",
      { class: "c-task" },
      h(
        "div",
        { class: "wf-task" },
        h(
          "a",
          { class: "fo-link", href: outputsHref(g.traceId), "aria-label": `Final outputs (${count}) of the ${workflow} run`, title: `Open the final outputs of this ${workflow} run` },
          "Final outputs",
          h("span", { class: "fo-count", "aria-hidden": "true" }, String(count)),
        ),
        h("span", { class: "clip", title: task }, task),
      ),
    ),
    h("td", { class: "c-model mono", title: models.join(", ") }, modelText),
    h("td", { class: "c-tokens r", title: `${fmtInt(promptTokens(u))} in (${fmtInt(u.cacheReadTokens)} cache read) · ${fmtInt(u.outputTokens)} out` }, `${fmtTok(promptTokens(u))} / ${fmtTok(u.outputTokens)}`),
    h("td", { class: "c-cost r" }, runCost({ costUsd: sum("costUsd"), simulatedCostUsd: sum("simulatedCostUsd"), simulatedCalls: sum("simulatedCalls"), turns })),
    h("td", { class: "c-turns r" }, fmtInt(turns)),
    h("td", { class: "c-dur r" }, durationMs === undefined ? "" : fmtDur(durationMs)),
    h("td", { class: "c-started r", title: startedAt ? fmtFull(startedAt) : "" }, startedAt ? fmtAgo(startedAt) : ""),
    h("td", { class: "c-meta" }, [steps, modelText, `${fmtTok(promptTokens(u) + u.outputTokens)} tok`, durationMs === undefined ? "" : fmtDur(durationMs), startedAt ? fmtAgo(startedAt) : ""].filter(Boolean).join(" · ")),
  );
  tr.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a, button, input, select, summary")) return;
    if (window.getSelection()?.toString()) return;
    location.hash = href;
  });
  return tr;
}

function runRow(run, depth, dim) {
  const href = traceHref(run.traceId, run.runId);
  const u = usageOf(run.usage);
  const tr = h(
    "tr",
    { class: ["clickable", dim && "dim"], dataset: { depth: Math.min(depth, 3) } },
    h("td", { class: "c-status" }, chip(statusInfo(run.status), run.error)),
    h(
      "td",
      { class: "c-agent" },
      depth ? h("span", { class: "tree", "aria-hidden": "true", style: { "--depth": depth } }, "↳") : null,
      h("a", { class: "strong", href, title: `Open trace ${run.traceId}` }, run.agent),
    ),
    h("td", { class: "c-task" }, h("span", { class: "clip", title: run.task }, run.task)),
    h("td", { class: "c-model mono" }, run.model),
    h("td", { class: "c-tokens r", title: `${fmtInt(promptTokens(u))} in (${fmtInt(u.cacheReadTokens)} cache read) · ${fmtInt(u.outputTokens)} out` }, `${fmtTok(promptTokens(u))} / ${fmtTok(u.outputTokens)}`),
    h("td", { class: "c-cost r" }, runCost(run)),
    h("td", { class: "c-turns r" }, fmtInt(num(run.turns))),
    h("td", { class: "c-dur r" }, fmtDur(run.durationMs)),
    h("td", { class: "c-started r", title: fmtFull(run.startedAt) }, fmtAgo(run.startedAt)),
    h("td", { class: "c-meta" }, [run.model, `${fmtTok(promptTokens(u) + u.outputTokens)} tok`, `${fmtInt(num(run.turns))} turns`, fmtDur(run.durationMs), fmtAgo(run.startedAt)].filter(Boolean).join(" · ")),
  );
  tr.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a, button, input, select, summary")) return;
    if (window.getSelection()?.toString()) return;
    location.hash = href;
  });
  return tr;
}

// ===========================================================================
// Page: Trace
// ===========================================================================

const EVENT_KIND = {
  "model.request": "model",
  "model.response": "model",
  "tool.call": "tool",
  "tool.result": "tool",
  "agent.delegate": "agent",
  "agent.handoff": "agent",
  "context.compact": "context",
  "skill.load": "skill",
  "memory.recall": "memory",
  "memory.write": "memory",
  "budget.warn": "budget",
  "budget.exceeded": "budget",
};
const EVENT_KINDS = [
  ["model", "Model calls", "var(--s1)"],
  ["tool", "Tool calls", "var(--s2)"],
  ["agent", "Delegation", "var(--ink-2)"],
  ["context", "Compaction", "var(--ink)"],
  ["skill", "Skills", "var(--axis)"],
  ["memory", "Memory", "var(--axis)"],
  ["budget", "Budget", "var(--axis)"],
  ["other", "Lifecycle & logs", "var(--axis)"],
];
const KIND_COLOR = Object.fromEntries(EVENT_KINDS.map(([k, , c]) => [k, c]));

const SEGMENT_ORDER_SYSTEM = ["base", "agent", "skills-index", "skills", "memory"];
const SEGMENT_ORDER_HISTORY = ["history:text", "history:thinking", "history:tool_use", "history:tool_result", "history:framing"];

/** Stack order follows prompt order: system blocks, tools, then conversation history. */
function segmentRank(key) {
  if (key.startsWith("system:")) {
    const i = SEGMENT_ORDER_SYSTEM.indexOf(key.slice(7));
    return 100 + (i >= 0 ? i : 50);
  }
  if (key === "tools") return 200;
  const j = SEGMENT_ORDER_HISTORY.indexOf(key);
  if (j >= 0) return 300 + j;
  return key.startsWith("history:") ? 350 : 900;
}

function tracePage(route) {
  const traceId = route.parts[1] ?? "";
  return createPage({
    key: `trace/${traceId}`,
    nav: "runs",
    title: `Trace ${shortId(traceId)}`,
    traceId,
    focusRun: route.query.get("run") ?? "",
    focusSection: route.query.get("section") ?? "",
    fetch: (signal) => getJson(`/api/traces/${encodeURIComponent(traceId)}`, signal),
    render: renderTrace,
    afterRender: (pg, first) => {
      if (!first) return;
      if (pg.focusSection === "outputs") requestAnimationFrame(() => scrollToOutputs(pg, false));
      else if (pg.focusRun) requestAnimationFrame(() => scrollToRun(pg, pg.focusRun, false));
    },
    update(pg, r) {
      const run = r.query.get("run");
      if (r.query.get("section") === "outputs") scrollToOutputs(pg, true);
      else if (run) scrollToRun(pg, run, true);
      return true;
    },
    destroy: (pg) => clearInterval(pg.tick),
  });
}

function prepareTrace(resp, traceId) {
  const events = (Array.isArray(resp?.events) ? resp.events : []).filter((e) => e && typeof e.type === "string");
  const runMap = new Map();
  for (const r of Array.isArray(resp?.runs) ? resp.runs : []) {
    if (r && r.runId) runMap.set(r.runId, { ...r, usage: usageOf(r.usage), costUsd: num(r.costUsd) });
  }
  // Runs that have events but no RunRow yet (still running): derive them from the stream.
  const synthetic = new Set();
  for (const e of events) {
    if (!e.runId) continue;
    let r = runMap.get(e.runId);
    if (!r) {
      r = {
        runId: e.runId,
        traceId: e.traceId ?? traceId,
        parentRunId: e.parentRunId,
        agent: e.agent ?? "agent",
        task: "",
        model: "",
        status: "running",
        usage: usageOf(),
        costUsd: 0,
        turns: 0,
        durationMs: 0,
        startedAt: e.ts,
        endedAt: e.ts,
      };
      runMap.set(e.runId, r);
      synthetic.add(e.runId);
    }
    if (!synthetic.has(e.runId)) continue;
    if (e.type === "run.start") {
      r.task = e.task ?? "";
      r.model = e.model ?? "";
    } else if (e.type === "model.response") {
      r.usage = addUsage(r.usage, usageOf(e.usage));
      r.costUsd += num(e.costUsd);
      r.turns = Math.max(r.turns, num(e.turn));
      r.model ||= e.model ?? "";
    } else if (e.type === "run.end") {
      Object.assign(r, { status: e.status, usage: usageOf(e.usage), costUsd: num(e.costUsd), turns: num(e.turns), output: e.output, error: e.error });
    }
    if (parseTs(e.ts) > parseTs(r.endedAt)) r.endedAt = e.ts;
    r.durationMs = Math.max(0, parseTs(r.endedAt) - parseTs(r.startedAt)) || 0;
  }

  // Pair requests with responses (by run + turn) and tool calls with results (by toolUseId).
  const items = new Map();
  const push = (rid, it) => {
    if (!items.has(rid)) items.set(rid, []);
    items.get(rid).push(it);
  };
  const models = new Map();
  const tools = new Map();
  for (const e of events) {
    const rid = e.runId ?? "";
    if (e.type === "model.request") {
      const it = { kind: "model", ts: e.ts, req: e, res: null };
      models.set(`${rid}:${e.turn}`, it);
      push(rid, it);
    } else if (e.type === "model.response") {
      const it = models.get(`${rid}:${e.turn}`);
      if (it && !it.res) it.res = e;
      else push(rid, { kind: "model", ts: e.ts, req: null, res: e });
    } else if (e.type === "tool.call") {
      const it = { kind: "tool", ts: e.ts, call: e, result: null };
      if (e.toolUseId) tools.set(e.toolUseId, it);
      push(rid, it);
    } else if (e.type === "tool.result") {
      const it = e.toolUseId ? tools.get(e.toolUseId) : null;
      if (it && !it.result) it.result = e;
      else push(rid, { kind: "tool", ts: e.ts, call: null, result: e });
    } else {
      push(rid, { kind: EVENT_KIND[e.type] ?? "other", ts: e.ts, ev: e });
    }
  }

  // Context-composition series per run; a compaction attaches to the next request.
  const reqsByRun = new Map();
  const segKeys = new Set();
  for (const [rid, list] of items) {
    let pending = null;
    const reqs = [];
    for (const it of list) {
      if (it.kind === "context") pending = it.ev;
      else if (it.kind === "model" && it.req) {
        const segments = it.req.segments && typeof it.req.segments === "object" ? it.req.segments : {};
        for (const k of Object.keys(segments)) segKeys.add(k);
        reqs.push({ turn: it.req.turn, segments, est: num(it.req.estInputTokens), res: it.res, compact: pending, ts: it.req.ts });
        pending = null;
      }
    }
    if (reqs.length) reqsByRun.set(rid, reqs);
  }
  const ordered = [...segKeys].sort((a, b) => segmentRank(a) - segmentRank(b) || a.localeCompare(b));
  const colorable = ordered.filter((k) => k !== "history:framing");
  const slots = colorable.slice(0, colorable.length > 8 ? 7 : 8);
  const folded = ordered.filter((k) => !slots.includes(k));
  const groups = slots.map((k, i) => ({ key: k, label: k, color: `var(--s${i + 1})`, keys: [k] }));
  if (folded.length) groups.push({ key: "other", label: folded.length === 1 ? folded[0] : `other (${folded.length})`, color: "var(--other)", keys: folded });

  const runs = [...runMap.values()];
  const rows = flattenTree(buildRunTree(runs, "asc"));
  const childrenOf = new Map();
  for (const r of runs) if (r.parentRunId && runMap.has(r.parentRunId)) childrenOf.set(r.parentRunId, [...(childrenOf.get(r.parentRunId) ?? []), r]);
  for (const list of childrenOf.values()) list.sort((a, b) => (parseTs(a.startedAt) || 0) - (parseTs(b.startedAt) || 0));

  const times = [...runs.flatMap((r) => [parseTs(r.startedAt), parseTs(r.endedAt)]), ...events.map((e) => parseTs(e.ts))].filter(Number.isFinite);
  const t0 = times.length ? Math.min(...times) : Date.now();
  const t1 = times.length ? Math.max(...times) : t0;
  // A run without run.end is still open (e.g. a parent waiting on its sub-agent): its span reaches the latest event.
  for (const id of synthetic) {
    const r = runMap.get(id);
    if (r?.status !== "running" || !(parseTs(r.endedAt) < t1)) continue;
    r.endedAt = new Date(t1).toISOString();
    r.durationMs = Math.max(0, t1 - parseTs(r.startedAt)) || 0;
  }
  return { traceId: resp?.traceId ?? traceId, events, runs, runMap, rows, items, reqsByRun, groups, childrenOf, t0, t1, synthetic };
}

function renderTrace(pg, resp) {
  clearInterval(pg.tick);
  const T = prepareTrace(resp, pg.traceId);
  pg.T = T;
  const crumbs = h("div", { class: "crumbs" }, h("a", { href: "#/runs" }, "Runs"), " / ", h("span", { class: "mono" }, T.traceId));
  if (!T.runs.length && !T.events.length) {
    const l = launched.get(T.traceId);
    if (l) {
      return h(
        "section",
        { class: "card" },
        crumbs,
        h("h1", { class: "trace-title", title: l.task }, l.task),
        h("div", { class: "trace-chips" }, chip(statusInfo("running")), h("span", { class: "muted" }, l.workflow ? `workflow ${l.workflow}` : l.agent)),
        h("div", { class: "loading starting", role: "status" }, "Starting — events appear here as the run makes progress."),
      );
    }
    return h("section", { class: "card" }, crumbs, emptyState("No events recorded for this trace yet", "Events appear here as the run emits them; this page refreshes live."));
  }
  const roots = T.rows.filter((r) => r.depth === 0).map((r) => r.run);
  const lead = roots[0];
  const total = T.runs.reduce((a, r) => addUsage(a, r.usage), usageOf());
  const cost = T.runs.reduce((a, r) => a + num(r.costUsd), 0);
  const modelCalls = T.events.filter((e) => e.type === "model.response").length || T.runs.reduce((a, r) => a + num(r.turns), 0);
  const toolCalls = T.events.filter((e) => e.type === "tool.call").length;
  const rootAgents = [...new Set(roots.map((r) => r.agent))];
  const childAgents = [...new Set(T.rows.filter((r) => r.depth > 0).map((r) => r.run.agent))];
  const running = T.runs.some((r) => r.status === "running");
  // Prefer the in-progress state for the headline while anything still runs.
  const worst = (running ? roots.find((r) => r.status === "running") : null) ?? roots.find((r) => r.status !== "ok") ?? lead;
  const wfStart = T.events.find((e) => e.type === "workflow.start");
  const workflow = wfStart?.workflow ?? T.events.find((e) => e.type === "workflow.node" && e.workflow)?.workflow;
  const wfEnd = T.events.find((e) => e.type === "workflow.end");
  const stoppedRun = wfEnd?.status === "stopped";
  // A workflow trace is titled by the task the user gave, not the first node's rendered prompt.
  const title = (typeof wfStart?.task === "string" && wfStart.task) || lead?.task || `Trace ${T.traceId}`;
  // While in progress the last event can be seconds old (a model call in flight): tick the clock.
  // A run whose process died never logs run.end; after a long silence, stop pretending it is live.
  const quietMs = Date.now() - T.t1;
  const stale = running && quietMs > 15 * 60_000;
  const ticking = running && !stale;
  const span = () => (ticking ? Math.max(T.t1, Date.now()) : T.t1) - T.t0;
  const durStat = stat(ticking ? "Elapsed" : "Duration", fmtDur(span()), ticking ? "Time since the first event; ticks until the run ends" : undefined);
  if (ticking) {
    const v = durStat.querySelector(".stat-v");
    pg.tick = setInterval(() => {
      if (v.isConnected) v.textContent = fmtDur(span());
    }, 1000);
  }

  const head = h(
    "section",
    { class: "card" },
    crumbs,
    h("h1", { class: "trace-title", title }, title),
    h(
      "div",
      { class: "trace-chips" },
      stoppedRun
        ? chip(statusInfo("stopped"), "Stopped from the dashboard: steps not started did not run")
        : wfEnd?.status === "error" && worst?.status === "ok"
          ? // Every agent run was ok, but a step without one (render, attach) failed: the run did not.
            chip(statusInfo("error"), T.events.filter((e) => e.type === "workflow.node" && e.status === "error").map((e) => `${e.node}: ${e.detail ?? "failed"}`).join("; ") || "A step failed")
          : worst
            ? chip(statusInfo(worst.status), worst.error)
            : null,
      workflow ? h("span", { class: "tag mono", title: "Started by a workflow" }, `workflow: ${workflow}`) : null,
      rerunTag(wfStart, T.traceId),
      givenTag(wfStart),
      h("span", { class: "muted" }, `${rootAgents.join(", ")}${childAgents.length ? ` → ${childAgents.join(", ")}` : ""}`),
      running
        ? h("span", { class: "muted small" }, stale ? `No events for ${fmtDur(quietMs)}: the run may have stopped without finishing` : "In progress — updates live as events arrive")
        : null,
      resp?.stoppable || resp?.stopping ? stopRunButton(pg, T.traceId, Boolean(resp?.stopping)) : null,
    ),
    h(
      "div",
      { class: "stats" },
      stat("Cost", runCost({ costUsd: cost, simulatedCostUsd: T.runs.reduce((a, r) => a + num(r.simulatedCostUsd), 0), simulatedCalls: T.runs.reduce((a, r) => a + num(r.simulatedCalls), 0), turns: T.runs.reduce((a, r) => a + num(r.turns), 0) })),
      stat("Tokens in / out", `${fmtTok(promptTokens(total))} / ${fmtTok(total.outputTokens)}`, `${fmtInt(promptTokens(total))} in · ${fmtInt(total.outputTokens)} out`),
      stat("Cache hit", fmtPct(hitRate(total)), `${fmtInt(total.cacheReadTokens)} tokens read from cache`),
      stat("Model calls", fmtInt(modelCalls)),
      stat("Tool calls", fmtInt(toolCalls)),
      stat("Runs", fmtInt(T.runs.length)),
      durStat,
      stat("Started", fmtDateTime(new Date(T.t0).toISOString()), fmtFull(new Date(T.t0).toISOString())),
    ),
  );

  const sections = h("div", { class: "sections" });
  pg.state.hiddenKinds ??= new Set();
  for (const k of pg.state.hiddenKinds) sections.classList.add(`hide-${k}`);
  for (const { run, depth } of T.rows) sections.append(runSection(pg, T, run, depth));
  const orphan = T.items.get("");
  if (orphan?.length) sections.append(h("section", { class: "card" }, h("h3", { class: "run-sec-title" }, "Trace-level events"), eventList(pg, T, orphan)));

  const failedSteps = workflow && !running ? T.events.filter((e) => e.type === "workflow.node" && e.status === "error" && typeof e.node === "string") : [];
  const resume = (failedSteps.length || stoppedRun) && !running && typeof wfStart?.task === "string" && wfStart.task ? workflowResumeCallout(workflow, wfStart.task, failedSteps, stoppedRun, resp?.runsEnabled === true) : null;
  // The results the workflow is for, first: a run that never logged its end is over once it has been quiet a long time.
  const ended = T.events.some((e) => e.type === "workflow.end") || stale || (!running && quietMs > 15 * 60_000);
  const outputs = wfStart ? finalOutputsCard(pg, T, workflowOutputs(T, wfStart, ended)) : null;
  return [head, resume, outputs, waterfallCard(pg, T), compositionCard(pg, T), eventFilters(pg, T, sections), sections].filter(Boolean);
}

/** Stop a run this dashboard started: that run only; it winds down and its trace says "stopped". */
function stopRunButton(pg, traceId, stopping) {
  if (!forgeToken()) return null;
  const busy = stopping || pg.stopRequested === traceId;
  const btn = h("button", { class: "btn btn-stop", type: "button", disabled: busy, title: "Stop this run only: steps that finished stay saved, and Retry unfinished steps goes on from there" }, busy ? "Stopping…" : "Stop run");
  const msg = formMsg(`stop-${traceId}`);
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "Stopping…";
    pg.stopRequested = traceId;
    try {
      await postJson(`/api/traces/${encodeURIComponent(traceId)}/stop`, {});
    } catch (err) {
      pg.stopRequested = undefined;
      btn.disabled = false;
      btn.textContent = "Stop run";
      msg.error(startErrorText(err));
    }
  });
  return h("span", { class: "stop-run" }, btn, msg.el);
}

/** A workflow run that failed or was stopped part-way: finished steps are saved, so offer to run only the rest. */
function workflowResumeCallout(workflow, task, failedSteps, stopped = false, canRun = true) {
  if (stopped) {
    return h(
      "div",
      { class: ["callout", "tone-neutral"] },
      h("span", { class: "chip-dot" }, icon("pause")),
      h(
        "div",
        null,
        h("strong", null, "Run stopped"),
        h("p", null, "Steps that finished are saved and reused: a resumed run does only what did not finish, and does not pay for the rest again."),
        resumeAction(workflow, task, undefined, canRun),
      ),
    );
  }
  const names = [...new Set(failedSteps.map((e) => e.node))];
  const transient = failedSteps.some((e) => e.errorCode === "backend_transient");
  return h(
    "div",
    { class: ["callout", transient ? "tone-warning" : "tone-critical"] },
    h("span", { class: "chip-dot" }, icon(transient ? "bang" : "cross")),
    h(
      "div",
      null,
      h("strong", null, `${names.length === 1 ? "Step" : "Steps"} ${names.join(", ")} failed${transient ? " with a temporary error on the model API's side" : ""}`),
      h(
        "p",
        null,
        transient ? "Running it again usually works. " : "",
        "Steps that finished are saved and reused: a resumed run does only what did not finish, and does not pay for the rest again.",
      ),
      resumeAction(workflow, task, undefined, canRun),
    ),
  );
}

/** "Retry unfinished steps" for a saved workflow run (with --allow-runs), or the CLI command that does the same. */
function resumeAction(workflow, task, label = "Retry unfinished steps", canRun = true) {
  if (!canRun || !forgeToken()) {
    return h("p", { class: "muted small" }, "From a terminal, with the same task: ", h("code", null, `forge workflow run ${workflow} "…" --resume`), " (or start the dashboard with ", h("code", null, "--allow-runs"), ").");
  }
  const btn = h("button", { class: "btn btn-primary", type: "button" }, label);
  const msg = formMsg(`wf-resume-${workflow}-${Math.random().toString(36).slice(2, 8)}`);
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "Starting…";
    msg.clear();
    try {
      const res = await postJson(`/api/workflows/${encodeURIComponent(workflow)}/runs`, { task, resume: true });
      if (!res || typeof res.traceId !== "string" || !res.traceId) throw new Error("The server did not return a trace id");
      launched.set(res.traceId, { task, workflow });
      location.hash = traceHref(res.traceId);
    } catch (err) {
      msg.error(startErrorText(err));
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });
  return h("div", { class: "flow-run" }, btn, msg.el);
}

// ---------------------------------------------------------------- final outputs

/** How a declared output stands (a final one needs no chip). */
const OUTPUT_STATE = {
  partial: { tone: "warning", icon: "bang", label: "Partial" },
  missing: { tone: "critical", icon: "cross", label: "Not produced" },
  pending: { tone: "info", icon: "dot", label: "Pending" },
};

/**
 * The declared outputs of a workflow trace, in the order declared (never the order steps finished),
 * by the rules the server uses (resolveOutputs): a step that did not succeed is stood in for by its
 * fallbacks' results, marked partial; one skipped because its condition was false is left out.
 * While the run goes on, a step not done yet is pending.
 */
function workflowOutputs(T, wfStart, ended) {
  const decl = (Array.isArray(wfStart?.outputs) ? wfStart.outputs : []).filter((o) => o && typeof o.node === "string");
  if (!decl.length) return [];
  const last = new Map();
  for (const e of T.events) if (e.type === "workflow.node" && typeof e.node === "string" && e.workflow === wfStart.workflow) last.set(e.node, e);
  const runEnds = new Map(T.events.filter((e) => e.type === "run.end" && e.runId).map((e) => [e.runId, e]));
  const textOf = (e) => {
    const full = e.nodeRunId ? runEnds.get(e.nodeRunId)?.output : undefined;
    if (typeof e.output === "string" && !(e.outputTruncated && typeof full === "string")) return e.output;
    return typeof full === "string" ? full : "";
  };
  const images = (e) => (Array.isArray(e?.artifacts) ? e.artifacts.filter((a) => a && typeof a.path === "string" && (a.mime === "image/svg+xml" || a.mime === "image/png")) : []);
  // Files an attach step could not take in: shown with the rest, by name and reason.
  const unattached = (e) => (Array.isArray(e?.unattached) ? e.unattached.filter((u) => u && typeof u.file === "string").map((u) => ({ file: u.file, reason: String(u.reason ?? "") })) : []);
  const typeOf = (o) => (o.type === "image" ? "image" : "text");
  const declared = new Set(decl.map((o) => `${typeOf(o)}:${o.node}`));
  const out = [];
  for (const o of decl) {
    const type = typeOf(o);
    const base = { node: o.node, label: typeof o.label === "string" ? o.label : "", type };
    const e = last.get(o.node);
    if (e?.status === "skipped" && e.detail === "condition false") continue;
    if (e?.status === "ok") {
      if (type === "text") out.push({ ...base, state: "final", from: o.node, ev: e, text: textOf(e) });
      else if (images(e).length) out.push({ ...base, state: "final", from: o.node, ev: e, artifacts: images(e), unattached: unattached(e) });
      else out.push({ ...base, state: "missing", ev: e, reason: `${o.node} finished without saving an image`, unattached: unattached(e) });
      continue;
    }
    if (e?.status !== "error" && e?.status !== "skipped" && !ended) {
      out.push({ ...base, state: "pending", reason: e?.status === "start" ? `${o.node} is running` : `Waiting for ${o.node}` });
      continue;
    }
    const reason = !e
      ? `${o.node} did not run`
      : e.status === "error" && e.errorCode === "aborted"
        ? `${o.node} was stopped before it finished`
        : e.status === "error"
          ? `${o.node} failed${e.detail ? `: ${e.detail}` : ""}`
        : e.status === "skipped"
          ? `${o.node} was skipped: ${e.detail || "dependency did not succeed"}`
          : `${o.node} did not finish`;
    let stoodIn = false;
    for (const f of Array.isArray(o.fallback) ? o.fallback : []) {
      const fe = last.get(f);
      if (fe?.status !== "ok") continue;
      const imgs = type === "image" ? images(fe) : [];
      if (declared.has(`${imgs.length ? "image" : "text"}:${f}`)) continue;
      out.push(
        imgs.length
          ? { ...base, type: "image", state: "partial", from: f, ev: fe, artifacts: imgs, unattached: unattached(fe), reason }
          : { ...base, type: "text", state: "partial", from: f, ev: fe, text: textOf(fe), reason },
      );
      stoodIn = true;
    }
    if (!stoodIn) out.push({ ...base, state: "missing", ev: e, reason });
  }
  return out;
}

function finalOutputsCard(pg, T, entries) {
  if (!entries.length) return null;
  const incomplete = entries.some((x) => x.state === "partial" || x.state === "missing");
  return h(
    "section",
    { class: "card fo", "aria-labelledby": "fo-title" },
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        null,
        h("h2", { class: "card-title", id: "fo-title" }, "Final outputs"),
        h("div", { class: "card-sub" }, incomplete ? "Not every step finished: what is shown instead is marked partial" : "What this workflow is for, in the order it declares them"),
      ),
      h("div", { class: "fo-head-actions" }, compareControl(T, T.events.find((e) => e.type === "workflow.start")), downloadAllButton(T, entries, T.events.find((e) => e.type === "workflow.start"))),
    ),
    h("div", { class: "fo-list" }, entries.map((x, i) => outputItem(pg, T, x, i))),
  );
}

/** The type tag of an output entry: what it holds. */
function outputKind(x) {
  const a = x.artifacts ?? [];
  if (a.length) return a.every((i) => i.mime === "image/png") ? "PNG" : a.every((i) => i.mime === "image/svg+xml") ? "SVG" : "Images";
  return x.type === "image" ? "Image" : "Text";
}

/**
 * "Run <step> again…" next to an output whose step was an agent run of this finished trace: opens that
 * step's re-run control (under its run's header) with the focus in its note field.
 */
function redoLink(pg, T, node) {
  if (!T.events.some((e) => e.type === "workflow.end")) return null;
  const ev = [...T.events].reverse().find((e) => e.type === "workflow.node" && e.node === node && e.status !== "start" && e.nodeRunId && T.runMap.has(e.nodeRunId));
  if (!ev) return null;
  return h(
    "button",
    {
      class: "fo-redo",
      type: "button",
      onclick: () => {
        const d = document.getElementById(`run-${ev.nodeRunId}`)?.querySelector("details.rerun");
        if (!d) return;
        d.open = true;
        pg.state.open ??= new Set();
        pg.state.open.add(`rerun:${ev.nodeRunId}`);
        d.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
        (d.querySelector("textarea") ?? d.querySelector("summary"))?.focus({ preventScroll: true });
      },
    },
    `Run ${node} again…`,
  );
}

function outputItem(pg, T, x, i) {
  const title = x.label || x.node;
  const shown = x.state === "final" || x.state === "partial";
  const actions = [];
  // Several images: each gets its own download buttons, under it; one image: in the header.
  const several = (x.artifacts?.length ?? 0) > 1;
  if (shown && x.text !== undefined) {
    actions.push(copyButton(() => x.text, "Copy text"));
    // The post as numbered image cards, on the Covers & cards page (nothing is run or saved).
    // The declared output's step: in a workflow, cards drawn from it (a stand-in's text now, its own later).
    // A stand-in names the step it came from: an output with several stand-ins has an entry for each.
    const fromStep = x.state === "partial" && x.from ? `&from=${encodeURIComponent(x.from)}` : "";
    if (x.text.trim()) actions.push(h("a", { class: "btn", href: `#/render?trace=${encodeURIComponent(T.traceId)}&node=${encodeURIComponent(x.node)}${fromStep}`, title: "Open this text on the Covers & cards page" }, "Make cards"));
  }
  if (shown && !several) for (const a of x.artifacts ?? []) actions.push(...imageActions(a));
  const note =
    x.state === "partial"
      ? h("p", { class: "fo-note" }, `${x.reason}. This is ${x.from}'s result, not the final version.`)
      : x.reason
        ? h("p", { class: ["fo-note", x.state === "pending" ? "muted" : ""] }, x.reason)
        : null;
  return h(
    "article",
    { class: ["fo-item", `fo-${x.state}`], id: `fo-${i}`, "aria-label": `${title}${x.state === "final" ? "" : ` (${OUTPUT_STATE[x.state]?.label ?? x.state})`}` },
    h(
      "header",
      { class: "fo-head" },
      h("h3", { class: "fo-title" }, title),
      h("span", { class: "tag" }, outputKind(x)),
      OUTPUT_STATE[x.state] ? chip(OUTPUT_STATE[x.state]) : null,
      x.from ? h("span", { class: "fo-from" }, x.state === "partial" ? "stand-in from " : "from ", nodeLink(pg, T, x.from, x.ev)) : x.ev ? h("span", { class: "fo-from" }, "step ", nodeLink(pg, T, x.node, x.ev)) : null,
      x.ev?.detail === "edited by hand" ? h("span", { class: "tag", title: "This text was written by hand in a re-run, not by the step" }, "edited by hand") : null,
      redoLink(pg, T, x.node),
      actions.length ? h("span", { class: "fo-actions" }, actions) : null,
    ),
    note,
    shown ? (x.artifacts?.length ? h("div", { class: "fo-images" }, x.artifacts.map((a) => imagePreview(a, title, several))) : outputText(pg, `${x.node}:${x.from}`, x.text ?? "")) : null,
    shown && x.text !== undefined && !x.artifacts?.length ? editControl(pg, T, x) : null,
    x.unattached?.length
      ? h(
          "ul",
          { class: "fo-unattached", "aria-label": `Files not attached to ${title}` },
          x.unattached.map((u) => h("li", null, chip({ tone: "warning", icon: "bang", label: "Not attached" }), h("code", null, u.file), h("span", { class: "muted" }, ` — ${u.reason}`))),
        )
      : null,
  );
}

/** Link to the step that made an output: its run section, or (a step without a run in this trace) its event. */
function nodeLink(pg, T, node, ev) {
  const runId = ev?.nodeRunId;
  if (runId && T.runMap.has(runId)) return runLink(pg, runId, node);
  return h(
    "a",
    {
      class: "jump",
      href: "#",
      onclick: (e) => {
        e.preventDefault();
        const el = document.getElementById(`wf-node-${node}`);
        if (!el) return;
        el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
        el.classList.remove("flash");
        void el.offsetWidth;
        el.classList.add("flash");
      },
    },
    node,
  );
}

/** A text output, open; a long one is clamped until "Show all" (which survives live re-renders). */
function outputText(pg, key, text) {
  const long = text.length > 2400 || text.split("\n").length > 40;
  pg.state.foOpen ??= new Set();
  const open = !long || pg.state.foOpen.has(key);
  const body = h("div", { class: ["fo-text", open ? "" : "fo-clamped"] }, text || h("span", { class: "muted" }, "(empty)"));
  if (!long) return body;
  const more = `Show all (${fmtInt(text.length)} chars)`;
  const btn = h("button", { class: "btn fo-more", type: "button", "aria-expanded": String(open) }, open ? "Show less" : more);
  btn.addEventListener("click", () => {
    const clamp = !body.classList.contains("fo-clamped");
    body.classList.toggle("fo-clamped", clamp);
    if (clamp) pg.state.foOpen.delete(key);
    else pg.state.foOpen.add(key);
    btn.setAttribute("aria-expanded", String(!clamp));
    btn.textContent = clamp ? more : "Show less";
  });
  return h("div", null, body, btn);
}

const artifactUrl = (a, download) => `/api/artifacts/${a.path.split("/").map(encodeURIComponent).join("/")}${download ? "?download" : ""}`;

function fmtSize(bytes) {
  const b = num(bytes);
  return b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`;
}

function imagePreview(a, title, withActions = false) {
  const name = a.path.split("/").pop();
  const img = h("img", { src: artifactUrl(a), alt: `${title} (${name})`, loading: "lazy", decoding: "async", ...(a.width && a.height ? { width: a.width, height: a.height } : {}) });
  img.addEventListener("error", () => img.replaceWith(h("p", { class: "fo-gone muted small" }, "This file is not on disk any more (forge prune removes the files of old traces).")), { once: true });
  const meta = [name, a.width && a.height ? `${a.width}×${a.height}` : null, a.bytes ? fmtSize(a.bytes) : null].filter(Boolean).join(" · ");
  return h("figure", { class: "fo-figure" }, img, h("figcaption", { class: "muted small" }, meta), withActions ? h("div", { class: "fo-actions fo-fig-actions" }, imageActions(a)) : null);
}

/** Download buttons for an image: a PNG as it is; an SVG as SVG, or as a PNG the browser draws at the image's size. */
function imageActions(a) {
  const name = a.path.split("/").pop();
  const kind = a.mime === "image/png" ? "PNG" : "SVG";
  const file = h("a", { class: "btn", href: artifactUrl(a, true), download: name, "aria-label": `Download ${name} as ${kind}` }, `Download ${kind}`);
  if (a.mime === "image/png") return [file];
  const msg = formMsg(`fo-png-${name}-${Math.random().toString(36).slice(2, 8)}`);
  const png = h("button", { class: "btn", type: "button", title: "Drawn by your browser at the image's size, with your system's fonts", "aria-label": `Download ${name} as PNG` }, "Download PNG");
  png.addEventListener("click", async () => {
    if (png.disabled) return;
    png.disabled = true;
    msg.clear();
    try {
      await downloadPng(artifactUrl(a), name.replace(/\.svg$/i, ".png"), num(a.width), num(a.height));
    } catch (err) {
      msg.error(`Could not make a PNG: ${err?.message ?? err}`);
    } finally {
      png.disabled = false;
    }
  });
  return [png, file, msg.el];
}

/** An SVG drawn at its size on a canvas, as a PNG. */
async function pngBlob(url, width, height) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const w = width || img.naturalWidth || 1080;
  const ht = height || img.naturalHeight || Math.round((w * 4) / 3);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = ht;
  canvas.getContext("2d").drawImage(img, 0, 0, w, ht);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("the browser could not encode it"))), "image/png"));
}

function saveBlob(blob, name) {
  const href = URL.createObjectURL(blob);
  const link = h("a", { href, download: name, class: "sr-only" });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 30_000);
}

/** Draw an SVG at its size on a canvas and save it as a PNG. */
async function downloadPng(url, name, width, height) {
  saveBlob(await pngBlob(url, width, height), name);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A .zip of `{ name, data }` files, stored as they are (images are compressed already), names in UTF-8. */
function zipBlob(files, date = new Date()) {
  const enc = new TextEncoder();
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;
    const local = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [10, time, 2], [12, day, 2], [14, crc, 4], [18, size, 4], [22, size, 4], [26, name.length, 2]].forEach(([at, v, n]) => (n === 4 ? local.setUint32(at, v, true) : local.setUint16(at, v, true)));
    parts.push(new Uint8Array(local.buffer), name, f.data);
    const entry = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [12, time, 2], [14, day, 2], [16, crc, 4], [20, size, 4], [24, size, 4], [28, name.length, 2], [42, offset, 4]].forEach(([at, v, n]) => (n === 4 ? entry.setUint32(at, v, true) : entry.setUint16(at, v, true)));
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + size;
  }
  const size = central.reduce((a, p) => a + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, offset, 4]].forEach(([at, v, n]) => (n === 4 ? end.setUint32(at, v, true) : end.setUint16(at, v, true)));
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

/**
 * A file name from a label or a file's name: path and control characters out, the rest (CJK included)
 * kept; a long one is cut in its stem by whole characters (80, and 200 UTF-8 bytes), so its extension
 * stays and the unzipped name fits every file system. As `forge trace --save` names them.
 */
function fileSafe(s) {
  const clean = String(s).replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(clean)?.[0] ?? "";
  const enc = new TextEncoder();
  let stem = "";
  let bytes = enc.encode(ext).length;
  let chars = 0;
  for (const ch of clean.slice(0, clean.length - ext.length)) {
    const b = enc.encode(ch).length;
    if (chars + 1 > 80 || bytes + b > 200) break;
    stem += ch;
    bytes += b;
    chars++;
  }
  stem = stem.trim();
  return stem && stem !== "." && stem !== ".." ? `${stem}${ext}` : `output${ext}`;
}

/**
 * Everything the Final outputs card shows, in one .zip: each text as a .txt, each image as it is (and an
 * SVG also as the PNG "Download PNG" draws), plus outputs.txt saying what each file is and what is missing.
 */
function downloadAllButton(T, entries, wfStart) {
  const shown = entries.filter((x) => x.state === "final" || x.state === "partial");
  if (!shown.length) return null;
  const workflow = typeof wfStart?.workflow === "string" ? wfStart.workflow : "workflow";
  const folder = `${fileSafe(workflow)}-${T.traceId.slice(-6)}`;
  const btn = h("button", { class: "btn", type: "button", title: "The texts, the images and PNGs of the SVGs, with a list of what is what" }, "Download all (.zip)");
  const msg = formMsg(`fo-zip-${T.traceId}`);
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "Preparing…";
    msg.clear();
    try {
      const enc = new TextEncoder();
      const files = [];
      const used = new Set();
      const add = (name, data) => {
        let n = name;
        for (let i = 2; used.has(n.toLowerCase()); i++) n = name.replace(/(\.[^.]+)?$/, ` (${i})$1`);
        used.add(n.toLowerCase());
        files.push({ name: `${folder}/${n}`, data });
        return n;
      };
      const lines = [typeof wfStart?.task === "string" ? wfStart.task : "", `${workflow} · ${T.traceId} · ${new Date(T.t0).toISOString().slice(0, 16).replace("T", " ")}`, ""];
      for (const [i, x] of entries.entries()) {
        const no = String(i + 1).padStart(2, "0");
        const title = x.label || x.node;
        const state = x.state === "partial" ? `partial — stand-in from ${x.from}: ${x.reason}` : x.state === "final" ? `final (from ${x.from})` : `${OUTPUT_STATE[x.state]?.label ?? x.state}${x.reason ? `: ${x.reason}` : ""}`;
        const names = [];
        if ((x.state === "final" || x.state === "partial") && x.text !== undefined && !(x.artifacts?.length)) names.push(add(`${no} ${fileSafe(title)}${x.state === "partial" ? " (partial)" : ""}.txt`, enc.encode(x.text)));
        if (x.state === "final" || x.state === "partial") {
          for (const a of x.artifacts ?? []) {
            const base = `${no} ${fileSafe(a.path.split("/").pop() ?? "image")}`;
            const res = await fetch(artifactUrl(a), { cache: "no-store" });
            if (!res.ok) throw new Error(`${a.path.split("/").pop()} is not on disk any more`);
            names.push(add(base, new Uint8Array(await res.arrayBuffer())));
            if (a.mime === "image/svg+xml") names.push(add(base.replace(/\.svg$/i, "") + ".png", new Uint8Array(await (await pngBlob(artifactUrl(a), num(a.width), num(a.height))).arrayBuffer())));
          }
        }
        lines.push(`${no} ${title} — ${state}${names.length ? `\n   ${names.join(", ")}` : ""}`);
        for (const u of x.unattached ?? []) lines.push(`   not attached: ${u.file} — ${u.reason}`);
      }
      add("outputs.txt", enc.encode(`${lines.join("\n")}\n`));
      saveBlob(zipBlob(files), `${folder}-outputs.zip`);
    } catch (err) {
      msg.error(`Could not make the .zip: ${err?.message ?? err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "Download all (.zip)";
    }
  });
  return h("div", { class: "fo-all" }, btn, msg.el);
}

function copyButton(getText, label) {
  const btn = h("button", { class: "btn", type: "button" }, label);
  const live = h("span", { class: "sr-only", "aria-live": "polite" });
  btn.addEventListener("click", async () => {
    const ok = await copyText(getText());
    btn.textContent = ok ? "Copied" : "Copy failed";
    live.textContent = ok ? "Copied to the clipboard" : "Could not copy: select the text and copy it";
    setTimeout(() => {
      btn.textContent = label;
    }, 1600);
  });
  return h("span", { class: "fo-copy" }, btn, live);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // no clipboard API here (an http:// address that is not localhost) or not allowed: fall back to a selection
  }
  const ta = h("textarea", { class: "sr-only", readonly: true });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/** `?section=outputs` (the Runs list's Final outputs links): the card in view, focus on its heading. */
function scrollToOutputs(pg, smooth) {
  const card = pg.content?.querySelector(".fo");
  if (!card) return;
  card.scrollIntoView({ behavior: smooth && !reducedMotion() ? "smooth" : "auto", block: "start" });
  card.classList.remove("flash");
  void card.offsetWidth;
  card.classList.add("flash");
  const title = card.querySelector("#fo-title");
  title?.setAttribute("tabindex", "-1");
  (title ?? card).focus({ preventScroll: true });
}

function scrollToRun(pg, runId, smooth) {
  const el = document.getElementById(`run-${runId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: smooth && !reducedMotion() ? "smooth" : "auto", block: "start" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  el.setAttribute("tabindex", "-1");
  el.focus({ preventScroll: true });
  pg.focusRun = runId;
  history.replaceState(null, "", traceHref(pg.traceId, runId));
}

function runLink(pg, runId, label) {
  return h(
    "a",
    {
      class: "jump",
      href: traceHref(pg.traceId, runId),
      onclick: (e) => {
        e.preventDefault();
        scrollToRun(pg, runId, true);
      },
    },
    label,
  );
}

function modelCallsOf(T, runId) {
  return (T.items.get(runId) ?? []).filter((it) => it.kind === "model");
}
function toolCallsOf(T, runId) {
  return (T.items.get(runId) ?? []).filter((it) => it.kind === "tool");
}

// ---------------------------------------------------------------- waterfall

function waterfallCard(pg, T) {
  const hasCompact = T.events.some((e) => e.type === "context.compact");
  const chart = chartBox((w) => drawWaterfall(w, T, (rid) => scrollToRun(pg, rid, true)), "Trace timeline");
  const lg = legend([
    { label: "run", color: "var(--span)" },
    { label: "model call", color: "var(--s1)" },
    { label: "tool call", color: "var(--s2)" },
    hasCompact ? { label: "context compaction", color: "var(--ink)", kind: "diamond" } : null,
  ]);
  const table = dataTable(
    [{ label: "Run" }, { label: "Status" }, { label: "Starts", r: true }, { label: "Duration", r: true }, { label: "Model calls", r: true }, { label: "Tool calls", r: true }, { label: "Cost", r: true }],
    T.rows.map(({ run, depth }) => [
      { v: [depth ? `${"  ".repeat(depth)}↳ ` : "", runLink(pg, run.runId, run.agent)] },
      chip(statusInfo(run.status)),
      fmtOffset(parseTs(run.startedAt) - T.t0),
      fmtDur(run.durationMs),
      fmtInt(modelCallsOf(T, run.runId).length),
      fmtInt(toolCallsOf(T, run.runId).length),
      runCost(run),
    ]),
    { caption: "Runs in this trace" },
  );
  return vizCard(pg, {
    id: "waterfall",
    title: "Timeline",
    sub: `${T.runs.length} run${T.runs.length === 1 ? "" : "s"} over ${fmtDur(T.t1 - T.t0)} · select a run to jump to its events`,
    legend: lg,
    chart,
    table,
  });
}

function runTip(T, run) {
  const u = run.usage;
  return {
    title: `${run.agent} · ${statusInfo(run.status).label}`,
    rows: [
      { value: fmtDur(run.durationMs), label: `from ${fmtOffset(parseTs(run.startedAt) - T.t0)}` },
      { value: fmtUsd(num(run.costUsd)), label: "cost" },
      { value: `${fmtTok(promptTokens(u))} / ${fmtTok(u.outputTokens)}`, label: "tokens in / out" },
      { value: fmtInt(num(run.turns)), label: "turns" },
    ],
    foot: run.task ? truncate(run.task, 160) : undefined,
  };
}

function drawWaterfall(width, T, onPick) {
  const rows = T.rows;
  const small = width < 560;
  const labelW = Math.round(small ? Math.min(112, width * 0.34) : Math.min(220, width * 0.22));
  const left = labelW + 8;
  const right = 12;
  const axisH = 22;
  const rowH = 30;
  const plotW = Math.max(60, width - left - right);
  const height = axisH + rows.length * rowH + 6;
  const span = Math.max(1, T.t1 - T.t0);
  const X = (ms) => left + ((ms - T.t0) / span) * plotW;
  const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, class: "wf", role: "group", "aria-label": `Timeline of ${rows.length} runs over ${fmtDur(span)}` });

  for (const t of timeTicks(span, Math.max(2, Math.floor(plotW / 60)))) {
    const x = crisp(left + (t / span) * plotW);
    root.append(svg("line", { class: "gridline", x1: x, x2: x, y1: axisH - 4, y2: height }));
    const anchor = t === 0 ? "start" : x > width - 24 ? "end" : "middle";
    root.append(svg("text", { class: "axis-text", x, y: 12, "text-anchor": anchor }, fmtTick(t)));
  }

  const rowIndex = new Map(rows.map((r, i) => [r.run.runId, i]));
  const top = [];
  rows.forEach(({ run, depth }, i) => {
    const y = axisH + i * rowH;
    const cy = y + rowH / 2;
    const band = svg("rect", { class: "wf-band", x: 0, y, width, height: rowH });
    root.append(band);

    const st = statusInfo(run.status);
    const lx = 2 + Math.min(depth, 4) * (small ? 10 : 14);
    root.append(svg("circle", { cx: lx + 7, cy, r: 7, style: { fill: `var(--${st.tone})` } }));
    const glyph = svg("path", { d: ICON_PATHS[st.icon] ?? ICON_PATHS.dot });
    if (st.icon === "dot") glyph.style.setProperty("stroke-width", "3.4");
    const g = svg("g", { class: ["wf-glyph", st.tone === "warning" && "on-warning"], transform: `translate(${lx + 2},${cy - 5})` }, glyph);
    root.append(g);
    root.append(svg("text", { class: "wf-label", x: lx + 19, y: cy + 4 }, fitText(run.agent, labelW - lx - 20, 12, 600)));

    const s0 = parseTs(run.startedAt);
    const s1 = Number.isFinite(parseTs(run.endedAt)) ? parseTs(run.endedAt) : s0;
    const sx = X(Number.isFinite(s0) ? s0 : T.t0);
    const sw = Math.max(3, X(s1) - sx);
    root.append(svg("rect", { class: "wf-span", x: r2(sx), y: cy - 8, width: r2(sw), height: 16, rx: 4 }));
    if (run.parentRunId && rowIndex.has(run.parentRunId)) {
      const py = axisH + rowIndex.get(run.parentRunId) * rowH + rowH / 2 + 8;
      root.append(svg("path", { class: "wf-link", d: `M${crisp(sx)},${py}V${cy - 8}` }));
    }
    const spanHit = svg("rect", { class: "hit wf-hit", x: r2(sx), y, width: r2(sw), height: rowH });
    setTip(spanHit, () => runTip(T, run));
    linkHot(spanHit, [band]);
    spanHit.addEventListener("click", () => onPick(run.runId));
    top.push(spanHit);

    const segs = [];
    for (const it of modelCallsOf(T, run.runId)) {
      const a = parseTs(it.req?.ts ?? it.res?.ts);
      const b = it.res ? parseTs(it.res.ts) : s1;
      segs.push({ a, b, color: "var(--s1)", tip: () => modelTip(it) });
    }
    for (const it of toolCallsOf(T, run.runId)) {
      const a = parseTs(it.call?.ts ?? it.result?.ts);
      const b = it.result ? parseTs(it.result.ts) : s1;
      segs.push({ a, b, color: "var(--s2)", tip: () => toolTip(it) });
    }
    for (const s of segs) {
      if (!Number.isFinite(s.a)) continue;
      const xa = X(s.a);
      const w = Math.max(2, X(Number.isFinite(s.b) ? s.b : s.a) - xa);
      const inset = w > 5 ? 1 : 0;
      const mark = svg("rect", { class: "mark", x: r2(xa + inset), y: cy - 4, width: r2(Math.max(2, w - inset * 2)), height: 8, rx: 2, style: { fill: s.color } });
      root.append(mark);
      const hit = svg("rect", { class: "hit", x: r2(xa - 3), y: y + 3, width: r2(Math.max(8, w + 6)), height: rowH - 6 });
      setTip(hit, s.tip);
      linkHot(hit, [mark, band]);
      hit.addEventListener("click", () => onPick(run.runId));
      top.push(hit);
    }
    for (const it of T.items.get(run.runId) ?? []) {
      if (it.kind !== "context" || it.ev.type !== "context.compact") continue;
      const x = X(parseTs(it.ev.ts));
      if (!Number.isFinite(x)) continue;
      const d = svg("rect", { class: "wf-diamond", x: r2(x - 4.5), y: r2(cy - 12.5), width: 9, height: 9, rx: 1.5, transform: `rotate(45 ${r2(x)} ${r2(cy - 8)})` });
      root.append(d);
      const hit = svg("rect", { class: "hit", x: r2(x - 8), y, width: 16, height: rowH });
      setTip(hit, () => compactTip(it.ev));
      linkHot(hit, [band]);
      top.push(hit);
    }
    const labelHit = svg("rect", {
      class: "hit wf-hit",
      x: 0,
      y,
      width: left - 2,
      height: rowH,
      tabindex: 0,
      role: "button",
      "aria-label": `${run.agent}: ${st.label}, ${fmtDur(run.durationMs)}, ${fmtUsd(num(run.costUsd))}. Show events.`,
    });
    setTip(labelHit, () => runTip(T, run));
    linkHot(labelHit, [band]);
    labelHit.addEventListener("click", () => onPick(run.runId));
    labelHit.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onPick(run.runId);
      }
    });
    top.push(labelHit);
  });
  root.append(...top);
  return root;
}

function modelTip(it) {
  const req = it.req;
  const res = it.res;
  const u = res ? usageOf(res.usage) : null;
  const rows = [];
  if (req) rows.push({ value: fmtTok(num(req.estInputTokens)), label: "est. prompt tokens" });
  if (u) {
    rows.push({ value: fmtTok(promptTokens(u)), label: `tokens in (${fmtTok(u.cacheReadTokens)} cache read)`, color: "var(--s1)" });
    rows.push({ value: fmtTok(u.outputTokens), label: "tokens out" });
    rows.push({ value: fmtUsd(num(res.costUsd)), label: "cost" });
    rows.push({ value: fmtDur(num(res.latencyMs)), label: `latency · ${res.stopReason ?? ""}` });
  }
  return { title: `Model call · turn ${req?.turn ?? res?.turn ?? "?"} · ${res?.model ?? req?.model ?? ""}`, rows, foot: res ? undefined : "waiting for the response…" };
}

function toolTip(it) {
  const name = it.call?.tool ?? it.result?.tool ?? "tool";
  const r = it.result;
  const rows = r
    ? [
        { value: fmtDur(num(r.durationMs)), label: "duration", color: "var(--s2)" },
        { value: fmtTok(num(r.estTokens)), label: "est. result tokens" },
        ...(r.isError ? [{ value: "error", label: "tool returned an error" }] : []),
      ]
    : [{ value: "running", label: "no result yet", color: "var(--s2)" }];
  return { title: `Tool · ${name}`, rows, foot: it.call ? truncate(summarizeInput(it.call.input), 140) : undefined };
}

function compactTip(e) {
  const before = num(e.beforeTokens);
  const after = num(e.afterTokens);
  return {
    title: `Context compaction · ${e.strategy ?? ""}`,
    rows: [
      { value: fmtTok(before), label: "est. tokens before" },
      { value: fmtTok(after), label: "est. tokens after" },
      { value: before > 0 ? `−${fmtPct(1 - after / before)}` : "—", label: "saved" },
    ],
    foot: e.detail ? truncate(e.detail, 160) : undefined,
  };
}

// ---------------------------------------------------------------- context composition

function compositionCard(pg, T) {
  const rows = T.rows.filter(({ run }) => T.reqsByRun.get(run.runId)?.length);
  if (!rows.length) return null;
  const totalOf = (q) => {
    const s = Object.values(q.segments).reduce((a, v) => a + num(v), 0);
    return s > 0 ? s : q.est;
  };
  const yMax = Math.max(...rows.flatMap(({ run }) => T.reqsByRun.get(run.runId).map(totalOf)));
  const ticks = niceTicks(yMax, 4);
  const multiples = h(
    "div",
    { class: "multiples" },
    rows.map(({ run }) => {
      const reqs = T.reqsByRun.get(run.runId);
      const peak = Math.max(...reqs.map(totalOf));
      const compacts = reqs.filter((q) => q.compact).length;
      return h(
        "figure",
        { class: "multiple" },
        h(
          "figcaption",
          null,
          runLink(pg, run.runId, run.agent),
          h("span", { class: "muted" }, ` · ${reqs.length} request${reqs.length === 1 ? "" : "s"} · peak ${fmtTok(peak)} est.${compacts ? ` · ${compacts} compaction${compacts === 1 ? "" : "s"}` : ""}`),
        ),
        chartBox((w) => drawComposition(w, { run, reqs, groups: T.groups, ticks, totalOf }), `Context composition for ${run.agent}`),
      );
    }),
  );
  const table = dataTable(
    [{ label: "Run" }, { label: "Turn", r: true }, ...T.groups.map((g) => ({ label: g.label, r: true })), { label: "Total (est.)", r: true }],
    rows.flatMap(({ run }) =>
      T.reqsByRun.get(run.runId).map((q) => [
        run.agent,
        String(q.turn ?? ""),
        ...T.groups.map((g) => fmtInt(g.keys.reduce((a, k) => a + num(q.segments[k]), 0))),
        { v: `${fmtInt(totalOf(q))}${q.compact ? ` (compacted ${fmtTok(num(q.compact.beforeTokens))} → ${fmtTok(num(q.compact.afterTokens))})` : ""}` },
      ]),
    ),
    { caption: "Context composition per model request (estimated tokens)" },
  );
  return vizCard(pg, {
    id: "composition",
    title: "Context composition",
    sub: "Estimated prompt tokens per model request, stacked in prompt order (system → tools → history). Drops mark compaction.",
    legend: legend(T.groups.map((g) => ({ label: g.label, color: g.color }))),
    chart: multiples,
    table,
  });
}

function drawComposition(width, { run, reqs, groups, ticks, totalOf }) {
  const height = 224;
  const top = 20;
  const bottom = 24;
  const right = 4;
  const left = Math.ceil(Math.max(...ticks.ticks.map((t) => textWidth(fmtTok(t), 11)))) + 12;
  const plotW = Math.max(40, width - left - right);
  const plotH = height - top - bottom;
  const Y = (v) => top + plotH - (v / ticks.max) * plotH;
  const root = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `Estimated prompt tokens per request for ${run.agent}` });
  yAxis(root, ticks, fmtTok, { left, right, top, plotH, width });

  const n = reqs.length;
  const band = plotW / n;
  const bw = Math.max(3, Math.min(24, band * 0.62));
  const every = Math.max(1, Math.ceil((textWidth(String(n), 11) + 10) / band));
  const totals = reqs.map(totalOf);
  const peak = totals.reduce((b, v, i) => (v > totals[b] ? i : b), 0);
  root.append(svg("text", { class: "axis-text", x: left - 8, y: height - 6, "text-anchor": "end" }, "turn"));
  const hits = [];

  reqs.forEach((q, i) => {
    const x0 = left + band * i;
    const cx = x0 + band / 2;
    const x = cx - bw / 2;
    const hl = svg("rect", { class: "band-hl", x: r2(x0), y: top, width: r2(band), height: plotH });
    root.append(hl);
    const parts = groups.map((g) => ({ g, v: g.keys.reduce((a, k) => a + num(q.segments[k]), 0) })).filter((p) => p.v > 0);
    let acc = 0;
    const drawn = [];
    parts.forEach((p, j) => {
      const yBottom = Y(acc) - (j > 0 ? 2 : 0);
      acc += p.v;
      const yTop = Y(acc);
      const hgt = yBottom - yTop;
      if (hgt < 0.75) return;
      drawn.push({ p, yTop, hgt });
    });
    const marks = drawn.map((d, j) => {
      const isTop = j === drawn.length - 1;
      const el = isTop
        ? svg("path", { class: "mark", d: colPath(x, d.yTop, bw, d.hgt, 4) })
        : svg("rect", { class: "mark", x: r2(x), y: r2(d.yTop), width: r2(bw), height: r2(d.hgt) });
      el.style.setProperty("fill", d.p.g.color);
      root.append(el);
      return el;
    });
    const total = totals[i];
    const topY = Y(total);
    if (band >= 26) {
      if (q.compact && num(q.compact.beforeTokens) > 0) {
        const pct = 1 - num(q.compact.afterTokens) / num(q.compact.beforeTokens);
        root.append(svg("path", { class: "drop-mark", d: `M${r2(cx)},${r2(topY - 4)}l-5,-6h10z` }));
        root.append(svg("text", { class: "note-text", x: r2(cx), y: r2(topY - 14), "text-anchor": "middle" }, `−${fmtPct(pct)}`));
      } else if (i === peak) {
        root.append(svg("text", { class: "value-text", x: r2(cx), y: r2(topY - 6), "text-anchor": "middle" }, fmtTok(total)));
      }
    }
    if ((n - 1 - i) % every === 0) {
      root.append(svg("text", { class: "axis-text", x: r2(cx), y: height - 6, "text-anchor": "middle" }, String(q.turn ?? i + 1)));
    }
    const u = q.res ? usageOf(q.res.usage) : null;
    const hit = svg("rect", {
      class: "hit",
      x: r2(x0),
      y: 0,
      width: r2(band),
      height: top + plotH,
      tabindex: 0,
      role: "img",
      "aria-label": `${run.agent}, turn ${q.turn}: ${fmtInt(total)} estimated prompt tokens${q.compact ? ", after compaction" : ""}`,
    });
    setTip(hit, () => ({
      title: `${run.agent} · turn ${q.turn}`,
      rows: [
        ...[...parts].reverse().map((p) => ({ value: fmtTok(p.v), label: p.g.label, color: p.g.color })),
        { value: fmtTok(total), label: "total (est.)" },
        ...(u ? [{ value: fmtTok(promptTokens(u)), label: `actual prompt (${fmtTok(u.cacheReadTokens)} cached)` }] : []),
      ],
      foot: q.compact
        ? `Compacted before this request (${q.compact.strategy ?? "compaction"}): ${fmtTok(num(q.compact.beforeTokens))} → ${fmtTok(num(q.compact.afterTokens))} est. tokens`
        : undefined,
    }));
    linkHot(hit, [hl, ...marks]);
    hits.push(hit);
  });
  root.append(...hits);
  return root;
}

// ---------------------------------------------------------------- events

function eventFilters(pg, T, sections) {
  const counts = new Map();
  for (const list of T.items.values()) for (const it of list) counts.set(it.kind, (counts.get(it.kind) ?? 0) + 1);
  const hidden = pg.state.hiddenKinds;
  return h(
    "div",
    { class: "toggles", role: "group", "aria-label": "Show event types" },
    h("span", { class: "lbl" }, "Events:"),
    EVENT_KINDS.filter(([k]) => counts.get(k)).map(([k, label, color]) => {
      const btn = h("button", { class: "toggle", type: "button", "aria-pressed": String(!hidden.has(k)), style: { "--k": color } }, label, h("span", { class: "count" }, String(counts.get(k))));
      btn.addEventListener("click", () => {
        if (hidden.has(k)) hidden.delete(k);
        else hidden.add(k);
        btn.setAttribute("aria-pressed", String(!hidden.has(k)));
        sections.classList.toggle(`hide-${k}`, hidden.has(k));
      });
      return btn;
    }),
  );
}

/**
 * What a run asked for and got: its effort (and the value actually sent, when the provider says),
 * the model the backend reports, and whether a workflow run set them for this run only. Older
 * traces carry none of this: nothing is shown.
 */
function runModelInfo(T, run) {
  const evs = T.events.filter((e) => e.runId === run.runId);
  const start = evs.find((e) => e.type === "run.start");
  const effort = typeof start?.effort === "string" ? start.effort : undefined;
  const responses = evs.filter((e) => e.type === "model.response");
  const sentValues = [...new Set(responses.filter((e) => e.effortSent !== undefined).map((e) => (e.effortSent === null ? null : String(e.effortSent))))];
  const reported = responses.map((e) => e.reportedModel).find((m) => typeof m === "string" && m);
  // The workflow step this run was, and the settings the workflow recorded for it.
  const nodeEv = T.events.find((e) => e.type === "workflow.node" && e.nodeRunId === run.runId && typeof e.node === "string");
  const wfStart = T.events.find((e) => e.type === "workflow.start");
  const settings = nodeEv && wfStart?.settings && typeof wfStart.settings === "object" ? wfStart.settings[nodeEv.node] : undefined;
  return { effort, sent: sentValues.length === 1 ? sentValues[0] : undefined, mixed: sentValues.length > 1, reported, overridden: Array.isArray(settings?.overridden) ? settings.overridden : [], saved: settings?.saved === true };
}

function runModelTags(T, run) {
  const m = runModelInfo(T, run);
  const tags = [];
  if (m.effort) {
    const text = m.sent === undefined ? `effort ${m.effort}` : m.sent === null ? `effort ${m.effort} (not sent)` : m.sent === m.effort ? `effort ${m.effort} · sent` : `effort ${m.effort} → sent as ${m.sent}`;
    const title =
      m.sent === undefined
        ? m.mixed
          ? "The provider sent different values on different calls"
          : "Asked for this effort; the provider did not say what it sent"
        : m.sent === null
          ? "Nothing was sent: this backend or model has no effort setting"
          : `Sent to the backend as ${m.sent}`;
    tags.push(h("span", { class: ["tag", m.sent === null || (m.sent && m.sent !== m.effort) ? "tag-warn" : ""], title }, text));
  }
  const asked = String(run.model ?? "").replace(/^(?:openai|codex|gemini|claude-code):/, "");
  if (m.reported && m.reported !== asked && m.reported !== run.model) tags.push(h("span", { class: "tag mono", title: "The model the backend reports having used" }, `reported: ${m.reported}`));
  if (m.overridden.length) tags.push(h("span", { class: "tag tag-accent", title: "Set in the run form (or with --node-model / --node-effort) for this run only; the agent file says otherwise" }, `${m.overridden.join(" & ")} set for this run`));
  if (m.saved) tags.push(h("span", { class: "tag", title: "A resumed run: the settings it started with, from its saved progress" }, "saved settings"));
  return tags;
}

function runSection(pg, T, run, depth) {
  const st = statusInfo(run.status);
  const u = run.usage;
  const parent = run.parentRunId ? T.runMap.get(run.parentRunId) : null;
  const kids = T.childrenOf.get(run.runId) ?? [];
  const items = T.items.get(run.runId) ?? [];
  return h(
    "section",
    { class: "card run-sec", id: `run-${run.runId}`, dataset: { depth: Math.min(depth, 3) }, "aria-label": `${run.agent} run` },
    h(
      "div",
      { class: "run-sec-head" },
      chip(st, run.error),
      h("h2", { class: "run-sec-title" }, run.agent),
      run.model ? h("span", { class: "tag mono" }, run.model) : null,
      ...runModelTags(T, run),
      h("span", { class: "muted mono small", title: run.runId }, shortId(run.runId)),
      parent ? h("span", { class: "small muted" }, "delegated by ", runLink(pg, parent.runId, parent.agent)) : null,
      kids.length ? h("span", { class: "small muted sp" }, "sub-agents: ", kids.map((k, i) => [i ? ", " : "", runLink(pg, k.runId, k.agent)])) : null,
    ),
    depth === 0 ? rerunControl(pg, T, run) : null,
    h(
      "div",
      { class: "stats stats-sm" },
      stat("Cost", runCost(run)),
      stat("Tokens in / out", `${fmtTok(promptTokens(u))} / ${fmtTok(u.outputTokens)}`),
      stat("Cache hit", fmtPct(hitRate(u))),
      stat("Turns", fmtInt(num(run.turns))),
      stat("Duration", fmtDur(run.durationMs)),
      stat("Started", fmtOffset(parseTs(run.startedAt) - T.t0), fmtFull(run.startedAt)),
    ),
    run.task ? h("p", { class: "run-task" }, run.task) : null,
    run.error ? h("div", { class: "callout tone-critical" }, h("span", { class: "chip-dot" }, icon("cross")), h("div", null, h("strong", null, "Error"), h("p", null, run.error))) : null,
    run.output ? keptDetails(pg, `out:${run.runId}`, `Output (${fmtInt(String(run.output).length)} chars)`, h("pre", { class: "code" }, run.output), "output") : null,
    items.length ? eventList(pg, T, items) : h("p", { class: "muted small" }, T.synthetic.has(run.runId) ? "Waiting for events…" : "No events recorded for this run."),
  );
}

/** "re-run of <trace> · steps" on a run that re-ran steps of an earlier one, with the notes it added. */
/** "given: draft" on a run that started from text written by hand for those steps (they did not run). */
function givenTag(wfStart) {
  const given = Array.isArray(wfStart?.given) ? wfStart.given.filter((s) => typeof s === "string") : [];
  return given.length ? h("span", { class: "tag", title: `${given.join(", ")}: text given by hand for this run (${given.length === 1 ? "that step" : "those steps"} did not run)` }, `given: ${given.join(", ")}`) : null;
}

function rerunTag(wfStart, traceId) {
  const r = wfStart?.rerunOf;
  if (!r || typeof r.traceId !== "string") return null;
  const steps = Array.isArray(r.steps) ? r.steps.filter((s) => typeof s === "string") : [];
  const edited = Array.isArray(r.edited) ? r.edited.filter((s) => typeof s === "string") : [];
  const notes = wfStart.notes && typeof wfStart.notes === "object" ? Object.entries(wfStart.notes).filter(([, v]) => typeof v === "string") : [];
  const ran = steps.length ? `Steps ${steps.join(", ")} (and the steps after them) ran again` : "";
  const hand = edited.length ? `${edited.join(", ")}: text edited by hand (the steps after ${edited.length === 1 ? "it" : "them"} ran again)` : "";
  return h(
    "span",
    { class: "tag", title: `${[ran, hand].filter(Boolean).join("; ")}; the others were reused from that run${notes.length ? `\n${notes.map(([k, v]) => `Note for ${k}: ${v}`).join("\n")}` : ""}` },
    "re-run of ",
    h("a", { href: traceHref(r.traceId) }, shortId(r.traceId)),
    steps.length ? ` · ${steps.join(", ")}` : "",
    edited.length ? ` · edited: ${edited.join(", ")}` : "",
    notes.length ? ` · ${plural(notes.length, "note")}` : "",
    // The two runs side by side: what the re-run changed.
    traceId ? [" · ", h("a", { href: compareHref(r.traceId, traceId), title: "This run and the one it re-ran, side by side" }, "compare")] : null,
  );
}

/**
 * Under a text output an agent step made in a finished run: "Edit…" — your text replaces that step's in a
 * new run, the steps after it run again (a cover or cards drawn from it), the rest is reused.
 */
function editControl(pg, T, x) {
  const wfStart = T.events.find((e) => e.type === "workflow.start");
  const step = x.from;
  if (!wfStart || typeof wfStart.workflow !== "string" || typeof step !== "string" || !T.events.some((e) => e.type === "workflow.end")) return null;
  // An agent step: its event names its run (a restored one too), or its text was edited by hand before.
  const ev = [...T.events].reverse().find((e) => e.type === "workflow.node" && e.node === step && e.status === "ok");
  if (!ev || !(ev.nodeRunId || ev.detail === "edited by hand" || ev.detail === "given by hand")) return null;
  const key = `edit:${step}`;
  const label = `Edit ${step}'s text…`;
  if (pg.data?.runsEnabled !== true || !forgeToken()) {
    const cmd = `forge workflow run ${wfStart.workflow} --trace ${T.traceId} --edit ${step}=@post.md`;
    return keptDetails(pg, key, label, h("p", { class: "muted small" }, "From a terminal, with the text in post.md: ", h("code", null, cmd), " (or start the dashboard with ", h("code", null, "--allow-runs"), ")."), "rerun fo-edit");
  }
  pg.state.editDrafts ??= new Map();
  const id = `edit-${step}`;
  const area = h("textarea", { class: "input textarea fo-edit-text", id, rows: 10, maxlength: 100000, spellcheck: "false" });
  area.value = pg.state.editDrafts.get(step) ?? x.text ?? "";
  area.addEventListener("input", () => pg.state.editDrafts.set(step, area.value));
  const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Save as a new run");
  const msg = formMsg(`${id}-msg`);
  const form = h(
    "form",
    { class: "rerun-form", novalidate: true, "aria-label": `Edit ${step}'s text` },
    h("p", { class: "muted small" }, `Your text replaces ${step}'s in a new run of this workflow: the steps after ${step} run again (a cover or cards are drawn from your text), every other result is reused — agent steps after it are the only ones paid for.`),
    h("label", { class: "small", for: id }, `${step}'s text`),
    area,
    h("div", { class: "flow-run" }, btn, msg.el),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    if (!area.value.trim()) {
      msg.error("The text is empty.");
      return;
    }
    btn.disabled = true;
    btn.textContent = "Starting…";
    msg.clear();
    try {
      const res = await postJson(`/api/workflows/${encodeURIComponent(wfStart.workflow)}/runs`, { rerun: { trace: T.traceId, steps: [], edits: { [step]: area.value } } });
      if (!res || typeof res.traceId !== "string" || !res.traceId) throw new Error("The server did not return a trace id");
      pg.state.editDrafts.delete(step);
      launched.set(res.traceId, { task: typeof wfStart.task === "string" ? wfStart.task : "", workflow: wfStart.workflow });
      location.hash = outputsHref(res.traceId);
    } catch (err) {
      msg.error(startErrorText(err));
    } finally {
      btn.disabled = false;
      btn.textContent = "Save as a new run";
    }
  });
  return keptDetails(pg, key, label, form, "rerun fo-edit");
}

/**
 * On a finished workflow run, under each step's header: run that step again — and the steps after it,
 * whose inputs change — reusing every other step's result; with a note for its prompt if wanted.
 */
/** The workspace's model list as suggestions for model fields (made by the run form; fetched once when a trace is opened first). */
let modelListAsked = false;
function ensureModelList() {
  if (modelListAsked || document.getElementById("forge-model-list")) return;
  modelListAsked = true;
  getJson("/api/workflows")
    .then((w) => {
      const models = Array.isArray(w?.models) ? w.models.filter((m) => typeof m === "string") : [];
      if (models.length && !document.getElementById("forge-model-list")) document.body.append(h("datalist", { id: "forge-model-list" }, models.map((m) => h("option", { value: m }))));
    })
    .catch(() => {
      modelListAsked = false;
    });
}

function rerunControl(pg, T, run) {
  const wfStart = T.events.find((e) => e.type === "workflow.start");
  const step = T.events.find((e) => e.type === "workflow.node" && e.nodeRunId === run.runId && typeof e.node === "string")?.node;
  if (!wfStart || typeof wfStart.workflow !== "string" || !step || !T.events.some((e) => e.type === "workflow.end")) return null;
  const key = `rerun:${run.runId}`;
  const label = `Run ${step} again…`;
  if (pg.data?.runsEnabled !== true || !forgeToken()) {
    const cmd = `forge workflow run ${wfStart.workflow} --trace ${T.traceId} --rerun ${step}`;
    return keptDetails(pg, key, label, h("p", { class: "muted small" }, "From a terminal: ", h("code", null, cmd), " (or start the dashboard with ", h("code", null, "--allow-runs"), ")."), "rerun");
  }
  pg.state.rerunNotes ??= new Map();
  const id = `rerun-note-${run.runId}`;
  const note = h("textarea", { class: "input rerun-note", id, rows: 2, maxlength: 2000, placeholder: `Optional: what to do differently, added to ${step}'s prompt for this run` });
  note.value = pg.state.rerunNotes.get(run.runId) ?? "";
  note.addEventListener("input", () => pg.state.rerunNotes.set(run.runId, note.value));
  // Another model or effort for this step, this run only: try it, then compare the two runs.
  const ran = wfStart.settings && typeof wfStart.settings === "object" ? wfStart.settings[step] : undefined;
  // Kept across live refreshes, like the note (the page redraws on any run's events).
  pg.state.rerunSettings ??= new Map();
  const kept = pg.state.rerunSettings.get(run.runId) ?? { model: "", effort: "" };
  const model = h("input", {
    class: "input",
    id: `${id}-model`,
    type: "text",
    list: "forge-model-list",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: typeof ran?.model === "string" ? `as before: ${ran.model}` : "as before",
  });
  model.value = kept.model;
  const effort = h(
    "select",
    { class: "input", id: `${id}-effort` },
    h("option", { value: "" }, typeof ran?.effort === "string" ? `as before: ${ran.effort}` : "as before"),
    ["low", "medium", "high", "xhigh", "max"].map((l) => h("option", { value: l }, l)),
  );
  effort.value = kept.effort;
  const keep = () => pg.state.rerunSettings.set(run.runId, { model: model.value, effort: effort.value });
  model.addEventListener("input", keep);
  effort.addEventListener("change", keep);
  ensureModelList();
  const btn = h("button", { class: "btn btn-primary", type: "submit" }, `Run ${step} again`);
  const msg = formMsg(`${id}-msg`);
  const form = h(
    "form",
    { class: "rerun-form", novalidate: true, "aria-label": `Run ${step} again` },
    h("p", { class: "muted small" }, `Runs ${step} and the steps that depend on it again; every other step's result (text and images) is reused from this run, so it is not paid for again.`),
    h("label", { class: "small", for: id }, `Note for ${step} (optional)`),
    note,
    h(
      "div",
      { class: "rerun-settings" },
      h("label", { class: "small", for: `${id}-model` }, "Model (optional)", model),
      h("label", { class: "small", for: `${id}-effort` }, "Effort", effort),
    ),
    h("div", { class: "flow-run" }, btn, msg.el),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = "Starting…";
    msg.clear();
    try {
      const text = note.value.trim();
      const set = { ...(model.value.trim() ? { model: model.value.trim() } : {}), ...(effort.value ? { effort: effort.value } : {}) };
      const res = await postJson(`/api/workflows/${encodeURIComponent(wfStart.workflow)}/runs`, {
        rerun: { trace: T.traceId, steps: [step] },
        ...(text ? { notes: { [step]: text } } : {}),
        ...(Object.keys(set).length ? { settings: { [step]: set } } : {}),
      });
      if (!res || typeof res.traceId !== "string" || !res.traceId) throw new Error("The server did not return a trace id");
      pg.state.rerunNotes.delete(run.runId);
      pg.state.rerunSettings.delete(run.runId);
      launched.set(res.traceId, { task: typeof wfStart.task === "string" ? wfStart.task : "", workflow: wfStart.workflow });
      location.hash = traceHref(res.traceId);
    } catch (err) {
      msg.error(startErrorText(err));
    } finally {
      btn.disabled = false;
      btn.textContent = `Run ${step} again`;
    }
  });
  return keptDetails(pg, key, label, form, "rerun");
}

function eventList(pg, T, items) {
  return h("ol", { class: "events" }, items.map((it) => eventRow(pg, T, it)));
}

function evRow(T, kind, ts, label, body) {
  return h(
    "li",
    { class: ["ev", `ev--${kind}`] },
    h("span", { class: "ev-time", title: fmtFull(ts) }, fmtOffset(parseTs(ts) - T.t0)),
    h("span", { class: "ev-kind", style: { "--k": KIND_COLOR[kind] ?? "var(--axis)" } }, label),
    h("div", { class: "ev-main" }, body),
  );
}

const metric = (value, label) => h("span", null, h("b", null, value), label ? ` ${label}` : "");

function summarizeInput(input) {
  if (!input || typeof input !== "object") return "";
  return Object.entries(input)
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? truncate(v.replace(/\s+/g, " "), 70) : truncate(JSON.stringify(v), 50)}`)
    .join(" · ");
}

function safeJson(v) {
  try {
    return truncate(JSON.stringify(v, null, 2), 6000);
  } catch {
    return String(v);
  }
}

const STOP_TONES = { max_tokens: "warning", refusal: "critical" };

function eventRow(pg, T, it) {
  if (it.kind === "model") return modelRow(pg, T, it);
  if (it.kind === "tool") return toolRow(pg, T, it);
  const e = it.ev;
  switch (e.type) {
    case "agent.delegate": {
      const child = T.runMap.get(e.childRunId);
      return evRow(
        T,
        "agent",
        e.ts,
        "delegate",
        h(
          "div",
          null,
          h(
            "div",
            { class: "ev-line" },
            h("span", { class: "ev-title" }, `${e.from ?? e.agent ?? "?"} → ${e.to}`),
            child ? chip(statusInfo(child.status)) : null,
            child ? runLink(pg, child.runId, `View ${child.agent} run ↓`) : h("span", { class: "muted small" }, `child run ${shortId(e.childRunId)} not recorded`),
          ),
          e.task ? h("p", { class: "ev-text clamp-2", title: e.task }, e.task) : null,
        ),
      );
    }
    case "agent.handoff":
      return evRow(T, "agent", e.ts, "handoff", h("div", null, h("span", { class: "ev-title" }, `Handoff ${e.from} → ${e.to}`), e.reason ? h("p", { class: "ev-text" }, e.reason) : null));
    case "context.compact": {
      const before = num(e.beforeTokens);
      const after = num(e.afterTokens);
      const pct = before > 0 ? 1 - after / before : 0;
      return evRow(
        T,
        "context",
        e.ts,
        "compact",
        h(
          "div",
          null,
          h("div", { class: "ev-line" }, h("span", { class: "ev-title" }, "Context compacted"), h("span", { class: "tag mono" }, e.strategy ?? "strategy?")),
          h("div", { class: "metrics" }, metric(`${fmtTok(before)} → ${fmtTok(after)}`, "est. tokens"), metric(`−${fmtPct(pct)}`, "of the prompt")),
          h(
            "div",
            { class: "shrink", "aria-hidden": "true" },
            h("span", { class: "before", style: { width: "100%" } }),
            h("span", { class: "after", style: { width: `${(before > 0 ? (after / before) * 100 : 0).toFixed(1)}%` } }),
          ),
          e.detail ? h("p", { class: "ev-text" }, e.detail) : null,
        ),
      );
    }
    case "skill.load":
      return evRow(
        T,
        "skill",
        e.ts,
        "skill",
        h(
          "div",
          { class: "ev-line" },
          h("span", { class: "ev-title" }, `Loaded skill ${e.skill}`),
          h("span", { class: "tag" }, e.level === 3 ? `L3 resource${e.resource ? ` · ${e.resource}` : ""}` : "L2 body"),
          h("span", { class: "metrics" }, metric(`+${fmtTok(num(e.estTokens))}`, "est. tokens")),
        ),
      );
    case "memory.recall":
      return evRow(
        T,
        "memory",
        e.ts,
        "recall",
        h(
          "div",
          { class: "ev-line" },
          h("span", { class: "ev-title" }, `Recalled ${fmtInt(num(e.hits))} memor${num(e.hits) === 1 ? "y" : "ies"}`),
          h("span", { class: "muted" }, `for “${truncate(e.query, 120)}”`),
          h("span", { class: "metrics" }, metric(fmtTok(num(e.estTokens)), "est. tokens")),
        ),
      );
    case "memory.write":
      return evRow(
        T,
        "memory",
        e.ts,
        "remember",
        h("div", { class: "ev-line" }, h("span", { class: "ev-title" }, "Saved memory"), h("span", { class: "tag mono" }, e.scope), h("a", { class: "mono small", href: "#/memory", title: e.memoryId }, shortId(e.memoryId))),
      );
    case "budget.warn":
    case "budget.exceeded": {
      const usd = e.metric === "usd";
      const fmt = usd ? fmtUsd : fmtTok;
      const pct = num(e.limit) > 0 ? num(e.used) / num(e.limit) : 0;
      return evRow(
        T,
        "budget",
        e.ts,
        "budget",
        h(
          "div",
          { class: "ev-line" },
          chip(budgetInfo(e.type === "budget.warn" ? "warn" : "exceeded")),
          h("span", null, `${e.scope} ${usd ? "USD" : "tokens"}: `, h("b", null, fmt(num(e.used))), ` of ${fmt(num(e.limit))} (${fmtPct(pct)})`),
        ),
      );
    }
    case "workflow.start": {
      // Steps whose model or effort was set for this run, or taken from saved progress (a resume).
      const set = e.settings && typeof e.settings === "object" ? Object.entries(e.settings).filter(([, s]) => s && (Array.isArray(s.overridden) && s.overridden.length || s.saved)) : [];
      return evRow(
        T,
        "other",
        e.ts,
        "workflow",
        h(
          "div",
          null,
          h("div", { class: "ev-line" }, h("span", { class: "ev-title" }, `${e.workflow} started`), h("span", { class: "muted" }, ` · ${Array.isArray(e.nodes) ? e.nodes.length : 0} nodes`)),
          e.task ? h("p", { class: "ev-text" }, e.task) : null,
          set.length
            ? h(
                "p",
                { class: "ev-text muted" },
                "Model settings: ",
                set.map(([node, s], i) => [i ? " · " : "", h("b", null, node), ` → ${s.model}${s.effort ? `, effort ${s.effort}` : ""}`, s.overridden?.length ? " (set for this run)" : " (saved)"]),
              )
            : null,
        ),
      );
    }
    case "workflow.end":
      return evRow(
        T,
        "other",
        e.ts,
        "workflow",
        h(
          "div",
          { class: "ev-line" },
          h("span", { class: "ev-title" }, `${e.workflow} ${e.status === "ok" ? "finished" : e.status === "stopped" ? "was stopped" : "ended with a failed step"}`),
          chip(statusInfo(e.status === "ok" ? "ok" : e.status === "stopped" ? "stopped" : "error")),
          h("span", { class: "muted" }, fmtDur(num(e.durationMs))),
        ),
      );
    case "workflow.node": {
      const stoppedNode = e.status === "error" && e.errorCode === "aborted";
      const tone = stoppedNode ? "neutral" : ({ start: "info", ok: "good", error: "critical", skipped: "neutral" }[e.status] ?? "neutral");
      const row = evRow(
        T,
        "other",
        e.ts,
        "workflow",
        h(
          "div",
          null,
          h(
            "div",
            { class: "ev-line" },
            h("span", { class: "ev-title" }, `${e.workflow} › ${e.node}`),
            chip({ tone, icon: stoppedNode ? "pause" : tone === "good" ? "check" : tone === "critical" ? "cross" : "dot", label: stoppedNode ? "stopped" : e.status }),
            e.errorCode === "backend_transient" ? chip(STEP_STATE.transient, "A temporary failure on the model API's side: running the step again usually works") : null,
          ),
          e.detail ? h("p", { class: "ev-text" }, e.detail) : null,
          Array.isArray(e.artifacts) && e.artifacts.length ? h("p", { class: "ev-text muted" }, `Saved ${e.artifacts.map((a) => String(a?.path ?? "").split("/").pop()).join(", ")}`) : null,
        ),
      );
      // A step's outcome (not its start): what "from <step>" in Final outputs links to.
      if (e.status !== "start" && typeof e.node === "string") row.id = `wf-node-${e.node}`;
      return row;
    }
    case "log": {
      const lvl = e.level === "error" ? chip({ tone: "critical", icon: "cross", label: "error" }) : e.level === "warn" ? chip({ tone: "warning", icon: "bang", label: "warn" }) : h("span", { class: "tag" }, e.level ?? "log");
      return evRow(T, "other", e.ts, "log", h("div", { class: "ev-line" }, lvl, h("span", null, e.message)));
    }
    case "run.start":
      return evRow(T, "other", e.ts, "start", h("span", { class: "muted" }, `Run started${e.model ? ` on ${e.model}` : ""}`));
    case "run.end":
      return evRow(
        T,
        "other",
        e.ts,
        "end",
        h(
          "div",
          { class: "ev-line" },
          chip(statusInfo(e.status), e.error),
          h("span", { class: "metrics" }, metric(fmtInt(num(e.turns)), "turns"), metric(fmtDur(num(e.durationMs))), metric(fmtUsd(num(e.costUsd)))),
          e.error ? h("span", null, e.error) : null,
        ),
      );
    default:
      return evRow(T, "other", e.ts, truncate(e.type, 14), h("span", { class: "muted" }, truncate(safeJson(e), 200)));
  }
}

function modelRow(pg, T, it) {
  const req = it.req;
  const res = it.res;
  const u = res ? usageOf(res.usage) : null;
  const turn = req?.turn ?? res?.turn;
  const stop = res?.stopReason;
  const summary = h(
    "span",
    { class: "ev-sum" },
    h(
      "span",
      { class: "ev-line" },
      h("span", { class: "ev-title" }, `Turn ${turn ?? "?"}`),
      res
        ? STOP_TONES[stop]
          ? chip({ tone: STOP_TONES[stop], icon: STOP_TONES[stop] === "critical" ? "cross" : "bang", label: stop })
          : h("span", { class: "tag mono" }, stop ?? "")
        : chip({ tone: "info", icon: "dot", label: "waiting" }),
    ),
    h(
      "span",
      { class: "metrics" },
      req ? metric(fmtTok(num(req.estInputTokens)), "est. in") : null,
      u ? metric(fmtTok(promptTokens(u)), "in") : null,
      u ? metric(fmtTok(u.outputTokens), "out") : null,
      u && (u.cacheReadTokens || u.cacheWriteTokens) ? metric(`${fmtTok(u.cacheReadTokens)} / ${fmtTok(u.cacheWriteTokens)}`, "cache read / write") : null,
      res ? metric(fmtUsd(num(res.costUsd))) : null,
      res ? metric(fmtDur(num(res.latencyMs))) : null,
    ),
  );
  const seg = req?.segments && typeof req.segments === "object" ? Object.entries(req.segments) : [];
  const colorOf = new Map();
  for (const g of T.groups) for (const k of g.keys) colorOf.set(k, g.color);
  const body = h(
    "div",
    { class: "ev-body" },
    seg.length
      ? [
          h("h4", null, "Prompt segments (est. tokens)"),
          h(
            "dl",
            { class: "seglist" },
            seg
              .sort((a, b) => segmentRank(a[0]) - segmentRank(b[0]) || a[0].localeCompare(b[0]))
              .map(([k, v]) => [h("dt", { style: { "--c": colorOf.get(k) ?? "var(--other)" } }, k), h("dd", null, fmtInt(num(v)))]),
          ),
        ]
      : null,
    u
      ? [
          h("h4", null, "Usage"),
          h(
            "dl",
            { class: "seglist" },
            [
              ["uncached input", u.inputTokens],
              ["cache read", u.cacheReadTokens],
              ["cache write", u.cacheWriteTokens],
              ["output", u.outputTokens],
            ].map(([k, v]) => [h("dt", { style: { "--c": "transparent" } }, k), h("dd", null, fmtInt(v))]),
          ),
        ]
      : null,
    res?.text ? [h("h4", null, "Response text"), h("pre", { class: "code" }, res.text)] : null,
  );
  return evRow(T, "model", it.ts, "model", keptDetails(pg, `m:${req?.runId ?? res?.runId}:${turn}`, summary, body));
}

function toolRow(pg, T, it) {
  const call = it.call;
  const r = it.result;
  const name = call?.tool ?? r?.tool ?? "tool";
  const child = name === "delegate" && call?.input && typeof call.input.agent === "string" ? call.input.agent : null;
  const summary = h(
    "span",
    { class: "ev-sum" },
    h(
      "span",
      { class: "ev-line" },
      h("span", { class: "ev-title mono" }, name),
      r ? (r.isError ? chip({ tone: "critical", icon: "cross", label: "error" }) : null) : chip({ tone: "info", icon: "dot", label: "running" }),
      h("span", { class: "metrics" }, r ? metric(fmtDur(num(r.durationMs))) : null, r ? metric(fmtTok(num(r.estTokens)), "est. tokens") : null),
    ),
    call?.input ? h("span", { class: "ev-text clamp-2", title: summarizeInput(call.input) }, child ? `→ ${child}` : summarizeInput(call.input)) : null,
  );
  const body = h(
    "div",
    { class: "ev-body" },
    call?.input ? [h("h4", null, "Input"), h("pre", { class: "code" }, safeJson(call.input))] : null,
    r ? [h("h4", null, r.isError ? "Error" : "Result preview"), h("pre", { class: "code" }, r.preview ?? "")] : null,
  );
  return evRow(T, "tool", it.ts, "tool", keptDetails(pg, `t:${call?.toolUseId ?? r?.toolUseId ?? it.ts}`, summary, body));
}

// ===========================================================================
// Page: Skills
// ===========================================================================

function skillsPage() {
  return createPage({
    key: "skills",
    nav: "skills",
    title: "Skills",
    fetch: (signal) => getJson("/api/skills", signal),
    render: renderSkills,
  });
}

function renderSkills(pg, d) {
  const skills = (Array.isArray(d?.skills) ? d.skills : []).filter(Boolean);
  const errors = Array.isArray(d?.errors) ? d.errors : [];
  const enabled = skills.filter((s) => s.enabled).length;
  const issues = skills.flatMap((s) => (Array.isArray(s.issues) ? s.issues : []));
  const head = pageHead("Skills", [
    `${skills.length} skill${skills.length === 1 ? "" : "s"} · ${enabled} enabled`,
    issues.length ? `${plural(issues.filter((i) => i.level === "error").length, "error")} · ${plural(issues.filter((i) => i.level === "warning").length, "warning")}` : null,
  ]);
  if (!skills.length && !errors.length) {
    return [head, h("section", { class: "card" }, emptyState("No skills found", "Add a folder with a SKILL.md (YAML frontmatter: name, description) to the workspace's skills directory and it will be indexed here."))];
  }
  const totals = d?.totals ?? {};
  const prog = num(totals.progressiveBaseline);
  const eager = num(totals.eagerBaseline);
  const savedRatio = eager > 0 ? Math.max(0, 1 - prog / eager) : isNum(totals.savingsPct) ? (totals.savingsPct > 1 ? totals.savingsPct / 100 : totals.savingsPct) : 0;
  const banner = h(
    "section",
    { class: "card" },
    h(
      "div",
      { class: "savings" },
      h("div", { class: "savings-figure" }, fmtPct(savedRatio), h("small", null, "fewer skill tokens up front")),
      h(
        "div",
        null,
        h("p", { class: "savings-text" }, "Progressive loading: ", h("strong", null, `${fmtInt(prog)} tokens`), " up front vs ", h("strong", null, fmtInt(eager)), " eager (", fmtPct(savedRatio), " saved)."),
        h(
          "div",
          { class: "compare" },
          [
            ["Progressive · L1 index", prog, "var(--s1)"],
            ["Eager · every SKILL.md in context", eager, "var(--other)"],
          ].map(([lab, v, fill]) =>
            h(
              "div",
              { class: "cmp-row" },
              h("span", { class: "lab" }, lab),
              h("span", { class: "bar", "aria-hidden": "true" }, h("span", { style: { width: `${Math.max(prog, eager) > 0 ? ((v / Math.max(prog, eager)) * 100).toFixed(2) : 0}%`, "--fill": fill } })),
              h("span", { class: "val" }, `${fmtTok(v)} est.`),
            ),
          ),
        ),
      ),
    ),
    h("p", { class: "footnote" }, "Token figures are estimates. L1 = the one-line index entry always in the system prompt · L2 = the SKILL.md body, loaded when an agent asks for it · L3 = bundled resources, loaded one file at a time."),
  );

  const maxL = [1, 2, 3].map((l) => Math.max(1, ...skills.map((s) => num(s[`l${l}`]))));
  const lvl = (s, l) =>
    h(
      "td",
      { class: ["c-lvl", `c-l${l}`] },
      h("span", { class: "lvl-label" }, `L${l} est.`),
      ibar(num(s[`l${l}`]), maxL[l - 1], fmtTok(num(s[`l${l}`])), { small: true, title: `${fmtInt(num(s[`l${l}`]))} est. tokens` }),
    );
  const usage = d?.usage && typeof d.usage === "object" ? d.usage : null;
  const usedOf = (name) => (usage?.skills && typeof usage.skills === "object" ? usage.skills[name] : undefined);
  const usedCell = (sk) => {
    const u = usedOf(sk.name);
    if (!usage) return h("td", { class: "c-used" }, h("span", { class: "muted small" }, "—"));
    if (!u) return h("td", { class: "c-used" }, h("span", { class: sk.enabled ? "used-never" : "muted small", title: sk.enabled ? "Never loaded, but its index line is in every prompt" : undefined }, "never"));
    const files = num(u.resourceReads);
    return h(
      "td",
      { class: "c-used" },
      h("span", { class: "used-count" }, `${fmtInt(num(u.loads))}×`, files ? h("span", { class: "muted" }, ` +${fmtInt(files)} file${files === 1 ? "" : "s"}`) : null),
      h("span", { class: "muted small", title: fmtFull(u.lastUsed) }, ` · ${fmtAgo(u.lastUsed)}`),
    );
  };
  const neverUsed = usage ? skills.filter((sk) => sk.enabled && !usedOf(sk.name)) : [];
  const rows = [...skills]
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || String(a.name).localeCompare(String(b.name)))
    .map((s) => {
      const res = Array.isArray(s.resources) ? s.resources : [];
      const iss = Array.isArray(s.issues) ? s.issues : [];
      return h(
        "tr",
        { class: [!s.enabled && "disabled"] },
        h("td", { class: "c-skill" }, h("div", { class: "skill-name" }, s.name), s.description ? h("div", { class: "skill-desc", title: s.description }, s.description) : null),
        h("td", { class: "c-src" }, h("span", { class: "tag mono", title: s.source }, s.source)),
        h("td", { class: "c-status" }, s.enabled ? chip({ tone: "good", icon: "check", label: "enabled" }) : chip({ tone: "neutral", icon: "pause", label: "disabled" })),
        usedCell(s),
        lvl(s, 1),
        lvl(s, 2),
        lvl(s, 3),
        h(
          "td",
          { class: "c-res" },
          res.length
            ? keptDetails(pg, `res:${s.name}`, `${res.length} file${res.length === 1 ? "" : "s"}`, h("ul", { class: "reslist" }, res.map((r) => h("li", null, r))))
            : h("span", { class: "muted small" }, "none"),
        ),
        h(
          "td",
          { class: "c-issues" },
          iss.length
            ? h(
                "div",
                { class: "issues" },
                iss.map((i) =>
                  h(
                    "div",
                    null,
                    chip(i.level === "error" ? { tone: "critical", icon: "cross", label: i.code ?? "error" } : { tone: "warning", icon: "bang", label: i.code ?? "warning" }),
                    h("span", { class: "issue-msg" }, i.message),
                  ),
                ),
              )
            : null,
        ),
      );
    });
  const thead = h(
    "thead",
    null,
    h(
      "tr",
      null,
      [
        ["Skill", "c-skill"],
        ["Source", "c-src"],
        ["Status", "c-status"],
        [usage ? `Used (${fmtInt(num(usage.days))}d)` : "Used", "c-used"],
        ["L1 (est.)", "c-l1"],
        ["L2 (est.)", "c-l2"],
        ["L3 (est.)", "c-l3"],
        ["Resources", "c-res"],
        ["Validation", "c-issues"],
      ].map(([l, c]) => h("th", { scope: "col", class: c }, l)),
    ),
  );
  const neverTokens = neverUsed.reduce((n, sk) => n + num(sk.l1), 0);
  const catalogSub = [
    "Inline bars compare each level across skills",
    usage ? `Used = loads in the traces of the last ${fmtInt(num(usage.days))} days (${plural(num(usage.traces), "trace")})` : null,
    usage && num(usage.traces) > 0 && neverUsed.length ? `${plural(neverUsed.length, "enabled skill")} never loaded: ~${fmtTok(neverTokens)} index tokens in every prompt (forge skills disable <name>)` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const table = card("Catalog", catalogSub, h("div", { class: "table-wrap" }, h("table", { class: "data skills-table" }, h("caption", { class: "sr-only" }, "Skills"), thead, h("tbody", null, rows))));
  const errs = errors.length
    ? card(
        `${errors.length} skill${errors.length === 1 ? "" : "s"} failed to load`,
        null,
        h(
          "ul",
          { class: "errlist" },
          errors.map((e) => h("li", { class: "callout tone-critical" }, h("span", { class: "chip-dot" }, icon("cross")), h("div", null, h("strong", { class: "mono" }, e.path), h("p", null, e.message)))),
        ),
      )
    : null;
  return [head, banner, table, errs];
}

// ===========================================================================
// Page: Memory
// ===========================================================================

function memoryPage(route) {
  const st = { q: route.query.get("q") ?? "", scope: route.query.get("scope") ?? "", scopes: new Set() };
  const search = h("input", { class: "input grow", type: "search", placeholder: "Search memories (BM25)…", "aria-label": "Search memories", value: st.q });
  const scopeSel = h("select", { class: "select", "aria-label": "Scope" });
  const count = h("span", { class: "count muted", role: "status" });
  fillSelect(scopeSel, st.scope ? [st.scope] : [], st.scope, "All scopes");
  let pgRef;
  const syncUrl = () => {
    const p = new URLSearchParams();
    if (st.q) p.set("q", st.q);
    if (st.scope) p.set("scope", st.scope);
    const qs = p.toString();
    history.replaceState(null, "", `#/memory${qs ? `?${qs}` : ""}`);
  };
  search.addEventListener("input", debounce(() => {
    const q = search.value.trim();
    if (q === st.q) return;
    st.q = q;
    syncUrl();
    pgRef?.load();
  }, 250));
  scopeSel.addEventListener("change", () => {
    st.scope = scopeSel.value;
    syncUrl();
    pgRef?.load();
  });
  return createPage({
    key: "memory",
    nav: "memory",
    title: "Memory",
    controls: (pg) => {
      pgRef = pg;
      return [pageHead("Memory", "Persistent scoped memory · searched with BM25"), h("div", { class: "filters" }, search, scopeSel, count)];
    },
    fetch: (signal) => {
      const p = new URLSearchParams({ q: st.q });
      if (st.scope) p.set("scope", st.scope);
      p.set("limit", "200");
      return getJson(`/api/memory?${p}`, signal);
    },
    render: (pg, d) => renderMemory(d, st, { scopeSel, count }),
  });
}

function highlight(text, query) {
  const str = String(text ?? "");
  const terms = [...new Set(String(query ?? "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length > 1))];
  if (!terms.length) return [str];
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return str.split(re).map((part, i) => (i % 2 ? h("mark", null, part) : part));
}

function renderMemory(d, st, ui) {
  const records = (Array.isArray(d?.records) ? d.records : []).filter(Boolean);
  for (const s of Array.isArray(d?.scopes) ? d.scopes : []) st.scopes.add(s);
  for (const r of records) if (r.scope) st.scopes.add(r.scope);
  fillSelect(ui.scopeSel, [...st.scopes].sort(), st.scope, "All scopes");
  const searching = Boolean(st.q);
  ui.count.textContent = `${records.length} ${records.length === 1 ? "memory" : "memories"}${searching ? ` match “${truncate(st.q, 40)}”` : ""}`;
  if (!records.length) {
    if (searching || st.scope) return h("section", { class: "card" }, emptyState(searching ? `No memories match “${truncate(st.q, 60)}”` : "No memories in this scope", "Try fewer or different words, or another scope."));
    return h("section", { class: "card" }, emptyState("No memories yet", "Agents with memory enabled save facts, preferences and lessons here as they work."));
  }
  const maxImp = Math.max(1, ...records.map((r) => num(r.importance)));
  return h(
    "ul",
    { class: "mem-list" },
    records.map((r) => {
      const imp = num(r.importance) / maxImp;
      return h(
        "li",
        { class: "card mem" },
        h(
          "div",
          { class: "mem-head" },
          h("span", { class: "tag" }, r.kind ?? "memory"),
          h("span", { class: "tag mono", title: "scope" }, r.scope ?? "?"),
          h(
            "span",
            { class: "imp", title: `importance ${num(r.importance)}` },
            h("span", { class: "imp-track", "aria-hidden": "true" }, h("span", { class: "imp-fill", style: { display: "block", width: `${(imp * 100).toFixed(1)}%` } })),
            `importance ${Number(num(r.importance).toFixed(2))}`,
          ),
          isNum(r.score) ? h("span", { class: "score sp", title: "BM25 relevance score" }, `score ${r.score.toFixed(2)}`) : null,
        ),
        h("p", { class: "mem-text" }, highlight(r.text, st.q)),
        Array.isArray(r.tags) && r.tags.length ? h("div", { class: "mem-tags" }, r.tags.map((t) => h("span", { class: "hashtag" }, `#${t}`))) : null,
        h(
          "div",
          { class: "mem-foot" },
          h("span", { title: fmtFull(r.updatedAt) }, `updated ${fmtAgo(r.updatedAt)}`),
          h("span", { title: fmtFull(r.createdAt) }, `created ${fmtDateTime(r.createdAt)}`),
          h("span", null, `${fmtInt(num(r.accessCount))} recall${num(r.accessCount) === 1 ? "" : "s"}`),
          h("span", { class: "mono", title: r.id }, shortId(r.id)),
        ),
      );
    }),
  );
}

// ===========================================================================
// Page: Budgets
// ===========================================================================

function budgetsPage() {
  return createPage({
    key: "budgets",
    nav: "budgets",
    title: "Budgets",
    fetch: (signal) => getJson("/api/budgets", signal),
    render: renderBudgets,
  });
}

function renderBudgets(pg, d) {
  const limits = (Array.isArray(d?.limits) ? d.limits : []).filter(Boolean);
  const status = (Array.isArray(d?.status) ? d.status : []).filter(Boolean);
  const head = pageHead("Budgets", status.length ? `${status.filter((s) => s.state === "exceeded").length} exceeded · ${status.filter((s) => s.state === "warn").length} warning · ${status.filter((s) => s.state === "ok").length} ok` : null);
  if (typeof d?.error === "string") {
    return [head, h("section", { class: "card" }, emptyState("budgets.json did not load — runs are refused until it is fixed", d.error, "forge budget show"))];
  }
  if (!limits.length && !status.length) {
    return [head, h("section", { class: "card" }, emptyState("No budgets configured", "Add limits (max USD or tokens per run, trace, agent or globally, optionally per day or month) and usage shows up here live."))];
  }
  const order = { exceeded: 0, warn: 1, ok: 2 };
  const usage = card(
    "Live usage",
    "Fill = share of the limit used; the color carries the state",
    status.length ? budgetMeters([...status].sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3) || num(b.pct) - num(a.pct))) : emptyState("No usage recorded against these limits yet", null),
  );
  const byId = new Map(status.map((s) => [s.limitId, s]));
  const WINDOW = { day: "per day", week: "per week", month: "per month", hour: "per hour" };
  const limitsTable = card(
    "Limits",
    plural(limits.length, "limit"),
    h(
      "div",
      { class: "table-wrap" },
      dataTable(
        [{ label: "Limit" }, { label: "Max", r: true }, { label: "Warn at", r: true, cls: "hide-sm" }, { label: "Now", r: true }],
        limits.map((l, i) => {
          const s = l.id ? byId.get(l.id) : undefined;
          const max = [isNum(l.maxUsd) ? fmtUsd(l.maxUsd) : null, isNum(l.maxTokens) ? `${fmtTok(l.maxTokens)} tokens` : null].filter(Boolean);
          const scope = [l.scope, l.agent, l.window ? WINDOW[l.window] ?? l.window : null].filter(Boolean).join(" · ");
          return [
            { v: [h("strong", { class: "cell-title" }, l.id ?? `limit #${i + 1}`), h("span", { class: "cell-sub" }, scope)] },
            max.length ? max.join(" · ") : "—",
            { v: isNum(l.warnAt) ? fmtPct(l.warnAt > 1 ? l.warnAt / 100 : l.warnAt) : "—", cls: "hide-sm" },
            s ? { v: h("span", { class: "now" }, chip(budgetInfo(s.state)), h("span", { class: "pct" }, fmtPct(num(s.pct)))) } : "—",
          ];
        }),
        { caption: "Budget limits" },
      ),
    ),
  );
  return [head, usage, limitsTable];
}

// ===========================================================================
// Page: Agents & workflows
// ===========================================================================

function agentsPage() {
  return createPage({
    key: "agents",
    nav: "agents",
    title: "Agents",
    // Definitions only change on disk; a live refresh would also wipe a half-typed workflow task.
    liveRefresh: false,
    fetch: async (signal) => {
      const [agents, workflows] = await Promise.all([getJson("/api/agents", signal), getJson("/api/workflows", signal)]);
      return { agents, workflows };
    },
    render: renderAgents,
  });
}

function tagList(items, none = "none") {
  const list = (Array.isArray(items) ? items : []).filter((v) => typeof v === "string" && v);
  return list.length ? h("span", { class: "tags" }, list.map((v) => h("span", { class: "tag mono", title: v }, v))) : h("span", { class: "muted" }, none);
}

/** `true` = everything available, `false` = off, a list = only those. */
function allOrList(v, all) {
  if (v === true) return h("span", null, all);
  if (Array.isArray(v) && v.length) return tagList(v);
  return h("span", { class: "muted" }, "off");
}

function renderAgents(pg, d) {
  const A = d?.agents ?? {};
  const W = d?.workflows ?? {};
  const agents = (Array.isArray(A.agents) ? A.agents : []).filter((a) => a && typeof a.name === "string");
  const workflows = (Array.isArray(W.workflows) ? W.workflows : []).filter((w) => w && typeof w.name === "string");
  const enabled = Boolean(A.runsEnabled) && W.runsEnabled !== false;
  const provider = typeof A.provider === "string" ? A.provider : "";
  const head = pageHead("Agents & workflows", [plural(agents.length, "agent"), plural(workflows.length, "workflow"), enabled ? "runs enabled" : "read-only"]);

  const cellK = (k) => h("span", { class: "cell-k", "aria-hidden": "true" }, k);
  const rows = agents.map((a) =>
    h(
      "tr",
      null,
      h(
        "td",
        { class: "c-name" },
        h("a", { class: "strong cell-title", href: `#/runs?agent=${encodeURIComponent(a.name)}`, title: `Show runs of ${a.name}` }, a.name),
        a.description ? h("span", { class: "cell-sub", title: a.description }, a.description) : null,
      ),
      h("td", { class: "c-model" }, cellK("Model"), a.model ? h("span", { class: "mono", title: a.model }, a.model) : h("span", { class: "muted" }, "(default)")),
      h("td", { class: "c-tools" }, cellK("Tools"), tagList(a.tools)),
      h("td", { class: "c-skills" }, cellK("Skills"), allOrList(a.skills, "all")),
      h("td", { class: "c-mem" }, cellK("Memory"), a.memory ? h("span", null, "on") : h("span", { class: "muted" }, "off")),
      h("td", { class: "c-dlg" }, cellK("Delegates"), tagList(a.delegates)),
      h("td", { class: "c-mcp" }, cellK("MCP"), allOrList(a.mcp, "all servers")),
      enabled ? h("td", { class: "c-act r" }, h("a", { class: "btn", href: `#/runs?new=${encodeURIComponent(a.name)}`, "aria-label": `New run with ${a.name}` }, "New run")) : null,
    ),
  );
  const cols = [
    ["Agent", "c-name"],
    ["Model", "c-model"],
    ["Tools", "c-tools"],
    ["Skills", "c-skills"],
    ["Memory", "c-mem"],
    ["Delegates", "c-dlg"],
    ["MCP", "c-mcp"],
    ...(enabled ? [[h("span", { class: "sr-only" }, "Actions"), "c-act"]] : []),
  ];
  const agentsCard = card(
    "Agents",
    h("span", null, "Definitions from ", h("code", null, ".forge/agents/*.md"), " · ", h("span", null, "skills/MCP: all, off or a list")),
    agents.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: ["data", "agents-table", !enabled && "ro"] },
            h("caption", { class: "sr-only" }, "Agents"),
            h("thead", null, h("tr", null, cols.map(([l, c]) => h("th", { scope: "col", class: c }, l)))),
            h("tbody", null, rows),
          ),
        )
      : emptyState("No agents defined", "Add a Markdown file with YAML frontmatter (name, description, tools…) to .forge/agents/.", "forge init --template team"),
  );

  const flowsCard = card(
    "Workflows",
    h("span", null, "Multi-agent DAGs from ", h("code", null, ".forge/workflows/*.yaml"), " · steps run once their dependencies finish · ", h("a", { href: "#/render" }, "Try the cover and card templates →")),
    workflows.length
      ? h("ul", { class: "flow-list" }, workflows.map((w) => flowItem(w, enabled, { pg, models: Array.isArray(W.models) ? W.models.filter((m) => typeof m === "string") : [] })))
      : emptyState("No workflows defined", "Add a YAML file (name, description, nodes with id, agent and deps) to .forge/workflows/.", "forge init --template team"),
  );

  const errs = [...(Array.isArray(A.errors) ? A.errors : []), ...(Array.isArray(W.errors) ? W.errors : [])].filter(Boolean);
  const errCard = errs.length
    ? card(
        `${plural(errs.length, "definition")} failed to load`,
        null,
        h(
          "ul",
          { class: "errlist" },
          errs.map((e) => h("li", { class: "callout tone-critical" }, h("span", { class: "chip-dot" }, icon("cross")), h("div", null, h("strong", { class: "mono" }, e.file ?? "?"), h("p", null, e.message ?? "")))),
        ),
      )
    : null;

  const status = enabled
    ? [h("div", { class: "nr-meta page-meta" }, providerTag(provider), h("span", { class: "muted small" }, "Start a single agent from ", h("a", { href: "#/runs" }, "Runs"), ", or a workflow below.")), providerWarning(provider)]
    : [readOnlyNote()];
  status.push(mcpTrustWarning(A.mcp, agents));
  return [head, ...status, agentsCard, flowsCard, errCard];
}

/** Group workflow nodes into dependency levels: each node sits one level after its deepest dependency. */
function flowLevels(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memo = new Map();
  const level = (n, seen) => {
    if (memo.has(n.id)) return memo.get(n.id);
    if (seen.has(n.id)) return 0; // a cycle: the server refuses to run it; just don't recurse forever
    seen.add(n.id);
    const deps = (Array.isArray(n.deps) ? n.deps : []).map((id) => byId.get(id)).filter(Boolean);
    const l = deps.length ? 1 + Math.max(...deps.map((p) => level(p, seen))) : 0;
    seen.delete(n.id);
    memo.set(n.id, l);
    return l;
  };
  const levels = [];
  for (const n of nodes) (levels[level(n, new Set())] ??= []).push(n);
  return levels.filter(Boolean);
}

function flowItem(w, enabled, ctx = {}) {
  const nodes = (Array.isArray(w.nodes) ? w.nodes : []).filter((n) => n && typeof n.id === "string");
  const levels = flowLevels(nodes);
  const agentsUsed = new Set(nodes.filter((n) => n.agent).map((n) => n.agent));
  const step = (n) => {
    const deps = (Array.isArray(n.deps) ? n.deps : []).filter(Boolean);
    const files = Array.isArray(n.attach) ? n.attach.filter((f) => typeof f === "string") : [];
    const what = n.render ? `${n.render === "cards" ? "renders text cards" : `renders a ${n.render} image`} (no model call)` : files.length ? `attaches ${files.join(", ")} (no model call)` : `agent ${n.agent}`;
    return h(
      "span",
      { class: "flow-step", title: `${n.id}: ${what}${deps.length ? ` · after ${deps.join(", ")}` : " · starts first"}` },
      h("span", { class: "flow-step-id" }, n.id),
      n.render
        ? h("span", { class: "flow-step-agent" }, `render · ${n.render}`)
        : files.length
          ? h("span", { class: "flow-step-agent" }, `attach · ${plural(files.length, "file")}`)
          : n.agent && n.agent !== n.id
            ? h("span", { class: "flow-step-agent" }, n.agent)
            : null,
    );
  };
  const outs = (Array.isArray(w.outputs) ? w.outputs : []).filter((o) => o && typeof o.node === "string");
  return h(
    "li",
    { class: "flow" },
    h("div", { class: "flow-head" }, h("h3", { class: "flow-name mono" }, w.name), h("span", { class: "muted small" }, `${plural(nodes.length, "step")} · ${plural(agentsUsed.size, "agent")}`)),
    w.description ? h("p", { class: "flow-desc" }, w.description) : null,
    outs.length
      ? h(
          "p",
          { class: "flow-outputs" },
          "Final outputs: ",
          outs.map((o, i) => [i ? " · " : "", h("b", null, o.label || o.node), o.label || o.type === "image" ? ` (${[o.label ? o.node : null, o.type === "image" ? "image" : null].filter(Boolean).join(", ")})` : ""]),
        )
      : null,
    h(
      "ol",
      { class: "flow-steps", "aria-label": `Steps of ${w.name}, in dependency order` },
      levels.map((lvl, i) =>
        h(
          "li",
          { class: "flow-level" },
          i ? h("span", { class: "flow-arrow", "aria-hidden": "true" }, "→") : null,
          lvl.length > 1 ? h("span", { class: "flow-par", title: "These steps run in parallel" }, lvl.map(step)) : step(lvl[0]),
        ),
      ),
    ),
    unfinishedRuns(w, enabled),
    enabled ? workflowRunForm(w, ctx) : null,
  );
}

/** How a step of a saved run ended; "transient" = failed with a temporary error on the model API's side. */
const STEP_STATE = {
  ok: { tone: "good", icon: "check", label: "done" },
  error: { tone: "critical", icon: "cross", label: "failed" },
  transient: { tone: "warning", icon: "bang", label: "temporary API error" },
  stopped: { tone: "neutral", icon: "pause", label: "stopped" },
  skipped: { tone: "neutral", icon: "dot", label: "skipped" },
  pending: { tone: "neutral", icon: "dot", label: "not run" },
};

/** Runs of this workflow that stopped part-way (their checkpoints), each with what finished and a resume action. */
function unfinishedRuns(w, canRun = true) {
  const runs = (Array.isArray(w.unfinished) ? w.unfinished : []).filter((u) => u && typeof u.task === "string" && Array.isArray(u.nodes));
  if (!runs.length) return null;
  const item = (u) => {
    const nodes = u.nodes.filter((n) => n && typeof n.id === "string");
    const todo = nodes.filter((n) => n.status !== "ok").length;
    const steps = nodes.map((n) => {
      const state = n.status === "error" && n.errorCode === "backend_transient" ? "transient" : n.status === "error" && n.errorCode === "aborted" ? "stopped" : STEP_STATE[n.status] ? n.status : "pending";
      const info = STEP_STATE[state];
      return chip({ ...info, label: `${n.id}: ${info.label}` }, typeof n.error === "string" ? truncate(n.error, 400) : undefined);
    });
    return h(
      "li",
      { class: "flow-unfinished-item" },
      h("div", { class: "flow-unfinished-head" }, h("span", { class: "flow-unfinished-task", title: u.task }, truncate(u.task, 140)), h("span", { class: "muted small" }, fmtAgo(u.savedAt))),
      h("div", { class: "flow-unfinished-steps" }, steps),
      resumeAction(w.name, u.task, `Retry ${plural(todo, "unfinished step")}`, canRun),
    );
  };
  return h(
    "div",
    { class: "flow-unfinished" },
    h("p", { class: "flow-unfinished-title" }, `Stopped part-way · ${plural(runs.length, "run")} · finished steps are reused`),
    h("ul", { class: "flow-unfinished-list" }, runs.map(item)),
  );
}

function workflowRunForm(w, ctx = {}) {
  const id = `wf-task-${w.name}`;
  // Drafts live on the page: a live refresh re-renders the form without losing what was typed.
  const drafts = ctx.pg ? (ctx.pg.state.wfDrafts ??= new Map()) : new Map();
  const draft = drafts.get(w.name) ?? { task: "", settings: {}, open: false };
  drafts.set(w.name, draft);
  const field = h("input", { class: "input", id, type: "text", name: "task", maxlength: 20000, autocomplete: "off", placeholder: "Task for this workflow…", "aria-describedby": `${id}-msg`, value: draft.task });
  field.addEventListener("input", () => (draft.task = field.value));
  const btn = h("button", { class: "btn btn-primary", type: "submit" }, "Run");
  const msg = formMsg(`${id}-msg`);
  const settings = modelSettings(w, draft, ctx.models ?? []);
  const own = givenText(w, draft);
  const form = h(
    "form",
    { class: "flow-run", novalidate: true, "aria-label": `Run workflow ${w.name}` },
    h("label", { class: "sr-only", for: id }, `Task for workflow ${w.name}`),
    field,
    btn,
    msg.el,
    settings?.el ?? null,
    own?.el ?? null,
  );
  wireStartForm({
    form,
    field,
    btn,
    msg,
    start: (text) => {
      const chosen = settings?.value() ?? {};
      const given = own?.value() ?? {};
      return postJson(`/api/workflows/${encodeURIComponent(w.name)}/runs`, { task: text, ...(Object.keys(chosen).length ? { settings: chosen } : {}), ...(Object.keys(given).length ? { given } : {}) });
    },
    describe: () => ({ workflow: w.name }),
  });
  return form;
}

/**
 * The run form's collapsed "Start from your own text": one agent step (the first by default) gets the text
 * written here and does not run; the steps after it work from that text. Null for a workflow without agent steps.
 */
function givenText(w, draft) {
  const steps = (Array.isArray(w.nodes) ? w.nodes : []).filter((n) => n && typeof n.id === "string" && n.agent);
  if (!steps.length) return null;
  draft.given ??= { step: steps[0].id, text: "", open: false };
  const g = draft.given;
  const sid = `wf-given-step-${w.name}`;
  const tid = `wf-given-text-${w.name}`;
  const select = h("select", { class: "select", id: sid }, steps.map((n) => h("option", { value: n.id, selected: n.id === g.step }, n.id)));
  const area = h("textarea", { class: "input textarea", id: tid, rows: 6, maxlength: 100000, placeholder: "Your own text: this step does not run, the steps after it work from this" });
  area.value = g.text;
  select.addEventListener("change", () => (g.step = select.value));
  area.addEventListener("input", () => (g.text = area.value));
  const d = h(
    "details",
    { class: "ms given", open: g.open },
    h("summary", null, "Start from your own text"),
    h("div", { class: "given-body" }, h("label", { class: "small", for: sid }, "Step"), select, h("label", { class: "small", for: tid }, "Its text"), area),
  );
  d.addEventListener("toggle", () => (g.open = d.open));
  return { el: d, value: () => (g.text.trim() ? { [g.step]: g.text } : {}) };
}

/** What an effort level becomes on a route: "max", "max → sent as high", or null when nothing is sent. */
function effortSentLabel(route, level) {
  if (!route?.efforts || !(level in route.efforts)) return level;
  const sent = route.efforts[level];
  if (sent === null) return null;
  return sent === level ? level : `${level} → sent as ${sent}`;
}

/** "Codex CLI · gpt-5.5" for a route; "Claude Code · its default model" when the CLI picks. */
function routeText(route) {
  if (!route) return "";
  return `${route.label} · ${route.model ? route.model : "its default model"}`;
}

/**
 * The run form's collapsed "Model settings": each agent step with the model and effort its agent
 * runs with, and fields to set either for this run only. Changes are checked against the backend
 * the model goes to (what each effort level is sent as, models it does not run); the server checks
 * again and refuses what cannot work. Null when the server sent no settings (runs off).
 */
function modelSettings(w, draft, models) {
  const nodes = (Array.isArray(w.nodes) ? w.nodes : []).filter((n) => n && typeof n.id === "string" && n.agent && n.settings && typeof n.settings.model === "string");
  if (!nodes.length) return null;
  const listId = "forge-model-list";
  if (!document.getElementById(listId) && models.length) document.body.append(h("datalist", { id: listId }, models.map((m) => h("option", { value: m }))));
  const rows = nodes.map((n) => settingsRow(w, n, draft));
  const changedCount = () => rows.filter((r) => r.changed()).length;
  const summary = h("summary", null, "Model settings", h("span", { class: "muted small ms-count" }));
  const count = summary.querySelector(".ms-count");
  const refreshCount = () => {
    const c = changedCount();
    count.textContent = c ? ` · ${plural(c, "step")} set for this run` : ` · ${plural(nodes.length, "step")} on their agents' settings`;
  };
  rows.forEach((r) => r.onChange(refreshCount));
  refreshCount();
  const el = h(
    "details",
    { class: "ms", open: draft.open },
    summary,
    h(
      "p",
      { class: "muted small ms-help" },
      "For this run only: the workflow and agent files stay as they are. Leave a field empty to keep the agent's. A resumed run goes on with the settings it started with.",
    ),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "data ms-table" },
        h("caption", { class: "sr-only" }, `Model settings of ${w.name}`),
        h("thead", null, h("tr", null, ["Step", "Model", "Effort", "Runs on"].map((l) => h("th", { scope: "col" }, l)))),
        h("tbody", null, rows.map((r) => r.el)),
      ),
    ),
  );
  el.addEventListener("toggle", () => (draft.open = el.open));
  return {
    el,
    value() {
      const out = {};
      for (const r of rows) {
        const v = r.value();
        if (v) out[r.node] = v;
      }
      return out;
    },
  };
}

function settingsRow(w, n, draft) {
  const base = n.settings;
  const saved = (draft.settings[n.id] ??= { model: "", effort: "" });
  const fid = `ms-${w.name}-${n.id}`;
  const listeners = [];
  const model = h("input", {
    class: "input ms-model",
    id: `${fid}-model`,
    type: "text",
    list: "forge-model-list",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: base.model,
    value: saved.model,
    "aria-label": `Model for step ${n.id} (empty: ${base.model})`,
  });
  const effort = h("select", { class: "input ms-effort", id: `${fid}-effort`, "aria-label": `Effort for step ${n.id}` });
  const where = h("div", { class: "ms-route small" });
  let route = base.route;
  const fillEffort = () => {
    const keep = saved.effort;
    const agentLevel = base.effort ? effortSentLabel(base.route, base.effort) : null;
    effort.replaceChildren(h("option", { value: "" }, base.effort ? `agent's: ${agentLevel ?? `${base.effort} (not sent)`}` : "agent's: provider default"));
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      const label = effortSentLabel(route, level);
      // Offline providers send nothing at all: a level is only recorded, so it stays selectable.
      const unsent = label === null && !route?.offline;
      effort.append(h("option", { value: level, disabled: unsent }, label ?? `${level} (${route?.offline ? "recorded, offline" : "not sent"})`));
    }
    // A level the new model would not send is dropped, not quietly kept.
    const opt = [...effort.options].find((o) => o.value === keep);
    if (opt && !opt.disabled) effort.value = keep;
    else {
      effort.value = "";
      saved.effort = "";
    }
  };
  const showRoute = () => {
    const bits = [];
    if (route) {
      bits.push(h("span", null, routeText(route)));
      bits.push(
        route.model && route.known
          ? h("span", { class: "tag", title: "forge's model table lists this model (whether your account can use it is not checked)" }, "known model")
          : route.model
            ? h("span", { class: "tag tag-warn", title: "Not in forge's model table: only the backend can tell whether it exists and your account can use it" }, "unverified")
            : null,
      );
      if (route.rejects) bits.push(h("span", { class: "ms-bad", role: "note" }, route.rejects));
      else {
        if (route.warning) bits.push(h("span", { class: "ms-warn", role: "note" }, route.warning));
        if (route.effortNote) bits.push(h("span", { class: "muted" }, route.effortNote));
      }
    } else bits.push(h("span", { class: "muted" }, "the provider does not say how it serves this model"));
    where.replaceChildren(...bits.filter(Boolean));
  };
  let pending = 0;
  const describe = async () => {
    const typed = model.value.trim();
    saved.model = typed;
    const ask = ++pending;
    if (!typed) {
      route = base.route;
    } else {
      try {
        const res = await getJson(`/api/models/describe?model=${encodeURIComponent(typed)}`);
        if (ask !== pending) return;
        route = res?.route;
      } catch (err) {
        if (ask !== pending) return;
        route = { label: "", rejects: String(err?.message ?? err).replace(/^GET \S+ failed: HTTP \d+ — /, "") };
      }
    }
    fillEffort();
    showRoute();
    paint();
    listeners.forEach((f) => f());
  };
  let timer;
  model.addEventListener("input", () => {
    saved.model = model.value.trim();
    paint();
    listeners.forEach((f) => f());
    clearTimeout(timer);
    timer = setTimeout(describe, 300);
  });
  effort.addEventListener("change", () => {
    saved.effort = effort.value;
    paint();
    listeners.forEach((f) => f());
  });
  const reset = h("button", { class: "btn btn-sm ms-reset", type: "button", title: `Back to ${n.agent}'s settings` }, "Reset");
  reset.addEventListener("click", () => {
    model.value = "";
    saved.model = "";
    saved.effort = "";
    void describe();
  });
  const el = h(
    "tr",
    { class: "ms-row" },
    h("th", { scope: "row" }, h("span", { class: "mono" }, n.id), h("div", { class: "muted small" }, n.agent)),
    h("td", null, model),
    h("td", null, effort),
    h("td", null, where, reset),
  );
  const changed = () => Boolean(saved.model || saved.effort);
  const paint = () => {
    el.classList.toggle("ms-changed", changed());
    reset.hidden = !changed();
  };
  fillEffort();
  showRoute();
  paint();
  if (saved.model) void describe();
  return {
    el,
    node: n.id,
    changed,
    onChange: (f) => listeners.push(f),
    value: () => (changed() ? { ...(saved.model ? { model: saved.model } : {}), ...(saved.effort ? { effort: saved.effort } : {}) } : null),
  };
}

// ===========================================================================
// Page: Evals (suites, saved runs, one run case by case)
// ===========================================================================

const EVAL_CHANGE = {
  improved: { tone: "good", icon: "check", label: "improved" },
  regressed: { tone: "critical", icon: "cross", label: "regressed" },
  pass: { tone: "neutral", icon: "check", label: "still passing" },
  fail: { tone: "warning", icon: "bang", label: "still failing" },
  unchanged: { tone: "neutral", icon: "dot", label: "unchanged" },
  added: { tone: "info", icon: "dot", label: "new" },
  removed: { tone: "neutral", icon: "dot", label: "not run" },
};

/** "3/3" chip: green when every case run passed, red otherwise, gray when nothing ran. */
function evalPassChip(passed, ran, title) {
  const p = num(passed);
  const n = num(ran);
  if (n === 0) return chip({ tone: "neutral", icon: "pause", label: "not run" }, title);
  return chip(p === n ? { tone: "good", icon: "check", label: `${p}/${n} passed` } : { tone: "critical", icon: "cross", label: `${p}/${n} passed` }, title);
}

const evalRan = (t) => num(t?.attempts) - num(t?.skipped);
const evalHref = (suite, id) => `#/evals/${encodeURIComponent(suite ?? "")}/${encodeURIComponent(id ?? "")}`;

function evalsPage(route) {
  const [, suite, runId] = route.parts;
  if (suite && runId) {
    return createPage({
      key: `evals/${suite}/${runId}`,
      nav: "evals",
      title: `Eval ${suite}`,
      fetch: (signal) => getJson(`/api/evals/${encodeURIComponent(suite)}/${encodeURIComponent(runId)}`, signal),
      render: renderEvalRun,
    });
  }
  return createPage({
    key: "evals",
    nav: "evals",
    title: "Evals",
    filter: route.query.get("suite") ?? "",
    fetch: (signal, pg) => getJson(`/api/evals${pg?.filter ? `?suite=${encodeURIComponent(pg.filter)}` : ""}`, signal),
    render: renderEvals,
    update(pg, r) {
      // The server filters: a suite's older runs are beyond the first page of all runs.
      pg.filter = r.query.get("suite") ?? "";
      pg.load();
    },
  });
}

/** Start a suite from the dashboard (control plane): the first click asks, the second runs. */
function evalRunControl(pg, suite, running) {
  if (running) {
    return chip({ tone: "info", icon: "dot", label: `running ${fmtInt(num(running.done))}/${fmtInt(num(running.total))}` }, `started ${fmtAgo(running.startedAt)}${num(running.failed) ? ` · ${fmtInt(running.failed)} failed so far` : ""}`);
  }
  const cases = num(suite.cases);
  const msg = h("span", { class: "eval-run-msg", role: "status" });
  const btn = h("button", { class: "btn", type: "button", "aria-label": `Run the ${suite.name} suite` }, "Run");
  let armed = false;
  let timer;
  const disarm = () => {
    armed = false;
    btn.textContent = "Run";
    btn.classList.remove("btn-primary");
  };
  btn.addEventListener("click", async () => {
    if (!armed) {
      // A run spends model tokens on every case: ask once more.
      armed = true;
      btn.textContent = `Run ${plural(cases, "case")}?`;
      btn.classList.add("btn-primary");
      timer = setTimeout(disarm, 4000);
      return;
    }
    clearTimeout(timer);
    btn.disabled = true;
    btn.textContent = "Starting…";
    try {
      const r = await postJson(`/api/evals/${encodeURIComponent(suite.name)}/runs`, {});
      msg.textContent = `started · ${plural(num(r?.cases), "case run")}`;
      pg.load({ refresh: true });
    } catch (err) {
      msg.textContent = startErrorText(err);
      btn.disabled = false;
      disarm();
    }
  });
  return h("span", { class: "eval-run" }, btn, msg);
}

function renderEvals(pg, d) {
  const suites = (Array.isArray(d?.suites) ? d.suites : []).filter((s) => s && typeof s.name === "string");
  const runs = (Array.isArray(d?.runs) ? d.runs : []).filter((r) => r && typeof r.id === "string");
  const errors = (Array.isArray(d?.errors) ? d.errors : []).filter(Boolean);
  const total = isNum(d?.totalRuns) ? d.totalRuns : runs.length;
  const head = pageHead("Evals", [plural(suites.length, "suite"), pg.filter ? `${plural(total, "run")} of ${pg.filter}` : plural(total, "saved run")]);
  const problems = errors.length
    ? h(
        "div",
        { class: "callout tone-warning", role: "status" },
        h("span", { class: "chip-dot" }, icon("bang")),
        h("div", null, h("strong", null, `${plural(errors.length, "suite file")} could not be read`), errors.map((e) => h("p", null, h("code", null, e.file), ` ${e.message}`))),
      )
    : null;
  if (!suites.length && !runs.length) {
    return [
      head,
      problems,
      h(
        "section",
        { class: "card" },
        emptyState("No eval suites yet", "Add YAML suites to .forge/evals/ — tasks with checks such as contains, toolCalled, maxCostUsd or an LLM judge — then run one. Pass rates, cost and tokens of every run show up here.", "forge eval run <suite>"),
      ),
    ];
  }
  const canRun = Boolean(d?.runsEnabled);
  const running = (Array.isArray(d?.running) ? d.running : []).filter((r) => r && typeof r.suite === "string");
  const failed = (Array.isArray(d?.failed) ? d.failed : []).filter((f) => f && typeof f.suite === "string" && typeof f.error === "string");
  const suitesCard = card(
    "Suites",
    h("span", null, "From ", h("code", null, ".forge/evals/*.yaml"), " · latest run of each", canRun ? " · Run starts one in the background" : ""),
    suites.length
      ? h(
          "div",
          { class: "table-wrap" },
          dataTable(
            [
              { label: "Suite" },
              { label: "Cases", r: true, cls: "hide-sm" },
              { label: "Latest run" },
              { label: "Cost", r: true },
              { label: "Tokens", r: true, cls: "hide-sm" },
              { label: "Runs", r: true, cls: "hide-sm" },
              ...(canRun || running.length ? [{ label: h("span", { class: "sr-only" }, "Actions") }] : []),
            ],
            suites.map((s) => {
              const last = s.lastRun;
              const count = isNum(s.runCount) ? s.runCount : runs.filter((r) => r.suite === s.name).length;
              return [
                {
                  v: [
                    h("strong", { class: "cell-title" }, s.name),
                    s.description ? h("span", { class: "cell-sub", title: s.description }, s.description) : null,
                    ...failed
                      .filter((f) => f.suite === s.name)
                      .map((f) => h("span", { class: "cell-sub eval-failed", title: f.error }, chip({ tone: "critical", icon: "cross", label: "dashboard run failed" }), ` ${f.error.length > 140 ? `${f.error.slice(0, 140)}…` : f.error}`)),
                  ],
                },
                { v: fmtInt(num(s.cases)), cls: "hide-sm" },
                last
                  ? { v: h("a", { class: "eval-last", href: evalHref(s.name, last.id), title: fmtFull(last.startedAt) }, evalPassChip(last.totals?.passed, evalRan(last.totals)), h("span", { class: "muted" }, ` ${fmtAgo(last.startedAt)}`)) }
                  : { v: h("span", { class: "muted" }, "never run") },
                last ? evalCost(last.totals) : "—",
                { v: last ? fmtTok(num(last.totals?.tokens)) : "—", cls: "hide-sm" },
                { v: count ? h("a", { href: `#/evals?suite=${encodeURIComponent(s.name)}` }, fmtInt(count)) : "0", cls: "hide-sm" },
                ...(canRun || running.length ? [{ v: canRun || running.some((x) => x.suite === s.name) ? evalRunControl(pg, s, running.find((x) => x.suite === s.name)) : "", cls: "r" }] : []),
              ];
            }),
            { caption: "Eval suites" },
          ),
        )
      : emptyState("No suite files", "Saved runs are listed below; their suite files are gone.", null),
  );
  const shown = pg.filter ? runs.filter((r) => r.suite === pg.filter) : runs;
  const more = total > shown.length ? ` · newest ${fmtInt(shown.length)} of ${fmtInt(total)}` : "";
  const runsCard = card(
    pg.filter ? `Runs of ${pg.filter}` : "Runs",
    pg.filter ? h("span", null, h("a", { href: "#/evals" }, "Show all suites"), more) : `Newest first · cost includes the judge${more}`,
    shown.length
      ? h(
          "div",
          { class: "table-wrap" },
          dataTable(
            [{ label: "Run" }, { label: "Result" }, { label: "Settings", cls: "hide-sm" }, { label: "Cost", r: true }, { label: "Tokens", r: true, cls: "hide-sm" }, { label: "Time", r: true, cls: "hide-sm" }, { label: "Started", r: true }],
            shown.map((r) => {
              const t = r.totals ?? {};
              const st = r.settings ?? {};
              const model = st.model ?? (st.provider && st.provider !== "default" ? st.provider : "default model");
              return [
                { v: [h("a", { class: "strong cell-title", href: evalHref(r.suite, r.id) }, r.label ? r.label : shortId(r.id)), h("span", { class: "cell-sub" }, pg.filter ? shortId(r.id) : `${r.suite} · ${shortId(r.id)}`)] },
                { v: [evalPassChip(t.passed, evalRan(t)), num(t.skipped) ? h("span", { class: "muted" }, ` ${fmtInt(t.skipped)} skipped`) : null] },
                { v: h("span", { class: "mono", title: Object.entries(st).map(([k, v]) => `${k}=${v}`).join(" ") }, `${model}${st.context ? ` · ${st.context}` : ""}${num(st.repeat) > 1 ? ` · ×${st.repeat}` : ""}`), cls: "hide-sm" },
                { v: evalCost(t), title: num(t.judgeCostUsd) ? `${fmtUsd(num(t.costUsd))} agents + ${fmtUsd(num(t.judgeCostUsd))} judge` : undefined },
                { v: fmtTok(num(t.tokens)), cls: "hide-sm" },
                { v: fmtDur(num(t.durationMs)), cls: "hide-sm" },
                { v: h("span", { title: fmtFull(r.startedAt) }, fmtAgo(r.startedAt)) },
              ];
            }),
            { caption: "Saved eval runs" },
          ),
        )
      : emptyState(pg.filter ? `No saved runs of ${pg.filter}` : "No saved runs yet", "Run a suite and its result is saved here.", `forge eval run ${pg.filter || "<suite>"}`),
  );
  return [head, problems, suitesCard, runsCard];
}

function evalDelta(base, head) {
  if (!isNum(base) || !isNum(head) || base === 0) return "";
  const d = (head - base) / base;
  return ` (${d > 0 ? "+" : d < 0 ? "−" : "±"}${fmtPct(Math.abs(d))})`;
}

function renderEvalRun(pg, d) {
  const r = d?.run ?? {};
  const t = r.totals ?? {};
  const cases = (Array.isArray(r.cases) ? r.cases : []).filter((c) => c && typeof c.id === "string");
  const st = r.settings ?? {};
  const repeat = num(st.repeat) || 1;
  const head = pageHead(`${r.suite ?? "Eval"} · ${r.label ? r.label : shortId(r.id)}`, [
    h("a", { href: `#/evals?suite=${encodeURIComponent(r.suite ?? "")}` }, "All runs of this suite"),
    h("span", { title: fmtFull(r.startedAt) }, fmtDateTime(r.startedAt)),
    h("span", { class: "mono", title: r.id }, shortId(r.id)),
  ]);
  const ran = evalRan(t);
  const kpis = h(
    "div",
    { class: "kpis" },
    kpi("Passed", ran ? `${fmtInt(num(t.passed))}/${fmtInt(ran)}` : "—", ran ? `${fmtPct(num(t.passRate))} pass rate${num(t.skipped) ? ` · ${fmtInt(t.skipped)} skipped` : ""}` : r.stopped ?? null),
    kpi(
      "Agent cost",
      fmtUsd(num(t.costUsd)),
      Array.isArray(r.unpriced) && r.unpriced.length
        ? `incomplete: no price for ${r.unpriced.map(String).join(", ")} (.forge/pricing.json)`
        : ran
          ? `${fmtUsd(num(t.costUsd) / ran)} per case run`
          : null,
    ),
    kpi("Judge cost", fmtUsd(num(t.judgeCostUsd)), num(t.judgeCostUsd) ? "graded by a model" : "no judge checks run"),
    kpi("Tokens", fmtTok(num(t.tokens)), ran ? `${fmtTok(num(t.tokens) / ran)} per case run` : null),
    kpi("Duration", fmtDur(num(t.durationMs)), `concurrency ${fmtInt(num(st.concurrency) || 1)}`),
  );
  const settings = card(
    "Settings",
    r.stopped ? `Stopped early: ${r.stopped}` : null,
    h("div", { class: "tags eval-settings" }, Object.entries(st).map(([k, v]) => h("span", { class: "tag mono" }, `${k}=${v}`))),
  );
  const cmp = d?.comparison;
  const cmpCard = cmp
    ? card(
        "Compared with an earlier run",
        h(
          "span",
          null,
          "Earlier run that ran these cases: ",
          h("a", { href: evalHref(r.suite, cmp.base?.id) }, cmp.base?.label ?? shortId(cmp.base?.id)),
          ` · ${fmtAgo(cmp.base?.startedAt)}`,
          Array.isArray(d?.settingsDiff) && d.settingsDiff.length ? ` · configured differently: ${d.settingsDiff.map(String).join(", ")}` : "",
        ),
        h(
          "div",
          { class: "stats eval-cmp" },
          stat("Pass rate", `${fmtPct(num(cmp.common?.base?.passRate))} → ${fmtPct(num(cmp.common?.head?.passRate))}`),
          stat("Cost", `${fmtUsd(num(cmp.common?.base?.costUsd))} → ${fmtUsd(num(cmp.common?.head?.costUsd))}${evalDelta(cmp.common?.base?.costUsd, cmp.common?.head?.costUsd)}`),
          stat("Tokens", `${fmtTok(num(cmp.common?.base?.tokens))} → ${fmtTok(num(cmp.common?.head?.tokens))}${evalDelta(cmp.common?.base?.tokens, cmp.common?.head?.tokens)}`),
          stat("Cases", `${fmtInt(num(cmp.improved))} improved · ${fmtInt(num(cmp.regressed))} regressed`),
        ),
        h(
          "div",
          { class: "table-wrap" },
          dataTable(
            [{ label: "Case" }, { label: "Change" }, { label: "Before → after" }, { label: "Cost", r: true, cls: "hide-sm" }, { label: "Tokens", r: true, cls: "hide-sm" }],
            (Array.isArray(cmp.cases) ? cmp.cases : []).filter(Boolean).map((c) => [
              h(
                "span",
                null,
                h("span", { class: "mono" }, c.id),
                // A workflow case in both runs: what each delivered, side by side.
                c.base?.workflowOutputs && c.head?.workflowOutputs && typeof c.base.traceId === "string" && typeof c.head.traceId === "string"
                  ? [" ", evalCompareLink(c)]
                  : null,
              ),
              chip(EVAL_CHANGE[c.change] ?? { tone: "neutral", icon: "dot", label: String(c.change) }),
              `${c.base ? `${c.base.passed}/${c.base.attempts}` : "—"} → ${c.head ? `${c.head.passed}/${c.head.attempts}` : "—"}`,
              { v: c.base && c.head ? `${fmtUsd(c.base.avgCostUsd)} → ${fmtUsd(c.head.avgCostUsd)}` : "—", cls: "hide-sm" },
              { v: c.base && c.head ? `${fmtTok(c.base.avgTokens)} → ${fmtTok(c.head.avgTokens)}${evalDelta(c.base.avgTokens, c.head.avgTokens)}` : "—", cls: "hide-sm" },
            ]),
            { caption: "Case-by-case comparison with the previous run" },
          ),
        ),
      )
    : null;
  const failing = cases.filter((c) => c.status !== "skipped" && !c.pass).length;
  const casesCard = card(
    "Cases",
    failing ? `${plural(failing, "case run")} failed · failed checks are listed first` : "Every check of every case passed",
    cases.length
      ? h(
          "ul",
          { class: "eval-cases" },
          cases.map((c) => {
            const u = usageOf(c.usage);
            const checks = (Array.isArray(c.checks) ? c.checks : []).filter(Boolean);
            const ordered = [...checks.filter((x) => !x.pass && !x.skipped), ...checks.filter((x) => x.skipped), ...checks.filter((x) => x.pass)];
            const tools = Object.entries(c.tools ?? {}).filter(([, n]) => num(n) > 0);
            const notRun = Object.entries(c.toolsNotRun ?? {}).filter(([, n]) => num(n) > 0);
            const name = repeat > 1 ? `${c.id} #${c.attempt}` : c.id;
            return h(
              "li",
              { class: ["eval-case", c.status === "skipped" ? "is-skipped" : c.pass ? "is-pass" : "is-fail"] },
              h(
                "div",
                { class: "eval-case-head" },
                h("strong", { class: "mono" }, name),
                c.status === "skipped" ? chip({ tone: "neutral", icon: "pause", label: "skipped" }, c.error) : chip(c.pass ? { tone: "good", icon: "check", label: "pass" } : { tone: "critical", icon: "cross", label: "fail" }),
                c.status && c.status !== "ok" && c.status !== "skipped" ? chip(statusInfo(c.status)) : null,
                h("span", { class: "muted" }, `${c.agent ?? ""}${c.model ? ` · ${c.model}` : ""}`),
                h("span", { class: "eval-case-stats" }, `${fmtUsd(num(c.costUsd))}${c.judge ? ` + judge ${fmtUsd(num(c.judge.costUsd))}` : ""} · ${fmtTok(promptTokens(u) + u.outputTokens)} tokens · ${fmtDur(num(c.durationMs))}`),
                // A case that ran a workflow opens on what it delivered.
                c.traceId ? h("a", { href: Array.isArray(c.outputs) && c.outputs.length ? outputsHref(c.traceId) : traceHref(c.traceId), class: "jump" }, Array.isArray(c.outputs) && c.outputs.length ? "Final outputs →" : "Trace →") : null,
              ),
              c.status === "skipped"
                ? h("p", { class: "muted" }, c.error ?? "skipped")
                : h(
                    "ul",
                    { class: "eval-checks" },
                    ordered.map((x) =>
                      h(
                        "li",
                        { class: x.skipped ? "is-skipped" : x.pass ? "is-pass" : "is-fail" },
                        h("span", { class: "chip-dot", "aria-hidden": "true" }, icon(x.skipped ? "pause" : x.pass ? "check" : "cross")),
                        h("span", { class: "sr-only" }, x.skipped ? "skipped: " : x.pass ? "passed: " : "failed: "),
                        h("span", null, x.detail),
                      ),
                    ),
                  ),
              tools.length ? h("div", { class: "tags" }, h("span", { class: "muted" }, "Tools: "), tools.map(([n, k]) => h("span", { class: "tag mono" }, num(k) > 1 ? `${n} ×${k}` : n))) : null,
              notRun.length
                ? h(
                    "div",
                    { class: "tags", title: "Calls that did not run: denied (no --yes), unknown tool, or input cut off" },
                    h("span", { class: "muted" }, "Not run: "),
                    notRun.map(([n, k]) => h("span", { class: "tag mono" }, num(k) > 1 ? `${n} ×${k}` : n)),
                  )
                : null,
              c.error && c.status !== "skipped" ? h("p", { class: "muted" }, c.error) : null,
              c.output ? keptDetails(pg, `eval-out:${c.id}:${c.attempt}`, `Answer (${fmtInt(String(c.output).length)} chars)`, h("pre", { class: "code" }, c.output), "output") : null,
            );
          }),
        )
      : emptyState("No cases in this run", null, null),
  );
  return [head, kpis, cmpCard, casesCard, settings];
}

// ===========================================================================
// Page: Integrations (MCP both ways, plugins, project instructions)
// ===========================================================================

function integrationsPage() {
  return createPage({
    key: "integrations",
    nav: "integrations",
    title: "Integrations",
    // Configuration only changes on disk.
    liveRefresh: false,
    fetch: (signal) => getJson("/api/integrations", signal),
    render: renderIntegrations,
  });
}

/** POSIX shell quoting for a path shown in a command to copy. */
function shq(s) {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`;
}

function renderIntegrations(pg, d) {
  const root = typeof d?.root === "string" ? d.root : "";
  const mcp = d?.mcp && typeof d.mcp === "object" ? d.mcp : null;
  const servers = (Array.isArray(mcp?.servers) ? mcp.servers : []).filter((x) => x && typeof x.name === "string");
  const plugins = (Array.isArray(d?.plugins) ? d.plugins : []).filter((x) => x && typeof x.name === "string");
  const readers = (Array.isArray(d?.projectInstructions) ? d.projectInstructions : []).filter((x) => x && typeof x.agent === "string");
  const head = pageHead("Integrations", [
    `${plural(servers.length, "MCP server")}`,
    `${plural(plugins.length, "plugin")}`,
    readers.length ? `${plural(readers.length, "agent")} reading project instructions` : null,
  ]);

  const desktop = JSON.stringify({ mcpServers: { forge: { command: "forge", args: ["mcp", "serve", "--root", root] } } }, null, 2);
  const serve = card(
    "Use this workspace from other tools",
    "forge mcp serve: agents, workflows, memory, skills and costs as MCP tools — runs count against these budgets",
    h("p", { class: "muted small" }, "Claude Code:"),
    h("pre", { class: "code" }, `claude mcp add forge -- forge mcp serve --root ${shq(root)}`),
    h("p", { class: "muted small" }, "Claude Desktop, Cursor and other clients with a JSON config:"),
    h("pre", { class: "code" }, desktop),
    h("p", { class: "muted small" }, "Side-effecting tools stay off unless the server is started with --yes. Details: docs/ECOSYSTEM.md."),
  );

  const mcpCard = card(
    "MCP servers forge's agents use",
    mcp ? `${mcp.file} · ${mcp.trusted ? "trusted" : "not trusted yet"}` : "none configured",
    mcp?.error
      ? emptyState("The MCP config did not load", mcp.error, "forge mcp list")
      : servers.length
        ? h(
            "div",
            { class: "table-wrap" },
            dataTable(
              [{ label: "Server" }, { label: "Runs" }, { label: "Status", r: true }],
              servers.map((x) => [
                { v: h("strong", { class: "cell-title mono" }, x.name) },
                { v: h("span", { class: "mono small" }, x.transport === "http" ? x.url ?? "" : [x.command ?? "", ...(Array.isArray(x.args) ? x.args : [])].join(" ")) },
                { v: mcp.trusted ? chip({ tone: "good", icon: "check", label: "trusted" }) : chip({ tone: "warning", icon: "bang", label: "not trusted" }, "Servers start only once the config is trusted: review it, then forge mcp trust") },
              ]),
              { caption: "MCP servers" },
            ),
          )
        : emptyState("No MCP servers configured", "Add a well-known one by id, or your own.", "forge mcp catalog"),
    mcp && !mcp.trusted && servers.length ? h("p", { class: "muted small" }, "Review what each server runs, then: ", h("code", { class: "cmd" }, "forge mcp trust")) : null,
  );

  const pluginCard = card(
    "Plugins",
    "Claude Code plugins installed with forge plugin add",
    typeof d?.pluginsError === "string"
      ? emptyState(".forge/plugins.json did not load", d.pluginsError, "forge plugin list")
      : plugins.length
        ? h(
            "div",
            { class: "table-wrap" },
            dataTable(
              [{ label: "Plugin" }, { label: "From", cls: "hide-sm" }, { label: "Skills", r: true }, { label: "Agents", r: true }, { label: "MCP", cls: "hide-sm" }, { label: "Files", r: true }],
              plugins.map((x) => [
                { v: [h("strong", { class: "cell-title" }, `${x.name}${x.version ? ` ${x.version}` : ""}`), x.description ? h("span", { class: "cell-sub", title: x.description }, x.description) : null] },
                { v: h("span", { class: "mono small", title: x.commit ? `commit ${x.commit}` : x.source }, x.marketplace ? `${x.marketplace} marketplace` : x.source), cls: "hide-sm" },
                fmtInt(num(x.skills)),
                fmtInt(num(x.agents)),
                { v: tagList(x.mcpServers, "—"), cls: "hide-sm" },
                {
                  v:
                    num(x.changed) || num(x.missing)
                      ? chip({ tone: "warning", icon: "bang", label: [num(x.changed) ? `${num(x.changed)} changed` : null, num(x.missing) ? `${num(x.missing)} missing` : null].filter(Boolean).join(", ") }, `forge plugin update ${x.name} puts them back`)
                      : chip({ tone: "good", icon: "check", label: "as installed" }),
                },
              ]),
              { caption: "Installed plugins" },
            ),
          )
        : emptyState("No plugins installed", "Claude Code plugins and marketplaces install as forge skills, agents and MCP servers.", "forge plugin add <folder | git URL | marketplace>"),
  );

  const instructions = card(
    "Project instructions",
    "AGENTS.md / CLAUDE.md in the prompt of agents with projectInstructions",
    readers.length
      ? h(
          "div",
          { class: "table-wrap" },
          dataTable(
            [{ label: "Agent" }, { label: "Reads" }],
            readers.map((x) => [
              { v: h("strong", { class: "cell-title" }, x.agent) },
              { v: x.file ? h("span", { class: "mono" }, x.file) : chip({ tone: "warning", icon: "bang", label: x.problem ?? "nothing found" }) },
            ]),
            { caption: "Agents reading project instructions" },
          ),
        )
      : emptyState("No agent reads AGENTS.md or CLAUDE.md", "Add projectInstructions: true to an agent definition to give it the project's standing instructions."),
  );
  return [head, serve, mcpCard, pluginCard, instructions];
}

// ===========================================================================
// Not found
// ===========================================================================

function notFoundPage(route) {
  return createPage({
    key: "404",
    nav: "",
    title: "Not found",
    fetch: async () => null,
    render: () => h("section", { class: "card" }, emptyState("Page not found", `Nothing lives at #/${route.parts.join("/")}.`), h("p", { class: "empty" }, h("a", { href: "#/" }, "Back to the overview"))),
  });
}

// ===========================================================================
// Page: Covers & cards — the workflow render templates on your own text
// ===========================================================================

const STUDIO_KEY = "agent-forge.render";
const STUDIO_SIZES = [
  ["1080x1440", "1080×1440 · 3:4 post"],
  ["1080x1080", "1080×1080 · square"],
  ["1080x1920", "1080×1920 · 9:16 story"],
  ["1200x630", "1200×630 · link preview"],
];
const STUDIO_THEMES = ["warm", "cool", "mint", "dark", "mono"];
const STUDIO_DEFAULTS = {
  template: "cards",
  text: "- Every agent's cost, at a glance\n- Budgets stop runaway runs\n- Re-run one failed step, reuse the rest\n- Covers and cards drawn without a model call\n- Runs locally: nothing is uploaded",
  title: "What agent-forge does",
  subtitle: "",
  kicker: "Open source",
  footer: "github.com/steinsgo/agent-forge",
  theme: "warm",
  brand: false,
  accent: "#ff2442",
  size: "1080x1440",
  logo: "",
};

function studioPage(route) {
  return createPage({
    key: `render?${route?.query.toString() ?? ""}`,
    nav: "agents",
    title: "Covers & cards",
    // Nothing to refresh: the page draws what is typed into it.
    liveRefresh: false,
    fetch: async () => null,
    // "Make cards" on a workflow run's text output: ?trace=<id>&node=<step> fills in that text.
    from: { trace: route?.query.get("trace") ?? "", node: route?.query.get("node") ?? "", step: route?.query.get("from") ?? "" },
    controls: (pg) => studio(pg),
    render: () => null,
    destroy: (pg) => {
      // A drawing still waited for (typing's pause, a logo being read, a run's text loading) is not made.
      if (pg.studio) pg.studio.dead = true;
      clearTimeout(pg.studio?.timer);
      pg.studio?.abort?.abort();
      for (const u of pg.studio?.urls ?? []) URL.revokeObjectURL(u);
    },
  });
}

function studioSaved() {
  try {
    const raw = JSON.parse(localStorage.getItem(STUDIO_KEY) ?? "null");
    if (!raw || typeof raw !== "object") return { ...STUDIO_DEFAULTS };
    const out = { ...STUDIO_DEFAULTS };
    for (const k of Object.keys(STUDIO_DEFAULTS)) if (typeof raw[k] === typeof STUDIO_DEFAULTS[k]) out[k] = raw[k];
    if (!["cover", "cards"].includes(out.template)) out.template = STUDIO_DEFAULTS.template;
    return out;
  } catch {
    return { ...STUDIO_DEFAULTS };
  }
}

/**
 * The page's look as a render step for a workflow file (indented as under `nodes:`). A cover's title and
 * subtitle come from the step it draws from, so they are left out; text fields are JSON-quoted (valid YAML).
 */
function studioStep(v, o) {
  const q = (s) => JSON.stringify(s);
  const name = (s) => (/^[A-Za-z0-9_-]+$/.test(s) ? s : q(s));
  const from = name(o.from);
  const fields = [];
  if (v.template === "cover") fields.push(`        # title, subtitle: from ${o.from}'s JSON answer (set them here to fix them)`);
  else if (v.title.trim()) fields.push(`        title: ${q(v.title.trim())}`);
  if (v.kicker.trim()) fields.push(`        kicker: ${q(v.kicker.trim())}`);
  if (v.footer.trim()) fields.push(`        footer: ${q(v.footer.trim())}`);
  fields.push(`        theme: ${v.theme}`);
  if (v.brand) fields.push(`        accent: ${q(v.accent.toUpperCase())}`);
  if (v.logo) fields.push(`        logo: ${q(o.logoName || "logo.png")}   # the file's path in the workspace`);
  return [`  - id: ${v.template === "cover" ? "cover" : "cards"}`, `    deps: [${from}]`, "    render:", `      template: ${v.template}`, `      from: ${from}`, `      size: ${v.size}`, "      fields:", ...fields].join("\n");
}

/** A step's JSON answer pasted in as the whole text (bare or fenced), as the server reads it. */
function wholeJson(text) {
  const t = text.trim();
  const fenced = /^```[ \t]*[A-Za-z0-9_-]*[ \t]*\n([\s\S]*?)\n?[ \t]*```$/.exec(t);
  const body = (fenced ? fenced[1] : t).trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return false;
  try {
    const v = JSON.parse(body);
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** The same look as a `forge render` command line (POSIX shell quoting; the text in a file, a JSON answer as --spec). */
function studioCommand(v, o) {
  const sh = (s) => (/^[A-Za-z0-9_.,:/@+=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
  const args = ["forge", "render", v.template];
  if (v.template === "cards") args.push(...(wholeJson(v.text) || (o.asStep && jsonIn(v.text)) ? ["--spec", "answer.json"] : ["--text", "post.md"]));
  // --flag=value: a value that starts with "-" is not read as another flag.
  const add = (flag, value) => {
    if (value.trim()) args.push(`--${flag}=${sh(value.trim())}`);
  };
  add("title", v.title);
  if (v.template === "cover") add("subtitle", v.subtitle);
  add("kicker", v.kicker);
  add("footer", v.footer);
  args.push("--theme", v.theme);
  if (v.brand) args.push(`--accent=${sh(v.accent.toUpperCase())}`);
  args.push("--size", v.size);
  if (v.logo) args.push(`--logo=${sh(o.logoName || "logo.png")}`);
  return args.join(" ");
}

/** Whether a text holds a JSON object as a step's answer does (bare, fenced, or after a lead-in), as the server reads it. */
function jsonIn(text) {
  const obj = (s) => {
    try {
      const v = JSON.parse(s);
      return Boolean(v) && typeof v === "object" && !Array.isArray(v);
    } catch {
      return false;
    }
  };
  if (obj(text.trim())) return true;
  for (const m of text.matchAll(/```[A-Za-z0-9_-]*\s*\n([\s\S]*?)```/g)) if (obj((m[1] ?? "").trim())) return true;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start && obj(text.slice(start, end + 1));
}

function studio(pg) {
  const st = studioSaved();
  pg.studio = { urls: [], abort: null, seq: 0, timer: 0, dead: false };
  // The text "Make cards" loaded from a run: kept out of the page's saved draft until it is edited.
  let prefilled = null;
  const ids = (k) => `studio-${k}`;
  const field = (k, label, control, hint) => h("div", { class: "field", "data-field": k }, h("label", { class: "field-label", for: ids(k) }, label), control, hint ? h("p", { class: "muted small studio-hint" }, hint) : null);
  const input = (k, placeholder) => h("input", { class: "input", id: ids(k), name: k, value: st[k], placeholder, autocomplete: "off", spellcheck: "false" });

  const segCover = h("button", { type: "button", "aria-pressed": String(st.template === "cover") }, "Cover");
  const segCards = h("button", { type: "button", "aria-pressed": String(st.template === "cards") }, "Cards");
  const seg = h("div", { class: "seg", role: "group", "aria-label": "Template" }, segCover, segCards);
  const text = h("textarea", { class: "input textarea studio-text", id: ids("text"), name: "text", rows: 9, spellcheck: "false", placeholder: "- First point\n- Second point\n…" });
  text.value = st.text;
  const title = input("title", "Every card's title (a card can have its own in a step's JSON)");
  const subtitle = input("subtitle", "Under the title");
  const kicker = input("kicker", "In the pill: “New · 2 / 5”");
  const footer = input("footer", "An account name or a link");
  const theme = h("select", { class: "select", id: ids("theme"), name: "theme" }, STUDIO_THEMES.map((t) => h("option", { value: t, selected: t === st.theme }, t)));
  const brand = h("input", { type: "checkbox", id: ids("brand"), checked: st.brand });
  const accent = h("input", { type: "color", class: "studio-color", id: ids("accent"), value: /^#[0-9a-f]{6}$/i.test(st.accent) ? st.accent : STUDIO_DEFAULTS.accent, "aria-label": "Brand colour", disabled: !st.brand });
  const size = h("select", { class: "select", id: ids("size"), name: "size" }, STUDIO_SIZES.map(([v, l]) => h("option", { value: v, selected: v === st.size }, l)));
  // A logo: a PNG or SVG file read in the browser, sent with each drawing (the server checks it).
  let logoUri = /^data:image\/(png|svg\+xml);base64,/.test(st.logo) ? st.logo : "";
  const logoInput = h("input", { type: "file", id: ids("logo"), class: "studio-file", accept: "image/png,image/svg+xml" });
  const logoClear = h("button", { type: "button", class: "btn", hidden: !logoUri }, "Remove");
  const msg = formMsg("studio-msg");
  const notes = h("div", { class: "studio-notes", "aria-live": "polite" });
  const images = h("div", { class: "fo-images studio-images" });
  const zipBtn = h("button", { class: "btn", type: "button", hidden: true }, "Download all (.zip)");
  const textField = field("text", "Post text — bullet lines or paragraphs", text, "Headings, code, **marks** and hashtag lines are left out; up to 5 points a card, 18 cards.");
  // The look as a workflow step and as a terminal command, kept in step with the form.
  const stepCode = h("pre", { class: "code studio-code", id: ids("step") });
  const commandCode = h("pre", { class: "code studio-code", id: ids("command") });
  const usage = h(
    "details",
    { class: "studio-use" },
    h("summary", null, "Use this look in a workflow or a terminal"),
    h("p", { class: "muted small" }, "A render step for ", h("code", null, ".forge/workflows/<name>.yaml"), ", under ", h("code", null, "nodes:"), " — ", h("code", null, "from"), " is the step whose text or JSON it draws (see docs/WORKFLOWS.md, render steps):"),
    stepCode,
    h("div", { class: "fo-actions" }, copyButton(() => stepCode.textContent ?? "", "Copy step")),
    h("p", { class: "muted small" }, "From a terminal, with the post's text (or a step's JSON answer) in a file:"),
    commandCode,
    h("div", { class: "fo-actions" }, copyButton(() => commandCode.textContent ?? "", "Copy command")),
  );
  let logoName = "";
  const showUse = () => {
    const v = values();
    // Cards from the run's step "Make cards" came from; a cover from a step answering {"title": …}.
    const from = v.template === "cover" ? "cover-spec" : pg.from?.node || "post";
    stepCode.textContent = studioStep(v, { from, logoName });
    commandCode.textContent = studioCommand(v, { logoName, asStep: prefilled !== null && v.text === prefilled });
  };
  const subtitleField = field("subtitle", "Subtitle", subtitle);
  const titleField = field("title", "Title", title);

  let last = null; // { template, width, height, images: [{ name, svg, url }] }
  const values = () => ({
    template: segCover.getAttribute("aria-pressed") === "true" ? "cover" : "cards",
    text: text.value,
    title: title.value,
    subtitle: subtitle.value,
    kicker: kicker.value,
    footer: footer.value,
    theme: theme.value,
    brand: brand.checked,
    accent: accent.value,
    size: size.value,
    logo: logoUri,
  });
  const showTemplate = (t) => {
    segCover.setAttribute("aria-pressed", String(t === "cover"));
    segCards.setAttribute("aria-pressed", String(t === "cards"));
    textField.hidden = t !== "cards";
    subtitleField.hidden = t !== "cover";
    title.placeholder = t === "cover" ? "The big line" : "Every card's title (optional)";
    showUse();
  };
  showTemplate(st.template);

  const draw = async () => {
    if (pg.studio.dead) return;
    showUse();
    const v = values();
    try {
      localStorage.setItem(STUDIO_KEY, JSON.stringify(prefilled !== null && v.text === prefilled ? { ...v, text: st.text, template: st.template } : v));
    } catch {
      /* private window: the page still works */
    }
    pg.studio.abort?.abort();
    const ctrl = new AbortController();
    pg.studio.abort = ctrl;
    const seq = ++pg.studio.seq;
    // Said here rather than by a request that fails.
    const missing = v.template === "cover" ? (!v.title.trim() ? "The cover needs a title." : "") : !v.text.trim() ? "Paste the post's text: bullet lines or paragraphs." : "";
    if (missing) {
      msg.error(missing);
      return;
    }
    const body = {
      template: v.template,
      size: v.size,
      fields: { title: v.title, kicker: v.kicker, footer: v.footer, theme: v.theme, ...(v.template === "cover" ? { subtitle: v.subtitle } : {}), ...(v.brand ? { accent: v.accent } : {}) },
      ...(v.template === "cards" ? { text: v.text } : {}),
      // The run's text, as loaded: read as the suggested step would read it (a JSON answer after a lead-in too).
      ...(v.template === "cards" && prefilled !== null && v.text === prefilled ? { asStep: true } : {}),
      ...(v.logo ? { logo: v.logo } : {}),
    };
    images.classList.add("is-stale");
    try {
      const res = await fetch("/api/render", {
        method: "POST",
        cache: "no-store",
        signal: ctrl.signal,
        headers: { "content-type": "application/json", accept: "application/json", "x-forge-token": forgeToken() },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (seq !== pg.studio.seq) return;
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : `request failed (${res.status})`);
      for (const u of pg.studio.urls) URL.revokeObjectURL(u);
      pg.studio.urls = [];
      const list = (Array.isArray(data?.images) ? data.images : []).filter((x) => typeof x?.svg === "string" && typeof x?.name === "string");
      last = { template: data.template, width: num(data.width), height: num(data.height), images: list.map((x) => ({ name: x.name, svg: x.svg, url: "" })) };
      images.replaceChildren(
        ...last.images.map((x) => {
          x.url = URL.createObjectURL(new Blob([x.svg], { type: "image/svg+xml" }));
          pg.studio.urls.push(x.url);
          const png = h("button", { class: "btn", type: "button", title: "Drawn by your browser at the image's size, with your system's fonts", "aria-label": `Download ${x.name} as PNG` }, "Download PNG");
          png.addEventListener("click", async () => {
            png.disabled = true;
            msg.clear();
            try {
              await downloadPng(x.url, x.name.replace(/\.svg$/, ".png"), last.width, last.height);
            } catch (err) {
              msg.error(`Could not make a PNG: ${err?.message ?? err}`);
            } finally {
              png.disabled = false;
            }
          });
          const svgBtn = h("button", { class: "btn", type: "button", "aria-label": `Download ${x.name} as SVG` }, "Download SVG");
          svgBtn.addEventListener("click", () => saveBlob(new Blob([x.svg], { type: "image/svg+xml" }), x.name));
          return h(
            "figure",
            { class: "fo-figure" },
            h("img", { src: x.url, alt: `${last.template === "cover" ? "Cover" : `Card ${x.name.replace(/\D+/g, "")}`} preview`, width: last.width, height: last.height }),
            h("figcaption", { class: "muted small" }, `${x.name} · ${last.width}×${last.height}`),
            h("div", { class: "fo-actions fo-fig-actions" }, png, svgBtn),
          );
        }),
      );
      zipBtn.hidden = last.images.length < 2;
      notes.replaceChildren(...(Array.isArray(data?.notes) ? data.notes : []).filter((n) => typeof n === "string").map((n) => h("p", { class: "fo-note" }, n)));
      msg.clear();
    } catch (err) {
      if (err?.name === "AbortError" || seq !== pg.studio.seq) return;
      msg.error(err?.message ?? String(err));
    } finally {
      if (seq === pg.studio.seq) images.classList.remove("is-stale");
    }
  };
  const later = () => {
    showUse();
    clearTimeout(pg.studio.timer);
    pg.studio.timer = setTimeout(draw, 250);
  };
  for (const el of [text, title, subtitle, kicker, footer]) el.addEventListener("input", later);
  for (const el of [theme, size, accent]) el.addEventListener("input", later);
  for (const el of [theme, size]) el.addEventListener("change", later);
  brand.addEventListener("change", () => {
    accent.disabled = !brand.checked;
    later();
  });
  logoInput.addEventListener("change", () => {
    const file = logoInput.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024) {
      msg.error("The logo is larger than 256 KB: it is embedded in every image.");
      logoInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      logoUri = typeof reader.result === "string" ? reader.result : "";
      logoName = file.name;
      logoClear.hidden = !logoUri;
      draw();
    };
    reader.onerror = () => msg.error("Could not read that file.");
    reader.readAsDataURL(file);
  });
  logoClear.addEventListener("click", () => {
    logoUri = "";
    logoName = "";
    logoInput.value = "";
    logoClear.hidden = true;
    draw();
  });
  for (const [btn, t] of [[segCover, "cover"], [segCards, "cards"]]) {
    btn.addEventListener("click", () => {
      showTemplate(t);
      draw();
    });
  }
  zipBtn.addEventListener("click", async () => {
    if (!last || zipBtn.disabled) return;
    zipBtn.disabled = true;
    msg.clear();
    try {
      const enc = new TextEncoder();
      const files = [];
      for (const x of last.images) {
        files.push({ name: x.name, data: enc.encode(x.svg) });
        files.push({ name: x.name.replace(/\.svg$/, ".png"), data: new Uint8Array(await (await pngBlob(x.url, last.width, last.height)).arrayBuffer()) });
      }
      saveBlob(zipBlob(files), `${last.template}.zip`);
    } catch (err) {
      msg.error(`Could not make the .zip: ${err?.message ?? err}`);
    } finally {
      zipBtn.disabled = false;
    }
  });
  const source = h("p", { class: "muted small studio-source", hidden: true });
  if (pg.from?.trace && pg.from?.node) {
    // The text a step of that run ended with (the same text its Final outputs card shows).
    (async () => {
      try {
        const resp = await getJson(`/api/traces/${encodeURIComponent(pg.from.trace)}`);
        const T = prepareTrace(resp, pg.from.trace);
        const wfStart = T.events.find((e) => e.type === "workflow.start");
        const entries = workflowOutputs(T, wfStart, T.events.some((e) => e.type === "workflow.end")).filter((x) => typeof x.text === "string" && x.text.trim());
        const entry = pg.from.step
          ? entries.find((x) => x.node === pg.from.node && x.from === pg.from.step)
          : (entries.find((x) => x.node === pg.from.node) ?? entries.find((x) => x.from === pg.from.node));
        if (!entry) throw new Error(`step ${pg.from.node} of that run has no text output`);
        text.value = entry.text;
        prefilled = entry.text;
        showTemplate("cards");
        source.replaceChildren("Text from ", h("a", { href: `#/trace/${encodeURIComponent(pg.from.trace)}?section=outputs` }, entry.label || entry.node), typeof wfStart?.task === "string" ? ` · ${wfStart.task}` : "");
        source.hidden = false;
      } catch (err) {
        // Said where the source would be (a drawing's own messages replace the form's), and the page goes on.
        source.replaceChildren(`Could not load that run's text: ${err?.message ?? err}`);
        source.classList.add("tone-critical");
        source.hidden = false;
      }
      draw();
    })();
  } else queueMicrotask(draw);

  const brandField = h(
    "div",
    { class: "field", "data-field": "accent" },
    h("span", { class: "field-label" }, "Brand colour"),
    h("div", { class: "studio-brand" }, h("label", { class: "studio-check", for: ids("brand") }, brand, " Use"), accent),
  );
  return h(
    "div",
    null,
    pageHead("Covers & cards", "The render templates of workflow steps, on your own text — nothing is saved and no model is called"),
    h(
      "section",
      { class: "card studio" },
      h(
        "div",
        { class: "studio-form" },
        h("div", { class: "studio-row" }, h("span", { class: "field-label" }, "Template"), seg),
        source,
        textField,
        titleField,
        subtitleField,
        h("div", { class: "studio-grid" }, field("kicker", "Kicker", kicker), field("footer", "Footer", footer), field("theme", "Theme", theme), brandField, field("size", "Size", size)),
        h("div", { class: "field", "data-field": "logo" }, h("label", { class: "field-label", for: ids("logo") }, "Logo — PNG or SVG, at most 256 KB"), h("div", { class: "studio-brand" }, logoInput, logoClear)),
        usage,
      ),
      h("div", { class: "studio-preview" }, h("div", { class: "studio-bar" }, msg.el, zipBtn), notes, images),
    ),
  );
}

// ===========================================================================
// Compare two runs of a workflow
// ===========================================================================

/** What a text difference is made of: a CJK character, a word, a run of spaces, or any other character. */
const DIFF_TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}_]+|\s+|[^]/gu;
/** The largest table a difference is worked out with (a post's lines, then the words of a changed stretch). */
const DIFF_CELLS = 1_500_000;

/** The longest common subsequence of two lists, as steps: ["same" | "del" | "ins", item]. */
function lcsSteps(x, y) {
  const n = x.length;
  const m = y.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  }
  const steps = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      steps.push(["same", x[i]]);
      i++;
      j++;
    } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) steps.push(["del", x[i++]]);
    else steps.push(["ins", y[j++]]);
  }
  while (i < n) steps.push(["del", x[i++]]);
  while (j < m) steps.push(["ins", y[j++]]);
  return steps;
}

/** Myers' O(ND) difference (as in compare.ts): the steps for at most `maxEdits` edits, else undefined. */
function myersSteps(xs, ys, maxEdits) {
  const n = xs.length;
  const m = ys.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits) && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && xs[x] === ys[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return undefined;
  const out = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const t = trace[d];
    const at = (k) => t[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) out.push(["same", xs[--x]]), y--;
    if (x === prevX) out.push(["ins", ys[--y]]);
    else out.push(["del", xs[--x]]);
  }
  while (x > 0 && y > 0) out.push(["same", xs[--x]]), y--;
  return out.reverse();
}

/** Whether two lists of images are the same files, byte for byte. */
async function sameFiles(as, bs) {
  try {
    for (let i = 0; i < as.length; i++) {
      const [x, y] = await Promise.all(
        [as[i], bs[i]].map(async (a) => {
          const res = await fetch(artifactUrl(a), { cache: "no-store" });
          if (!res.ok) throw new Error(String(res.status)); // a file gone is not the same image
          return new Uint8Array(await res.arrayBuffer());
        }),
      );
      if (x.length !== y.length || x.some((byte, j) => byte !== y[j])) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * {@link lcsSteps} on what lies between the two lists' common head and tail (a small change in a long text
 * leaves most of it the same); a middle too large for the table is marked removed and added as a whole.
 */
function lcsTrimmed(x, y) {
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const xs = x.slice(head, x.length - tail);
  const ys = y.slice(head, y.length - tail);
  // A middle too large for the table: few edits are still found quickly (O(ND)); only a rewrite is marked whole.
  const mid = xs.length * ys.length <= DIFF_CELLS ? lcsSteps(xs, ys) : (myersSteps(xs, ys, 2000) ?? [...xs.map((t) => ["del", t]), ...ys.map((t) => ["ins", t])]);
  return [...x.slice(0, head).map((t) => ["same", t]), ...mid, ...x.slice(x.length - tail).map((t) => ["same", t])];
}

/**
 * Where two texts differ: A's text in pieces (same / del) and B's (same / ins). Lines first, then the words
 * (or CJK characters) of each changed stretch; only a changed middle too long for that is marked as a whole.
 */
function textDiff(a, b) {
  const A = [];
  const B = [];
  const put = (side, op, t) => {
    if (!t) return;
    const last = side[side.length - 1];
    if (last && last.op === op) last.t += t;
    else side.push({ op, t });
  };
  if (a === b) {
    put(A, "same", a);
    put(B, "same", b);
    return { a: A, b: B, same: true };
  }
  let dels = "";
  let inss = "";
  const flush = () => {
    const ta = dels.match(DIFF_TOKEN) ?? [];
    const tb = inss.match(DIFF_TOKEN) ?? [];
    if (ta.length && tb.length) {
      for (const [op, t] of lcsTrimmed(ta, tb)) {
        if (op !== "ins") put(A, op, t);
        if (op !== "del") put(B, op, t);
      }
    } else {
      put(A, "del", dels);
      put(B, "ins", inss);
    }
    dels = "";
    inss = "";
  };
  const la = a.split(/(?<=\n)/);
  const lb = b.split(/(?<=\n)/);
  const lines = lcsTrimmed(la, lb);
  for (const [op, line] of lines) {
    if (op === "same") {
      flush();
      put(A, "same", line);
      put(B, "same", line);
    } else if (op === "del") dels += line;
    else inss += line;
  }
  flush();
  return { a: A, b: B, same: false };
}

const compareHref = (a, b) => `#/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`;

function comparePage(route) {
  const a = route?.query.get("a") ?? "";
  const b = route?.query.get("b") ?? "";
  return createPage({
    key: `compare?${route?.query.toString() ?? ""}`,
    nav: "runs",
    title: "Compare runs",
    // Two finished runs, usually: nothing to follow live.
    liveRefresh: false,
    fetch: async (signal) => {
      if (!a || !b) throw new Error("Pick two runs: open a workflow run and use Compare with… on its Final outputs card.");
      const [ra, rb] = await Promise.all([getJson(`/api/traces/${encodeURIComponent(a)}`, signal), getJson(`/api/traces/${encodeURIComponent(b)}`, signal)]);
      return { a: compareSide(prepareTrace(ra, a)), b: compareSide(prepareTrace(rb, b)) };
    },
    render: (_pg, data) => renderCompare(data),
  });
}

/** One run as the compare page shows it: how it ended, what it cost, its steps' settings and its outputs. */
function compareSide(T) {
  const start = T.events.find((e) => e.type === "workflow.start");
  const end = T.events.findLast((e) => e.type === "workflow.end");
  const cost = T.runs.reduce((t, r) => ({ costUsd: t.costUsd + num(r.costUsd), simulatedCostUsd: t.simulatedCostUsd + num(r.simulatedCostUsd), simulatedCalls: t.simulatedCalls + num(r.simulatedCalls), turns: t.turns + num(r.turns) }), { costUsd: 0, simulatedCostUsd: 0, simulatedCalls: 0, turns: 0 });
  const settings = start?.settings && typeof start.settings === "object" ? start.settings : {};
  return {
    T,
    start,
    // Runs started before forge recorded them (or from code that passed none) have no step settings.
    hasSettings: Object.keys(settings).length > 0,
    outputs: start ? workflowOutputs(T, start, Boolean(end)) : [],
    status: end ? (["ok", "stopped"].includes(end.status) ? end.status : "error") : "running",
    cost,
    durationMs: start && end ? Math.max(0, parseTs(end.ts) - parseTs(start.ts)) : undefined,
    setting: (node) => {
      const s = settings[node];
      return s && typeof s.model === "string" ? `${s.model}${typeof s.effort === "string" ? ` · effort ${s.effort}` : ""}` : "";
    },
  };
}

function renderCompare({ a, b }) {
  if (!a.start || !b.start) {
    return h("section", { class: "card" }, pageHead("Compare runs", ""), h("p", { class: "muted" }, `${!a.start ? a.T.traceId : b.T.traceId} is not a workflow run (or its trace is gone): only runs of a workflow can be compared here.`));
  }
  const sides = [a, b];
  const head = (s, name) =>
    h(
      "div",
      { class: "cmp-run" },
      h("div", { class: "cmp-run-name" }, h("span", { class: "cmp-badge" }, name), " ", h("a", { href: outputsHref(s.T.traceId), class: "mono" }, shortId(s.T.traceId)), " ", chip(statusInfo(s.status))),
      h("div", { class: "cmp-task", title: s.start.task ?? "" }, s.start.task ?? ""),
      h("div", { class: "muted small" }, [fmtDateTime(s.start.ts), runCost(s.cost), s.durationMs !== undefined ? fmtDur(s.durationMs) : null].filter(Boolean).flatMap((x, i) => (i ? [" · ", x] : [x]))),
      rerunTag(s.start),
      givenTag(s.start),
    );
  // The steps whose model or effort differ between the runs.
  const nodes = [...new Set([...(a.start.nodes ?? []), ...(b.start.nodes ?? [])])].filter((n) => typeof n === "string");
  const differ = nodes.filter((n) => a.setting(n) !== b.setting(n));
  const unrecorded = [a, b].filter((s) => !s.hasSettings).map((s) => (s === a ? "A" : "B"));
  const settings = unrecorded.length
    ? h("p", { class: "muted small" }, `${unrecorded.join(" and ")} did not record ${unrecorded.length === 1 ? "its" : "their"} steps' model settings (a run started before forge recorded them): not compared.`)
    : differ.length
      ? h("div", { class: "cmp-settings" }, h("span", { class: "field-label" }, "Settings that differ"), h("ul", { class: "plain" }, differ.map((n) => h("li", null, h("span", { class: "mono" }, n), `: ${a.setting(n) || "—"} → ${b.setting(n) || "—"}`))))
      : h("p", { class: "muted small" }, "Every step ran with the same model and effort settings.");
  // Outputs by label (or step), in A's order, then B's extra ones — not by kind: an image output a run
  // could only stand in for with text is still the same output. Unlabelled outputs declared twice on one step
  // in one run (its text and its images) are told apart by kind — as compare.ts pairs them.
  const twice = (s, node) => (Array.isArray(s.start.outputs) ? s.start.outputs : []).filter((d) => d && d.node === node && !d.label).length > 1;
  // A label two outputs of one run share: told apart by their step.
  const shared = (s, label) => (Array.isArray(s.start.outputs) ? s.start.outputs : []).filter((d) => d && d.label === label).length > 1;
  const sharedLabel = (x) => Boolean(x.label && (shared(a, x.label) || shared(b, x.label)));
  // …and when both are on one step (its text and its images under one label), by kind too.
  const sameStep = (s, x) => (Array.isArray(s.start.outputs) ? s.start.outputs : []).filter((d) => d && d.node === x.node && d.label === x.label).length > 1;
  const byKind = (x) => (x.label ? sameStep(a, x) || sameStep(b, x) : twice(a, x.node) || twice(b, x.node));
  const key = (x) => JSON.stringify([x.label || x.node, byKind(x) ? x.type : "", sharedLabel(x) ? x.node : ""]);
  // A row per output: each run's entry, or its first stand-in; a row per stand-in when both runs stood in
  // for it with the same several steps, paired by the step it came from.
  const pairs = [];
  for (const k of new Set([...a.outputs.map(key), ...b.outputs.map(key)])) {
    const la = a.outputs.filter((x) => key(x) === k);
    const lb = b.outputs.filter((x) => key(x) === k);
    const froms = (l) => l.map((x) => String(x.from ?? "")).sort().join("\n");
    if (la.length > 1 && [...la, ...lb].every((x) => x.state === "partial") && froms(la) === froms(lb)) {
      for (const xa of la) pairs.push({ xa, xb: lb.find((x) => x.from === xa.from), standIn: String(xa.from ?? "") });
    } else pairs.push({ xa: la[0], xb: lb[0], standIn: "" });
  }
  const stateNote = (x) => (!x ? "Not declared in this run" : x.state === "final" ? "" : x.state === "partial" ? `Partial: ${x.reason}` : x.reason || x.state);
  // Each cell says which run it is: on a narrow screen B's comes under A's.
  const cellHead = (name, x) => h("div", { class: "cmp-cell-head" }, h("span", { class: "cmp-badge" }, name), stateNote(x) ? h("span", { class: "muted small" }, stateNote(x)) : null);
  // A step a re-run took over from the other run as it was (its files are copied, so their paths differ) —
  // when both runs' output came from that step.
  const reusedFrom = (s, x, o, ox) => x?.ev?.detail === "restored from checkpoint" && x.from === ox?.from && s.start.rerunOf?.traceId === o.T.traceId;
  const rows = pairs.map(({ xa, xb, standIn }) => {
    const x = xa ?? xb;
    const title = `${x.label || x.node}${sharedLabel(x) ? ` (${x.node})` : ""}${standIn ? ` (stand-in from ${standIn})` : ""}`;
    const reused = reusedFrom(b, xb, a, xa) ? " (B reused A's: not run again)" : reusedFrom(a, xa, b, xb) ? " (A reused B's: not run again)" : "";
    let cells;
    let summary = "";
    let checkSame = null;
    const kinds = new Set([xa?.type, xb?.type].filter(Boolean));
    if (kinds.size > 1) {
      // One run has a stand-in of another kind (text for an image): each shown as it is.
      summary = "one run has a stand-in of another kind";
      const cell = (name, xx) =>
        h(
          "div",
          { class: "cmp-cell" },
          cellHead(name, xx),
          xx?.type === "text" ? h("div", { class: "cmp-text" }, xx.text ?? "") : h("div", { class: "cmp-images" }, (xx?.artifacts ?? []).map((img) => imagePreview(img, `${title} in ${name}`))),
        );
      cells = [cell("A", xa), cell("B", xb)];
    } else if (x.type === "text") {
      const ta = typeof xa?.text === "string" ? xa.text : "";
      const tb = typeof xb?.text === "string" ? xb.text : "";
      const d = textDiff(ta, tb);
      summary = d.same ? `same text${reused}` : `${d.b.filter((p) => p.op === "ins").reduce((n, p) => n + [...p.t].length, 0)} characters added, ${d.a.filter((p) => p.op === "del").reduce((n, p) => n + [...p.t].length, 0)} removed`;
      const cell = (name, xx, pieces, mark) => h("div", { class: "cmp-cell" }, cellHead(name, xx), h("div", { class: "cmp-text", "aria-label": `${title} in ${name}` }, pieces.map((p) => (p.op === "same" ? p.t : h(mark, null, p.t)))));
      cells = [cell("A", xa, d.a, "del"), cell("B", xb, d.b, "ins")];
    } else {
      const same = reused || JSON.stringify((xa?.artifacts ?? []).map((i) => i.path)) === JSON.stringify((xb?.artifacts ?? []).map((i) => i.path));
      summary = same && xa?.artifacts?.length ? `the same images${reused}` : `${plural(xa?.artifacts?.length ?? 0, "image")} → ${plural(xb?.artifacts?.length ?? 0, "image")}`;
      // Copied along a chain of re-runs under new paths: the same files, byte for byte, are the same images.
      if (!same && xa?.artifacts?.length && xa.artifacts.length === xb?.artifacts?.length) checkSame = () => sameFiles(xa.artifacts, xb.artifacts);
      const cell = (name, xx) => h("div", { class: "cmp-cell" }, cellHead(name, xx), h("div", { class: "cmp-images" }, (xx?.artifacts ?? []).map((img) => imagePreview(img, `${title} in ${name}`))));
      cells = [cell("A", xa), cell("B", xb)];
    }
    const summaryEl = h("span", { class: "muted small cmp-summary" }, summary);
    checkSame?.().then((s) => {
      if (s) summaryEl.textContent = "the same images (the same files)";
    });
    return h("section", { class: "cmp-output", "aria-label": title }, h("div", { class: "cmp-output-head" }, h("h3", { class: "cmp-output-title" }, title), summaryEl), h("div", { class: "cmp-cols" }, cells));
  });
  return [
    pageHead("Compare runs", a.start.workflow === b.start.workflow ? `Two runs of workflow ${a.start.workflow}: A before, B after` : `Runs of two workflows (${a.start.workflow}, ${b.start.workflow}): outputs are matched by label`),
    h(
      "section",
      { class: "card cmp" },
      h("div", { class: "cmp-cols" }, sides.map((s, i) => head(s, i ? "B" : "A"))),
      h("div", { class: "fo-actions" }, h("a", { class: "btn", href: compareHref(b.T.traceId, a.T.traceId) }, "Swap A and B")),
      settings,
      rows.length ? rows : h("p", { class: "muted" }, "Neither run declares outputs."),
    ),
  ];
}

/**
 * "compare outputs" for a workflow case in two eval runs: the first attempt of each — or, when the case got
 * better or worse over several attempts, an attempt that passed next to one that failed.
 */
function evalCompareLink(c) {
  const pick = (s, want) => (typeof s?.[want] === "string" ? s[want] : s.traceId);
  const [a, b, which] =
    c.change === "regressed"
      ? [pick(c.base, "passedTraceId"), pick(c.head, "failedTraceId"), "an attempt that passed before, one that failed now"]
      : c.change === "improved"
        ? [pick(c.base, "failedTraceId"), pick(c.head, "passedTraceId"), "an attempt that failed before, one that passes now"]
        : [c.base.traceId, c.head.traceId, "the first attempt of each"];
  return h("a", { class: "small", href: compareHref(a, b), title: `This case's outputs in both runs, side by side: ${which}` }, "compare outputs");
}

/**
 * On a finished workflow run's Final outputs card: other runs of the same workflow to compare it with —
 * the run it re-ran first, then the newest. Listed when opened (one request for the runs list).
 */
function compareControl(T, wfStart) {
  if (!wfStart || typeof wfStart.workflow !== "string") return null;
  const list = h("ul", { class: "plain cmp-pick" }, h("li", { class: "muted small" }, "Loading…"));
  const box = h("details", { class: "fo-compare" }, h("summary", null, "Compare with…"), list);
  let loaded = false;
  box.addEventListener("toggle", async () => {
    if (!box.open || loaded) return;
    loaded = true;
    try {
      // The workflow's runs from their traces (a re-run of a render step alone has no agent runs to list).
      const data = await getJson(`/api/workflows/${encodeURIComponent(wfStart.workflow)}/runs`);
      const byTrace = new Map();
      for (const r of Array.isArray(data?.runs) ? data.runs : []) {
        if (!r || typeof r.traceId !== "string" || r.traceId === T.traceId) continue;
        byTrace.set(r.traceId, { traceId: r.traceId, startedAt: typeof r.startedAt === "string" ? r.startedAt : "", task: typeof r.task === "string" ? r.task : "" });
      }
      // The run this one re-ran, listed or not (an older one may be past the newest the server looks at).
      const rerunOf = typeof wfStart.rerunOf?.traceId === "string" ? wfStart.rerunOf.traceId : "";
      if (rerunOf && rerunOf !== T.traceId && !byTrace.has(rerunOf)) byTrace.set(rerunOf, { traceId: rerunOf, startedAt: "", task: "" });
      const others = [...byTrace.values()].sort((x, y) => (x.traceId === rerunOf ? -1 : y.traceId === rerunOf ? 1 : parseTs(y.startedAt) - parseTs(x.startedAt))).slice(0, 20);
      // A is the earlier run, B the later one.
      const mine = parseTs(wfStart.ts);
      list.replaceChildren(
        ...(others.length
          ? others.map((o) =>
              h(
                "li",
                null,
                // A is the earlier run (the run this re-ran always is).
                h("a", { href: o.traceId === rerunOf || parseTs(o.startedAt) <= mine ? compareHref(o.traceId, T.traceId) : compareHref(T.traceId, o.traceId) }, o.startedAt ? fmtDateTime(o.startedAt) : shortId(o.traceId)),
                o.traceId === rerunOf ? h("span", { class: "tag" }, "the run this re-ran") : null,
                h("span", { class: "muted small" }, ` ${o.task.length > 70 ? `${o.task.slice(0, 70)}…` : o.task}`),
              ),
            )
          : [h("li", { class: "muted small" }, `No other run of ${wfStart.workflow} is in the runs list.`)]),
      );
    } catch (err) {
      loaded = false;
      list.replaceChildren(h("li", { class: "muted small" }, `Could not list the runs: ${err?.message ?? err}`));
    }
  });
  return box;
}

// ===========================================================================
// Router
// ===========================================================================

const ROUTES = { "": overviewPage, runs: runsPage, trace: tracePage, agents: agentsPage, skills: skillsPage, memory: memoryPage, budgets: budgetsPage, evals: evalsPage, integrations: integrationsPage, render: studioPage, compare: comparePage };
const main = document.getElementById("main");
let page = null;

function parseHash() {
  const raw = location.hash.replace(/^#/, "");
  const [path, qs] = raw.split("?");
  let parts;
  try {
    parts = (path ?? "").split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    parts = (path ?? "").split("/").filter(Boolean);
  }
  return { parts, query: new URLSearchParams(qs ?? "") };
}

function navigate() {
  const route = parseHash();
  const factory = ROUTES[route.parts[0] ?? ""];
  const key =
    factory === tracePage
      ? `trace/${route.parts[1] ?? ""}`
      : factory === evalsPage && route.parts.length > 1
        ? route.parts.join("/")
        : factory === comparePage || factory === studioPage
          ? // What they show comes from the query (the two runs; the run's text "Make cards" brings).
            `${route.parts[0]}?${route.query.toString()}`
          : (route.parts[0] ?? "") || "overview";
  if (page && page.key === key && factory && page.update) {
    page.update(page, route);
    return;
  }
  if (page && page.key === key && factory) return; // only the query changed (filters sync their own URL)
  page?.destroy();
  tooltip.hide();
  page = (factory ?? notFoundPage)(route);
  main.replaceChildren();
  page.mount(main);
  document.title = `${page.title} · agent-forge`;
  for (const a of document.querySelectorAll(".nav a")) {
    if (a.dataset.nav === page.nav) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  // On narrow screens the nav scrolls sideways: keep the current section in view.
  const nav = document.querySelector(".nav");
  const current = nav?.querySelector('[aria-current="page"]');
  if (nav && current && nav.scrollWidth > nav.clientWidth) {
    const nr = nav.getBoundingClientRect();
    const cr = current.getBoundingClientRect();
    if (cr.right > nr.right) nav.scrollLeft += cr.right - nr.right + 8;
    else if (cr.left < nr.left) nav.scrollLeft -= nr.left - cr.left + 8;
  }
  window.scrollTo(0, 0);
  page.load();
}

// ===========================================================================
// Live updates: SSE with a polling fallback
// ===========================================================================

const live = {
  es: null,
  pollTimer: null,
  refreshTimer: null,
  reconnectTimer: null,
  mode: "connecting",
  reachable: true,
  lastUpdate: 0,
  el: null,
  label: null,
  start() {
    this.el = document.getElementById("live");
    this.label = this.el?.querySelector(".live-label");
    if (typeof EventSource !== "function") {
      this.startPolling();
      return;
    }
    this.connect();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && this.mode === "polling") this.refresh();
    });
  },
  connect() {
    clearTimeout(this.reconnectTimer);
    let es;
    try {
      es = new EventSource("/api/events");
    } catch {
      this.startPolling();
      return;
    }
    this.es = es;
    es.onopen = () => {
      this.stopPolling();
      this.setMode("live");
    };
    es.onmessage = (ev) => this.onMessage(ev.data);
    es.onerror = () => {
      // The browser retries on its own while CONNECTING; poll meanwhile.
      this.startPolling();
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        if (this.es === es) this.es = null;
        this.reconnectTimer = setTimeout(() => this.connect(), 15_000);
      }
    };
  },
  onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;
    finishedNotice(msg);
    const watched = msg.type === "refresh" || msg.type === "run.end" || msg.type === "model.response";
    const sameTrace = page?.traceId && msg.traceId === page.traceId;
    if (watched || sameTrace) this.scheduleRefresh();
  },
  /** Coalesce bursts: at most one refetch per ~500ms, never starved by a steady stream. */
  scheduleRefresh() {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh();
    }, 500);
  },
  refresh() {
    if (!page || page.liveRefresh === false) return;
    if (page.ctrl) {
      this.scheduleRefresh();
      return;
    }
    this.el?.classList.remove("is-tick");
    void this.el?.offsetWidth;
    this.el?.classList.add("is-tick");
    page.load({ refresh: true });
  },
  startPolling() {
    if (this.pollTimer) return;
    this.setMode("polling");
    this.pollTimer = setInterval(() => {
      if (!document.hidden) this.refresh();
    }, 5000);
  },
  stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  },
  markFetched(ok) {
    this.reachable = ok;
    if (ok) this.lastUpdate = Date.now();
    this.paint();
  },
  setMode(mode) {
    this.mode = mode;
    this.paint();
  },
  paint() {
    if (!this.el) return;
    const state = !this.reachable ? "offline" : this.mode;
    const text = { live: "Live", polling: "Polling", offline: "Offline", connecting: "Connecting" }[state];
    const when = this.lastUpdate ? ` Last update ${dfTime.format(this.lastUpdate)}.` : "";
    const title = {
      live: "Live: the page refreshes when runs finish or files change.",
      polling: "Live stream unavailable — refreshing every 5 seconds.",
      offline: "Can't reach the dashboard server.",
      connecting: "Connecting to the live event stream…",
    }[state];
    this.el.dataset.state = state;
    if (this.label) this.label.textContent = text;
    this.el.title = `${title}${when}`;
  },
};

// ===========================================================================
// Theme toggle (auto → light → dark), remembered per browser
// ===========================================================================

const theme = {
  modes: ["auto", "light", "dark"],
  btn: null,
  init() {
    this.btn = document.getElementById("theme");
    let saved = "auto";
    try {
      saved = localStorage.getItem("agent-forge.theme") ?? "auto";
    } catch {
      /* storage unavailable */
    }
    this.apply(this.modes.includes(saved) ? saved : "auto");
    this.btn?.addEventListener("click", () => {
      const next = this.modes[(this.modes.indexOf(this.current) + 1) % this.modes.length];
      this.apply(next);
      try {
        localStorage.setItem("agent-forge.theme", next);
      } catch {
        /* storage unavailable */
      }
    });
  },
  apply(mode) {
    this.current = mode;
    if (mode === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = mode;
    if (!this.btn) return;
    const label = `Color theme: ${mode} (click to change)`;
    this.btn.setAttribute("aria-label", label);
    this.btn.title = label;
    this.btn.replaceChildren(themeIcon(mode));
  },
};

function themeIcon(mode) {
  const s = svg("svg", { width: 16, height: 16, viewBox: "0 0 16 16", "aria-hidden": "true" });
  const stroke = { fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linecap": "round" };
  if (mode === "light") {
    s.append(svg("circle", { cx: 8, cy: 8, r: 3, ...stroke }), svg("path", { d: "M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1", ...stroke }));
  } else if (mode === "dark") {
    s.append(svg("path", { d: "M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z", ...stroke, "stroke-linejoin": "round" }));
  } else {
    s.append(svg("circle", { cx: 8, cy: 8, r: 5.8, ...stroke }), svg("path", { d: "M8 2.2a5.8 5.8 0 0 1 0 11.6z", fill: "currentColor" }));
  }
  return s;
}

// ===========================================================================
// Boot
// ===========================================================================

function boot() {
  FONT_FAMILY = getComputedStyle(document.body).fontFamily || FONT_FAMILY;
  tooltip.init();
  theme.init();
  live.start();
  window.addEventListener("hashchange", navigate);
  window.addEventListener(
    "resize",
    debounce(() => {
      tooltip.hide();
      if (page?.content) redrawCharts(page.content);
    }, 120),
  );
  navigate();
}

boot();
