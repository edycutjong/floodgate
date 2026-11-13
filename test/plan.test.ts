import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildPreview, foldAt, intersectKeep, keySetHash, subtract } from '../src/core/plan';
import { DEFAULT_SCORER, type Req } from '../src/core/types';

const T0 = Date.UTC(2026, 11, 1, 14, 0);
let n = 100;
const req = (summary: string, patch: Partial<Req> = {}): Req => ({
  key: `SUP-${++n}`,
  service: 'login',
  createdMs: T0 + n * 1000,
  summary,
  description: '',
  statusCategory: 'new',
  linked: false,
  labels: [],
  isCustomer: true,
  orgId: 'acme',
  ...patch,
});

const storm = [
  'SSO login fails with AUTH-502',
  'Cannot sign in, AUTH-502 after the Okta redirect',
  'Login broken, AUTH-502 for all users',
  'All users locked out, AUTH-502 on login',
  'SSO sign in returns AUTH-502',
  'Login page shows AUTH-502 since the release',
].map((s) => req(s, { description: 'Every user gets AUTH-502 after the SSO redirect and cannot log in.' }));
const decoys = [
  req('How do I reset my password?'),
  req("Please send the RCA for last month's AUTH-502 outage", { description: 'Compliance needs the October root cause document for our audit file.' }),
  req('Login fails AUTH-502', { statusCategory: 'done' }),
  req('SSO broken AUTH-502', { linked: true, linkedTo: 'SUP-1' }),
  req('Login AUTH-502', { service: 'billing' }),
  req('SSO fails AUTH-502', { createdMs: T0 - 60_000 }),
  req('SSO fails AUTH-502 for me', { isCustomer: false }),
  req('SSO login fails AUTH-502', { labels: ['floodgate-skip'] }),
];
const pv = buildPreview({ candidates: [...storm, ...decoys], stormService: 'login', sigma: new Set(['login']), t0: T0, scorer: DEFAULT_SCORER });
const foldKeys = new Set(pv.fold.map((x) => x.key));

describe('preview set algebra', () => {
  it('folds the storm and refuses every decoy with its code', () => {
    for (const s of storm) expect(foldKeys.has(s.key)).toBe(true);
    const code = Object.fromEntries(pv.refused.map((x) => [x.key, x.code]));
    expect(decoys.map((d) => code[d.key])).toEqual(['NOT_SIMILAR', 'NOT_SIMILAR', 'CLOSED', 'LINKED', 'SERVICE', 'BEFORE_STORM', 'NOT_CUSTOMER', 'OPTED_OUT']);
  });
  it('fold ⊆ gate-pass ⊆ universe', () => {
    const u = new Set(pv.universe);
    const gateRefused = new Set(pv.refused.filter((x) => x.code !== 'NOT_SIMILAR').map((x) => x.key));
    for (const k of foldKeys) {
      expect(u.has(k)).toBe(true);
      expect(gateRefused.has(k)).toBe(false);
    }
  });
  it('the token-sharing decoy is refused by the code-only guard, with the code named', () => {
    const rca = pv.refused.find((x) => x.key === decoys[1]!.key)!;
    expect(rca.codeOnly).toEqual(['auth-502']);
  });
  it('the how-to decoy carries the intent explanation, and it explains only', () => {
    const howto = pv.refused.find((x) => x.key === decoys[0]!.key)!;
    expect(howto.howTo).toBe(true);
    expect(foldKeys.has(howto.key)).toBe(false);
  });
  it('foldAt never returns a gate-refused or code-only key, at any threshold', () => {
    fc.assert(
      fc.property(fc.double({ min: -1, max: 1, noNaN: true }), (s) => {
        const keys = foldAt(pv, s);
        const bad = new Set(pv.refused.filter((x) => x.code !== 'NOT_SIMILAR' || x.codeOnly).map((x) => x.key));
        return keys.every((k) => !bad.has(k));
      }),
    );
  });
});

describe('universe construction', () => {
  const T = Date.UTC(2026, 11, 2, 14, 0);
  let m = 500;
  const r = (summary: string, patch: Partial<Req> = {}): Req => ({
    key: `SUP-${++m}`, service: 'login', createdMs: T + m * 1000, summary, description: '', statusCategory: 'new',
    linked: false, labels: [], isCustomer: true, orgId: 'acme', ...patch,
  });
  const seeds = ['SSO login fails AUTH-502 for everyone', 'Login fails with AUTH-502 after redirect', 'AUTH-502 on SSO login page'].map((s) => r(s));
  const nearBilling = r('SSO login fails AUTH-502 when opening billing', { service: 'billing' });
  const farBilling = r('Invoice VAT number missing', { service: 'billing' });
  const old = r('SSO login fails AUTH-502', { createdMs: T - 25 * 3600_000 });
  const pvU = buildPreview({ candidates: [...seeds, nearBilling, farBilling, old], stormService: 'login', sigma: new Set(['login']), t0: T, scorer: DEFAULT_SCORER });
  it('a look-alike on another service enters U via s_near, and is then refused SERVICE', () => {
    expect(pvU.via[nearBilling.key]).toBe('near');
    expect(pvU.refused.find((x) => x.key === nearBilling.key)?.code).toBe('SERVICE');
  });
  it('an unrelated request on another service stays out of U', () => expect(pvU.universe).not.toContain(farBilling.key));
  it('requests created before t0 − 24 h stay out of U', () => expect(pvU.universe).not.toContain(old.key));
  it('a ticked service joins U by type even when it scores below s_near', () => {
    const p2 = buildPreview({ candidates: [...seeds, farBilling], stormService: 'login', sigma: new Set(['login', 'billing']), t0: T, scorer: DEFAULT_SCORER });
    expect(p2.via[farBilling.key]).toBe('sigma');
  });
  it('closed requests never seed the centroid: an all-closed storm service gives no centroid and no fold', () => {
    const closed = seeds.map((x) => ({ ...x, statusCategory: 'done' as const }));
    const p3 = buildPreview({ candidates: [...closed, nearBilling], stormService: 'login', sigma: new Set(['login']), t0: T, scorer: DEFAULT_SCORER });
    expect(p3.centroidKey).toBeNull();
    expect(p3.fold).toHaveLength(0);
    expect(p3.universe).not.toContain(nearBilling.key);
  });
});

describe('code-only guard edge', () => {
  const T = Date.UTC(2026, 11, 3, 14, 0);
  const mk = (key: string, summary: string, description = ''): Req => ({
    key, service: 'login', createdMs: T + 1000, summary, description, statusCategory: 'new', linked: false, labels: [], isCustomer: true,
  });
  const storm = ['SSO login fails AUTH-502', 'Cannot sign in AUTH-502 SSO', 'Login broken AUTH-502 for all users', 'SSO sign in error AUTH-502'].map((s, i) => mk(`SUP-${i + 1}`, s));
  const probe = mk('SUP-9', 'AUTH-502 incident report request', 'Please send the written report for the AUTH-502 incident.');
  const run = (sTextMin: number) => buildPreview({ candidates: [...storm, probe], stormService: 'login', sigma: new Set(['login']), t0: T, scorer: { ...DEFAULT_SCORER, sFold: 0, sTextMin } });
  it('refuses exactly when the code-free score is below s_text_min, and never adds a key', () => {
    const t = run(1).refused.find((x) => x.key === 'SUP-9')!.textScore!;
    expect(run(t + 1e-9).fold.map((x) => x.key)).not.toContain('SUP-9');
    expect(run(t - 1e-9).fold.map((x) => x.key)).toContain('SUP-9');
    // whatever s_text_min is, the fold set only shrinks as it rises
    const a = new Set(run(0).fold.map((x) => x.key));
    for (const k of run(0.5).fold.map((x) => x.key)) expect(a.has(k)).toBe(true);
  });
});

describe('subtract-only paths (Rovo suggestions, lead Exclude, LLM split)', () => {
  it('subtract never adds (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.string()), fc.array(fc.string()), (fold, remove) => subtract(fold, remove).every((k) => fold.includes(k))),
    );
  });
  it('an LLM stub answering "add SUP-999" is ignored', () => {
    const fold = ['SUP-1', 'SUP-2'];
    expect(intersectKeep(fold, ['SUP-1', 'SUP-999'])).toEqual(['SUP-1']);
  });
  it('key-set hash is order- and duplicate-insensitive, and changes with membership', () => {
    expect(keySetHash(['SUP-2', 'SUP-10'])).toBe(keySetHash(['SUP-10', 'SUP-2', 'SUP-2']));
    expect(keySetHash(['SUP-2'])).not.toBe(keySetHash(['SUP-2', 'SUP-3']));
  });
});

describe('later previews of a storm that already folded members', () => {
  it('score against the approved members, never against the leftovers (a lone unrelated request is not 1.0)', () => {
    const outage = req('Login authentication outage', { description: 'SSO login fails for everyone.', linked: true, linkedTo: 'SUP-1' });
    const unrelated = req('Expense reimbursement receipt correction', { description: 'Please fix the receipt amount on my claim.' });
    const input = { candidates: [outage, unrelated], stormService: 'login', sigma: new Set(['login']), t0: T0, scorer: DEFAULT_SCORER };
    expect(buildPreview(input).fold.map((r) => r.key)).toEqual([unrelated.key]); // the defect: it is its own centroid
    const p = buildPreview({ ...input, anchors: [outage.key] });
    expect(p.fold).toEqual([]);
    expect(p.refused.find((r) => r.key === unrelated.key)!.code).toBe('NOT_SIMILAR');
    expect(p.refused.find((r) => r.key === outage.key)!.code).toBe('LINKED');
  });
});
