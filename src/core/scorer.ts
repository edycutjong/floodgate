/**
 * Deterministic, explainable similarity. Score s = 0.75·cos(A, A_c) + 0.25·cos(B, B_c) where A = flat-weight word
 * unigram/bigram vector (log-scaled term frequency, no background IDF) and B = character 4-gram shingles of the summary.
 * The centroid is medoid-seeded (highest summed similarity, ties by key) then averaged over the top half of the set by
 * similarity to the medoid, so the result is identical on every run and independent of input order.
 */
import { shingles, stripCodes, termTokens } from './text';
import type { Req } from './types';

export type Vec = Map<string, number>;

export interface Vectors {
  key: string;
  a: Vec;
  b: Vec;
  /** Character shingles of the summary with every code removed: the B channel of the code-free score. */
  bText?: Vec;
}

export function termVector(tokens: string[]): Vec {
  const c = new Map<string, number>();
  for (const t of tokens) c.set(t, (c.get(t) ?? 0) + 1);
  const v = new Map<string, number>();
  for (const [k, n] of c) v.set(k, 1 + Math.log(n));
  return v;
}

export function cosine(x: Vec, y: Vec): number {
  let dot = 0;
  let nx = 0;
  let ny = 0;
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  for (const [k, v] of small) {
    const w = large.get(k);
    if (w !== undefined) dot += v * w;
  }
  for (const v of x.values()) nx += v * v;
  for (const v of y.values()) ny += v * v;
  return nx > 0 && ny > 0 ? dot / Math.sqrt(nx * ny) : 0;
}

export function vectorize(r: Pick<Req, 'key' | 'summary' | 'description'>): Vectors {
  return { key: r.key, a: termVector(termTokens(r.summary, r.description)), b: shingles(r.summary), bText: shingles(stripCodes(r.summary)) };
}

/** Error codes ("auth-502") and HTTP status codes ("502") as tokens. */
export function isCodeToken(t: string): boolean {
  return /^[a-z]+-?\d{2,}$/.test(t) || /^[45]\d\d$/.test(t);
}

/**
 * The same vectors with every code removed from BOTH channels: code tokens (and bigrams containing one) from A, and
 * the summary's character shingles rebuilt without codes for B. A shared code must not carry the "code-free" score.
 */
export function withoutCodes<T extends Pick<Vectors, 'a' | 'b' | 'bText'>>(v: T): T {
  const a = new Map([...v.a].filter(([k]) => !k.split('_').some(isCodeToken)));
  return { ...v, a, b: v.bText ?? v.b };
}

/** Code tokens the request shares with the centroid. */
export function sharedCodes(v: Pick<Vectors, 'a'>, c: Pick<Vectors, 'a'>): string[] {
  return [...v.a.keys()].filter((k) => isCodeToken(k) && c.a.has(k)).sort();
}

export function similarity(x: Pick<Vectors, 'a' | 'b'>, y: Pick<Vectors, 'a' | 'b'>): number {
  return 0.75 * cosine(x.a, y.a) + 0.25 * cosine(x.b, y.b);
}

export interface Centroid {
  a: Vec;
  b: Vec;
  bText?: Vec;
  medoidKey: string;
  size: number;
}

function meanVec(vs: Vec[]): Vec {
  const m = new Map<string, number>();
  for (const v of vs) for (const [k, w] of v) m.set(k, (m.get(k) ?? 0) + w / vs.length);
  return m;
}

/** Compare issue keys like "SUP-9" < "SUP-10" (project, then number); falls back to string order. */
export function compareKeys(x: string, y: string): number {
  const mx = /^(.*?)-(\d+)$/.exec(x);
  const my = /^(.*?)-(\d+)$/.exec(y);
  if (mx && my && mx[1] === my[1]) return Number(mx[2]) - Number(my[2]);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function centroid(set: Vectors[]): Centroid | null {
  if (set.length === 0) return null;
  const items = [...set].sort((p, q) => compareKeys(p.key, q.key));
  const sums = new Map<string, number>();
  for (const it of items) sums.set(it.key, 0);
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const s = similarity(items[i]!, items[j]!);
      sums.set(items[i]!.key, sums.get(items[i]!.key)! + s);
      sums.set(items[j]!.key, sums.get(items[j]!.key)! + s);
    }
  }
  let medoid = items[0]!;
  for (const it of items) if (sums.get(it.key)! > sums.get(medoid.key)!) medoid = it;
  const bySim = items
    .map((it) => ({ it, s: it.key === medoid.key ? Infinity : similarity(it, medoid) }))
    .sort((p, q) => q.s - p.s || compareKeys(p.it.key, q.it.key));
  const top = bySim.slice(0, Math.max(1, Math.floor(items.length / 2))).map((x) => x.it);
  return { a: meanVec(top.map((t) => t.a)), b: meanVec(top.map((t) => t.b)), bText: meanVec(top.map((t) => t.bText ?? t.b)), medoidKey: medoid.key, size: items.length };
}

/** Terms shared with the centroid, heaviest first — the "matched terms" chip. */
export function matchedTerms(v: Vectors, c: Centroid, n = 5): string[] {
  return [...v.a.keys()]
    .filter((k) => c.a.has(k) && !k.includes('_'))
    .sort((p, q) => c.a.get(q)! - c.a.get(p)! || (p < q ? -1 : 1))
    .slice(0, n);
}

/** Heavy centroid terms the request lacks — the "top contrasting terms" on a NOT_SIMILAR chip. */
export function missingTerms(v: Vectors, c: Centroid, n = 3): string[] {
  return [...c.a.entries()]
    .filter(([k]) => !k.includes('_') && !v.a.has(k))
    .sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1))
    .slice(0, n)
    .map(([k]) => k);
}
