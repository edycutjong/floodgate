import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { centroid, compareKeys, cosine, isCodeToken, similarity, termVector, vectorize, withoutCodes } from '../src/core/scorer';
import { DEFAULT_SCORER } from '../src/core/types';
import { errorCodes, readsAsHowTo, shingles, stem, termTokens, words } from '../src/core/text';

describe('tokenization', () => {
  it('lower-cases, drops stop-words, stems lightly', () => {
    expect(words("We can't log in to the billing page")).toEqual(['cant', 'log', 'bill', 'page']);
    expect(stem('logging')).toBe('logg');
    expect(stem('fails')).toBe('fail');
    expect(stem('sso')).toBe('sso');
  });
  it('keeps an error code as ONE term (no auth / 502 / auth_502 echoes)', () => {
    const t = termTokens('Login fails AUTH-502', '');
    expect(t.filter((x) => x === 'auth-502')).toHaveLength(2); // summary counted twice
    expect(t).not.toContain('auth');
    expect(t.some((x) => x.includes('auth_'))).toBe(false);
    expect(errorCodes('error AUTH-502 and E1234')).toEqual(['auth-502', 'e1234']);
  });
  it('keeps bare HTTP codes as tokens', () => {
    expect(termTokens('Login page returns 502', '')).toContain('502');
    expect(isCodeToken('502')).toBe(true);
    expect(isCodeToken('auth-502')).toBe(true);
    expect(isCodeToken('login')).toBe(false);
  });
  it('shingles are typo-robust', () => {
    const a = { a: new Map(), b: shingles('cant loggin') };
    const b = { a: new Map(), b: shingles("can't log in") };
    expect(cosine(a.b, b.b)).toBeGreaterThan(0.5);
  });
  it('flat term weights: log-scaled tf, no background IDF', () => {
    const v = termVector(['a', 'a', 'b']);
    expect(v.get('a')).toBeCloseTo(1 + Math.log(2));
    expect(v.get('b')).toBe(1);
  });
});

describe('centroid determinism', () => {
  const texts = [
    'SSO login fails with AUTH-502',
    'Cannot sign in, AUTH-502 after redirect',
    'Login page 502 since the release',
    'Everyone locked out AUTH-502',
    'How do I reset my password?',
  ];
  const reqs = texts.map((s, i) => vectorize({ key: `SUP-${i + 1}`, summary: s, description: '' }));
  it('is shuffle-invariant (property)', () => {
    const ref = centroid(reqs)!;
    fc.assert(
      fc.property(fc.shuffledSubarray(reqs, { minLength: reqs.length, maxLength: reqs.length }), (shuffled) => {
        const c = centroid(shuffled)!;
        return c.medoidKey === ref.medoidKey && [...c.a].every(([k, v]) => Math.abs(v - ref.a.get(k)!) < 1e-12);
      }),
    );
  });
  it('the medoid is a storm request, not the outlier', () => {
    expect(centroid(reqs)!.medoidKey).not.toBe('SUP-5');
  });
  it('identical text scores 1', () => {
    expect(similarity(reqs[0]!, reqs[0]!)).toBeCloseTo(1, 10);
  });
  it('orders issue keys numerically', () => {
    expect(['SUP-10', 'SUP-9', 'SUP-100'].sort(compareKeys)).toEqual(['SUP-9', 'SUP-10', 'SUP-100']);
  });
});

describe('intent guard', () => {
  it('recognizes how-to questions', () => {
    expect(readsAsHowTo('How do I reset my password?')).toBe(true);
    expect(readsAsHowTo('Where do I find SAML metadata for our IdP?')).toBe(true);
    expect(readsAsHowTo('SSO login fails with AUTH-502')).toBe(false);
  });
});

describe('code-free score (a2a r03)', () => {
  it('a long shared error code cannot carry the code-free score through the character channel', () => {
    const code = 'AUTH-123456789012345678901234567890';
    const x = vectorize({ key: 'SUP-1', summary: `${code} outage`, description: '' });
    const y = vectorize({ key: 'SUP-2', summary: `${code} refund`, description: '' });
    expect(similarity(x, y)).toBeGreaterThan(0.3); // the code alone makes them look alike
    expect(similarity(withoutCodes(x), withoutCodes(y))).toBeLessThan(DEFAULT_SCORER.sTextMin); // so the guard refuses
  });
  it('bare HTTP status codes are stripped from the character channel too', () => {
    const x = withoutCodes(vectorize({ key: 'SUP-1', summary: '502 502 502 sync', description: '' }));
    const y = withoutCodes(vectorize({ key: 'SUP-2', summary: '502 502 502 invoice', description: '' }));
    expect(similarity(x, y)).toBeLessThan(DEFAULT_SCORER.sTextMin);
  });
});
