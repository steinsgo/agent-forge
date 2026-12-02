/**
 * Text utilities shared by skills search, memory recall and context budgeting:
 * a token estimator, a CJK-aware term tokenizer and a small BM25 index.
 */

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/;
const CJK_GLOBAL = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/g;

/**
 * Estimate how many model tokens `text` costs.
 *
 * This is a heuristic (no network call, no vendor tokenizer): roughly 3.5
 * characters per token for Latin text and code, and about 1.3 tokens per CJK
 * character. It is used for budgeting and for reporting *relative* savings;
 * billing numbers always come from the runtime's reported usage.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK_GLOBAL)?.length ?? 0;
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.3 + other / 3.5);
}

/** Cut `text` to roughly `maxTokens`, on a line boundary when possible. */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const cut = text.slice(0, lo);
  const nl = cut.lastIndexOf('\n');
  return nl > lo * 0.6 ? cut.slice(0, nl) : cut;
}

const STOPWORDS = new Set(
  (
    'a an and are as at be but by for from has have if in into is it its of on or that the their then ' +
    'there these this to was were will with when which while use used using you your'
  ).split(' '),
);

/**
 * Split text into search terms: lowercase words (camelCase and snake_case are
 * split, and the joined form is kept too), plus overlapping bigrams for CJK runs
 * so Chinese/Japanese queries match without a dictionary.
 */
export function tokenizeTerms(text: string): string[] {
  const terms: string[] = [];
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  for (const raw of spaced.split(/[^\p{L}\p{N}]+/u)) {
    if (!raw) continue;
    if (CJK.test(raw)) {
      let run = '';
      const flush = (): void => {
        if (run.length === 1) terms.push(run);
        for (let i = 0; i + 1 < run.length; i++) terms.push(run.slice(i, i + 2));
        run = '';
      };
      let latin = '';
      for (const ch of raw) {
        if (CJK.test(ch)) {
          if (latin) {
            pushWord(terms, latin);
            latin = '';
          }
          run += ch;
        } else {
          if (run) flush();
          latin += ch;
        }
      }
      if (run) flush();
      if (latin) pushWord(terms, latin);
    } else {
      pushWord(terms, raw);
    }
  }
  return terms;
}

function pushWord(terms: string[], raw: string): void {
  const w = raw.toLowerCase();
  if (w.length < 2 || STOPWORDS.has(w)) return;
  terms.push(w);
  // Light stemming so "tests"/"testing"/"tested" meet "test".
  const stem = w.replace(/(ing|ed|es|s)$/, '');
  if (stem.length >= 3 && stem !== w) terms.push(stem);
}

export interface Bm25Hit<T> {
  doc: T;
  score: number;
}

interface IndexedDoc<T> {
  doc: T;
  tf: Map<string, number>;
  length: number;
}

/**
 * Minimal BM25 over weighted fields. Small corpora only (hundreds to a few
 * thousand documents) — everything is in memory and scored linearly.
 */
export class Bm25Index<T> {
  private readonly docs: IndexedDoc<T>[] = [];
  private readonly df = new Map<string, number>();
  private totalLength = 0;
  private readonly k1: number;
  private readonly b: number;

  constructor(opts: { k1?: number; b?: number } = {}) {
    this.k1 = opts.k1 ?? 1.4;
    this.b = opts.b ?? 0.75;
  }

  get size(): number {
    return this.docs.length;
  }

  /** Add a document. Each field's terms count `weight` times. */
  add(doc: T, fields: Array<{ text: string; weight?: number }>): void {
    const tf = new Map<string, number>();
    let length = 0;
    for (const f of fields) {
      const w = f.weight ?? 1;
      for (const term of tokenizeTerms(f.text)) {
        tf.set(term, (tf.get(term) ?? 0) + w);
        length += w;
      }
    }
    for (const term of tf.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    this.totalLength += length;
    this.docs.push({ doc, tf, length });
  }

  /** Best matches for `query`, highest score first. Zero-score docs are omitted. */
  search(query: string, k = 10): Bm25Hit<T>[] {
    const n = this.docs.length;
    if (n === 0) return [];
    const avg = this.totalLength / n || 1;
    const qTerms = [...new Set(tokenizeTerms(query))];
    const hits: Bm25Hit<T>[] = [];
    for (const d of this.docs) {
      let score = 0;
      for (const term of qTerms) {
        const f = d.tf.get(term);
        if (!f) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * (f * (this.k1 + 1))) / (f + this.k1 * (1 - this.b + (this.b * d.length) / avg));
      }
      if (score > 0) hits.push({ doc: d.doc, score });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, k);
  }
}

/** Stable short hash (FNV-1a, hex) for cache-prefix fingerprints and ids. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
