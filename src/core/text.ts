/**
 * Tokenization for the deterministic scorer: summary (weight 2) + first 600 chars of the description,
 * Unicode-normalized, lower-cased, stop-words removed, light suffix stemming. Error codes (AUTH-502) and
 * bare HTTP codes (502) are kept as tokens.
 */

const STOP = new Set(
  (
    'a an the is are was were be been to of in on at for and or but with we our you your i my me it its this that so as by ' +
    'from has have had do does did can cannot not no please pls any all every since about after before then when how where ' +
    'what there their they them us just also am will would could should here get got im'
  ).split(' '),
);

/**
 * Error codes: letters then ≥ 2 digits, optional hyphen (AUTH-502, auth-502, E1234), case-insensitive because customers
 * type codes in lower case. Known limit: issue keys in a description (SUP-120) also count as codes — refuse-direction only.
 */
const CODE_RE = /\b[A-Za-z]+-?\d{2,}\b/g;

export function normalize(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\bcan't\b/g, 'cant')
    .replace(/\bwon't\b/g, 'wont')
    .replace(/n't\b/g, 'nt');
}

export function stem(w: string): string {
  for (const suf of ['ing', 'ed', 'es', 's']) {
    if (w.length > suf.length + 3 && w.endsWith(suf)) return w.slice(0, -suf.length);
  }
  return w;
}

/** Error codes as written ("AUTH-502"), lower-cased; used as extra tokens and for the "matched terms" chip. */
export function errorCodes(text: string): string[] {
  return (text.match(CODE_RE) ?? []).map((c) => c.toLowerCase());
}

export function words(text: string): string[] {
  return normalize(text)
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w.length > 0 && !STOP.has(w))
    .map(stem)
    .filter((w) => w.length > 0);
}

/**
 * Word unigrams + adjacent bigrams + error codes. Summary counted twice. An error code is ONE term: it is cut out of the
 * text before word splitting, so "AUTH-502" never also counts as "auth", "502" and "auth_502" (that over-weighted a
 * shared code fourfold and folded requests that only mention the code — the token-sharing decoys).
 */
export function termTokens(summary: string, description: string): string[] {
  const text = `${summary} ${summary} ${description.slice(0, 600)}`;
  const codes = errorCodes(text);
  const ws = words(text.replace(CODE_RE, ' '));
  const out = [...ws, ...codes];
  for (let i = 0; i + 1 < ws.length; i++) out.push(`${ws[i]}_${ws[i + 1]}`);
  return out;
}

/** The text with every error code ("AUTH-502") and bare HTTP status code ("502") removed. */
export function stripCodes(text: string): string {
  return text.replace(CODE_RE, ' ').replace(/\b[45]\d\d\b/g, ' ');
}

/** Character 4-gram shingles of the summary (typo-robust: "cant loggin" vs "can't log in"). */
export function shingles(summary: string): Map<string, number> {
  const s = ` ${normalize(summary).replace(/[^a-z0-9 ]+/g, '').replace(/\s+/g, ' ').trim()} `;
  const m = new Map<string, number>();
  for (let i = 0; i + 4 <= s.length; i++) {
    const g = s.slice(i, i + 4);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

const HOWTO_RE = /^(how|where|what|can i|is there|do you)\b.*\?\s*$/i;

/** A summary phrased as a how-to question. Explains a refusal; never causes a fold. */
export function readsAsHowTo(summary: string): boolean {
  return HOWTO_RE.test(summary.trim());
}
