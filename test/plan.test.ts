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
