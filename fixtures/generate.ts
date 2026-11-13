/**
 * Decoy-storm fixture generator (seeded PRNG → identical output on every run). 213 requests:
 * 24 background · 170 true storm members (8 terse, 6 leakage traps; orgs Acme 78 · Birchwood 56 · Corvid 36) ·
 * 3 misfiled storm members (Billing) · 16 near-miss decoys (5 other-service, 3 how-to, 2 token-sharing,
 * 3 before-the-storm incl. the pre-onset blip, 2 already linked, 1 already resolved).
 * Offsets are seconds from the start of phase 1 in the production profile; the demo profile divides them by c.
 *
 *   npx tsx fixtures/generate.ts        # writes fixtures/storm-seed-a.json and storm-seed-b.json
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORDING, type Wording } from './wording';

export type Kind =
  | 'background'
  | 'storm'
  | 'terse'
  | 'trap'
  | 'misfiled'
  | 'decoy_service'
  | 'decoy_howto'
  | 'decoy_token'
  | 'decoy_before'
  | 'decoy_linked'
  | 'decoy_resolved';

export type Service = 'login' | 'billing' | 'invoices' | 'integrations' | 'general';

export const SERVICE_NAMES: Record<Service, string> = {
  login: 'Login & SSO',
  billing: 'Billing',
  invoices: 'Invoices & PDF export',
  integrations: 'Integrations',
  general: 'General question',
};

export interface Org {
  id: string;
  name: string;
  members: number;
  acctPrefix: string;
  person: string;
}

export const ORGS: Org[] = [
  { id: 'acme', name: 'Acme Freight', members: 78, acctPrefix: 'ACME', person: 'Priya Raman' },
  { id: 'birchwood', name: 'Birchwood Dental', members: 56, acctPrefix: 'BIRC', person: 'Tomás Ortega' },
  { id: 'corvid', name: 'Corvid Labs', members: 36, acctPrefix: 'CORV', person: 'Hana Sato' },
];

export interface FixtureRow {
  rowId: number;
  kind: Kind;
  /** Ground truth: storm members (incl. terse, traps, misfiled) vs everything else. */
  truth: 'storm' | 'not_storm';
  service: Service;
  offsetSec: number;
  summary: string;
  description: string;
  orgId: string;
  status: 'open' | 'done';
  linked: boolean;
}

export interface Fixture {
  name: string;
  seed: number;
  phase2StartSec: number;
  rows: FixtureRow[];
}

export const PHASE1_SEC = 3600;
export const GAP_SEC = 1800;
export const PHASE2_START_SEC = PHASE1_SEC + GAP_SEC;
export const BLIP_BEFORE_SEC = 600; // 2W/3 before phase 2

/** mulberry32: small, fast, deterministic. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FixtureOptions {
  /** Strip error codes ("AUTH-502", "502") from every text: the code-free stress. */
  noCode?: boolean;
  /** Drop the 24 background requests (a fresh judge site). */
  noBackground?: boolean;
}

export function makeFixture(set: 'A' | 'B', opts: FixtureOptions = {}): Fixture {
  const seed = set === 'A' ? 1 : 2;
  const r = prng(seed);
  const W: Wording = WORDING[set];
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const uniform = (lo: number, hi: number) => lo + r() * (hi - lo);
  const anyOrg = () => pick(ORGS).id;
  const rows: Omit<FixtureRow, 'rowId'>[] = [];
  const add = (row: Omit<FixtureRow, 'rowId' | 'truth' | 'status' | 'linked'> & Partial<FixtureRow>) =>
    rows.push({
      truth: ['storm', 'terse', 'trap', 'misfiled'].includes(row.kind) ? 'storm' : 'not_storm',
      status: 'open',
      linked: false,
      ...row,
    });

  // Phase 1: a normal hour, ~5 per service.
  if (!opts.noBackground) {
    const order: Service[] = ['invoices', 'integrations', 'general', 'billing', 'login'];
    for (let i = 0; i < 24; i++) {
      const svc = order[i % 5]!;
      const [s, d] = W.background[svc][Math.floor(i / 5) % W.background[svc].length]!;
      add({ kind: 'background', service: svc, offsetSec: uniform(0, PHASE1_SEC), summary: s, description: d, orgId: anyOrg() });
    }
  }

  // Phase 2 ramp: 10 % in the first 5 min, ~60 % in minutes 8–20, the rest spread to minute 42.
  const ramp = () => {
    const u = r();
    if (u < 0.1) return uniform(0, 300);
    if (u < 0.7) return uniform(480, 1200);
    return uniform(300, 2520);
  };
  const orgSeq = ORGS.flatMap((o) => Array.from({ length: o.members }, () => o));
  for (let i = orgSeq.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [orgSeq[i], orgSeq[j]] = [orgSeq[j]!, orgSeq[i]!];
  }
  const N = orgSeq.length; // 170
  const idx = Array.from({ length: N }, (_, i) => i);
  const terse = new Set<number>();
  while (terse.size < 8) terse.add(idx[Math.floor(r() * N)]!);
  const traps = new Set<number>();
  // two traps per org
  for (const o of ORGS) {
    let placed = 0;
    for (let i = 0; i < N && placed < 2; i++) {
      const j = Math.floor(r() * N);
      if (orgSeq[j]!.id === o.id && !terse.has(j) && !traps.has(j)) {
        traps.add(j);
        placed++;
      }
    }
  }
  for (let i = 0; i < N; i++) {
    const o = orgSeq[i]!;
    const off = PHASE2_START_SEC + ramp();
    if (terse.has(i)) {
      add({ kind: 'terse', service: 'login', offsetSec: off, summary: pick(W.terseSummaries), description: pick(W.terseDetails), orgId: o.id });
    } else if (traps.has(i)) {
      const fill = (t: string) =>
        t
          .replaceAll('{org}', o.name)
          .replaceAll('{acct}', `${o.acctPrefix}-${4000 + i}`)
          .replaceAll('{person}', o.person)
          .replaceAll('{code}', pick(['AUTH-502', '502']));
      add({ kind: 'trap', service: 'login', offsetSec: off, summary: fill(W.trapSummary), description: fill(W.trapDetail), orgId: o.id });
    } else {
      const tail = pick(['', ' Please help.', ' This is critical for us.', ` Reporting for ${o.name}.`]);
      add({ kind: 'storm', service: 'login', offsetSec: off, summary: pick(W.stormSummaries), description: pick(W.stormDetails) + tail, orgId: o.id });
    }
  }
  for (const [s, d] of W.misfiled)
    add({ kind: 'misfiled', service: 'billing', offsetSec: PHASE2_START_SEC + uniform(300, 1500), summary: s, description: d, orgId: anyOrg() });

  // The 13 in-window decoys arrive in the first ~10 min of phase 2 (first ~60 s in the demo profile), so the first
  // preview already shows every refusal kind.
  const early = () => PHASE2_START_SEC + uniform(30, 600);
  W.otherService.forEach(([s, d], i) =>
    add({ kind: 'decoy_service', service: i % 2 === 0 ? 'invoices' : 'billing', offsetSec: early(), summary: s, description: d, orgId: anyOrg() }),
  );
  for (const [s, d] of W.howTo) add({ kind: 'decoy_howto', service: 'login', offsetSec: early(), summary: s, description: d, orgId: anyOrg() });
  for (const [s, d] of W.tokenSharing) add({ kind: 'decoy_token', service: 'login', offsetSec: early(), summary: s, description: d, orgId: anyOrg() });
  W.beforeStorm.forEach(([s, d], j) =>
    add({
      kind: 'decoy_before',
      service: 'login',
      offsetSec: j < 2 ? uniform(600, 3000) : PHASE2_START_SEC - BLIP_BEFORE_SEC,
      summary: s,
      description: d,
      orgId: anyOrg(),
    }),
  );
  for (const [s, d] of W.alreadyLinked)
    add({ kind: 'decoy_linked', service: 'login', offsetSec: early(), summary: s, description: d, orgId: anyOrg(), linked: true });
  for (const [s, d] of W.alreadyResolved)
    add({ kind: 'decoy_resolved', service: 'login', offsetSec: early(), summary: s, description: d, orgId: anyOrg(), status: 'done' });

  const strip = (t: string) => (opts.noCode ? t.replace(/\bAUTH-502\b/g, '').replace(/\b502\b/g, '').replace(/\s+/g, ' ').trim() : t);
  const out = rows
    .map((x) => ({ ...x, offsetSec: Math.round(x.offsetSec * 1000) / 1000, summary: strip(x.summary) || 'login', description: strip(x.description) }))
    .sort((p, q) => p.offsetSec - q.offsetSec || (p.summary < q.summary ? -1 : 1))
    .map((x, i) => ({ rowId: i, ...x }));
  return { name: `storm-seed-${set.toLowerCase()}${opts.noCode ? '-nocode' : ''}`, seed, phase2StartSec: PHASE2_START_SEC, rows: out };
}

if (require.main === module) {
  for (const set of ['A', 'B'] as const) {
    const f = makeFixture(set);
    const path = join(__dirname, `${f.name}.json`);
    writeFileSync(path, JSON.stringify(f, null, 1) + '\n');
    const kinds: Record<string, number> = {};
    for (const x of f.rows) kinds[x.kind] = (kinds[x.kind] ?? 0) + 1;
    console.log(path, f.rows.length, JSON.stringify(kinds));
  }
}
