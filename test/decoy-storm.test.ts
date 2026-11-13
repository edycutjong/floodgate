/** The decoy-storm suite as an automated test (§0.17): a single false fold fails the build. */
import { describe, expect, it } from 'vitest';
import { makeFixture } from '../fixtures/generate';
import { simulate } from '../scripts/sim-decoy-storm';

describe('fixture', () => {
  it('has 213 rows: 170 members, 3 misfiled, 16 decoys, 24 background', () => {
    const f = makeFixture('A');
    const by = (k: string[]) => f.rows.filter((x) => k.includes(x.kind)).length;
    expect(f.rows).toHaveLength(213);
    expect(by(['storm', 'terse', 'trap'])).toBe(170);
    expect(by(['terse'])).toBe(8);
    expect(by(['trap'])).toBe(6);
    expect(by(['misfiled'])).toBe(3);
    expect(f.rows.filter((x) => x.kind.startsWith('decoy_')).length).toBe(16);
    expect(by(['background'])).toBe(24);
  });
  it('is deterministic', () => expect(JSON.stringify(makeFixture('B'))).toBe(JSON.stringify(makeFixture('B'))));
  it('persona strings are present (D2: a SaaS vendor support desk, three customer orgs)', () => {
    const text = JSON.stringify(makeFixture('A'));
    for (const s of ['Ledgerline', 'Acme Freight', 'Birchwood Dental', 'Corvid Labs']) expect(text).toContain(s);
  });
});

describe.each(['A', 'B'] as const)('decoy storm, seed %s', (set) => {
  for (const c of [1, 10]) {
    for (const bg of ['bg24', 'bg0'] as const) {
      it(`c=${c} ${bg}: 0 false folds, recall ≥ 90 %, no member refused BEFORE_STORM`, () => {
        const r = simulate(set, { c, mapping: 5, bg, noCode: false });
        if ('error' in r) throw new Error(r.error);
        expect(r.falseFolds).toBe(0);
        expect(r.billingTicked.falseFolds).toBe(0);
        expect(r.recall170).toBeGreaterThanOrEqual(0.9);
        expect(r.trueMembersRefusedBeforeStorm).toBe(0);
        expect(r.codeOnlyGuard.marginToSTextMin).toBeGreaterThan(0);
      });
    }
  }
  it('code-free stress: 0 false folds (recall reported, not gated)', () => {
    const r = simulate(set, { c: 1, mapping: 5, bg: 'bg24', noCode: true });
    if ('error' in r) throw new Error(r.error);
    expect(r.falseFolds).toBe(0);
  });
  it.each([3, 2] as const)('%i-type mapping: 0 false folds, no false storm on the other types', (mapping) => {
    const r = simulate(set, { c: 10, mapping, bg: 'bg24', noCode: false });
    if ('error' in r) throw new Error(r.error);
    expect(r.falseFolds).toBe(0);
    expect(Math.max(...Object.values(r.nonStormTypePeakVelocity))).toBeLessThan(r.threshold);
  });
});
