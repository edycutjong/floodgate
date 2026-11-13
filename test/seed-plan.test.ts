import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import seedA from '../fixtures/storm-seed-a.json';
import seedB from '../fixtures/storm-seed-b.json';
import { FALSE_STORM_CAP, ORGS, PlanError, customerEmail, planSeed, plusAddress, windowPeak, type Fixture } from '../src/core/seed-plan';

const MAPPINGS: Record<number, string[]> = {
  5: ['Login & SSO', 'Billing', 'Invoices & PDF export', 'Integrations', 'General question'],
  3: ['Get IT help', 'Report a login problem', 'Billing question'],
  2: ['Emailed request', 'Technical support'],
};
const FIXTURES: [string, Fixture][] = [
  ['a', seedA as Fixture],
  ['b', seedB as Fixture],
];

describe('seed plan (in-app seeder)', () => {
  it('windowPeak counts a half-open sliding window', () => {
    expect(windowPeak([0, 1, 2, 89.9, 90, 179.9], 90)).toBe(4);
    expect(windowPeak([], 90)).toBe(0);
  });

  it('needs two request types', () => {
    expect(() => planSeed({ fixture: seedA as Fixture, typeNames: ['Only one'], compression: 10 })).toThrow(PlanError);
  });

  for (const [fx, fixture] of FIXTURES)
    for (const [n, types] of Object.entries(MAPPINGS))
      for (const c of [1, 10])
        it(`seed ${fx}, ${n} types, c=${c}: cap holds, decoys preserved, rows only move later`, () => {
          const p = planSeed({ fixture, typeNames: types, compression: c });
          const kinds = new Map(fixture.rows.map((r) => [r.rowId, r.kind]));
          for (const [t, peak] of Object.entries(p.peaks)) if (t !== p.mapping.login) expect(peak, t).toBeLessThan(FALSE_STORM_CAP);
          expect(p.dropped.every((id) => kinds.get(id) === 'background')).toBe(true);
          expect(p.preserved.length).toBe(fixture.rows.filter((r) => r.kind !== 'background').length);
          const orig = new Map(fixture.rows.map((r) => [r.rowId, r.offsetSec / c]));
          for (const r of p.rows) expect(r.offsetSec).toBeGreaterThanOrEqual(orig.get(r.rowId)! - 1e-9);
          expect(p.rows.length + p.dropped.length).toBe(fixture.rows.length);
          expect(p.rows.every((r, i) => i === 0 || r.offsetSec >= p.rows[i - 1]!.offsetSec)).toBe(true);
        });

  it('storm service: the login-like type, else the first type', () => {
    expect(planSeed({ fixture: seedA as Fixture, typeNames: MAPPINGS[3]!, compression: 10 }).mapping.login).toBe('Report a login problem');
    expect(planSeed({ fixture: seedA as Fixture, typeNames: MAPPINGS[2]!, compression: 10 }).mapping.login).toBe('Emailed request');
  });

  it('counts arrivals already on the site against the cap', () => {
    const types = MAPPINGS[5]!;
    const base = planSeed({ fixture: seedA as Fixture, typeNames: types, compression: 10 });
    const other = 'General question';
    // five arrivals already on the site just before this type's first seeded row (relative to the arrival clock)
    const t = base.rows.find((r) => r.type === other)!.offsetSec;
    const busy = planSeed({ fixture: seedA as Fixture, typeNames: types, compression: 10, existing: { [other]: [t - 5, t - 4, t - 3, t - 2, t - 1] } });
    expect(busy.peaks[other]).toBeLessThan(FALSE_STORM_CAP);
    expect(busy.dropped.length + busy.retimed.length).toBeGreaterThan(base.dropped.length + base.retimed.length);
  });

  it('matches scripts/seed_storm.py plan() row for row (same mapping, drops, retimes, offsets)', () => {
    const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("s", "scripts/seed_storm.py"); s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
out = {}
for fx in ("a", "b"):
    f = json.load(open(f"fixtures/storm-seed-{fx}.json"))
    for n, types in json.loads(sys.argv[1]).items():
        p = s.plan(f, types, 10)
        out[f"{fx}-{n}"] = {"dropped": sorted(p["dropped"]), "offsets": {str(r["rowId"]): round(r["offset"], 3) for r in p["rows"]}}
print(json.dumps(out))`;
    const ref = JSON.parse(execFileSync('python3', ['-I', '-c', py, JSON.stringify(MAPPINGS)], { encoding: 'utf8' })) as Record<string, { dropped: number[]; offsets: Record<string, number> }>;
    for (const [fx, fixture] of FIXTURES)
      for (const [n, types] of Object.entries(MAPPINGS)) {
        const p = planSeed({ fixture, typeNames: types, compression: 10 });
        const r = ref[`${fx}-${n}`]!;
        expect([...p.dropped].sort((x, y) => x - y)).toEqual(r.dropped);
        expect(p.rows.map((x) => String(x.rowId)).sort()).toEqual(Object.keys(r.offsets).sort());
        for (const x of p.rows) expect(Math.abs(x.offsetSec - r.offsets[String(x.rowId)]!)).toBeLessThan(0.002);
      }
  });

  it('portal check: two plus-addressed customers, one phase-2 storm request each, nobody else uses them', () => {
    const p = planSeed({ fixture: seedA as Fixture, typeNames: MAPPINGS[5]!, compression: 10, portalEmail: 'judge@example.org' });
    expect(p.portal).toEqual({ acme: 'judge+fg-acme@example.org', birchwood: 'judge+fg-birch@example.org' });
    for (const org of ['acme', 'birchwood'] as const) {
      const mine = p.rows.filter((r) => r.org === org && r.customer === 0);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.kind).toBe('storm');
      expect(mine[0]!.offsetSec).toBeGreaterThanOrEqual(p.phase2StartSec);
      expect(customerEmail(org, 0, p.portal)).toBe(p.portal![org]);
    }
    expect(customerEmail('corvid', 0, p.portal)).toBe('fg-corvid-1@example.com');
    for (const r of p.rows) expect(r.customer).toBeLessThan(ORGS[r.org].customers);
  });

  it('without a portal email every customer is @example.com', () => {
    const p = planSeed({ fixture: seedA as Fixture, typeNames: MAPPINGS[5]!, compression: 10 });
    expect(p.portal).toBeNull();
    expect(new Set(p.rows.map((r) => customerEmail(r.org, r.customer, null)).map((e) => e.split('@')[1]))).toEqual(new Set(['example.com']));
  });

  it('plusAddress rejects junk and replaces an existing tag', () => {
    expect(plusAddress('a.b+old@x.co', 'fg-acme')).toBe('a.b+fg-acme@x.co');
    expect(plusAddress('not an email', 'x')).toBeNull();
    expect(() => planSeed({ fixture: seedA as Fixture, typeNames: MAPPINGS[2]!, compression: 10, portalEmail: 'nope' })).toThrow(PlanError);
  });
});
