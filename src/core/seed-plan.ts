/**
 * The in-app seeder's plan: map the fixture's services onto the site's request types, compress the clock, apply the
 * false-storm cap and assign every row a demo customer. Pure and deterministic, so the plan shown before seeding is
 * the plan that runs, and a resumed run recomputes nothing. Same rules as `scripts/seed_storm.py` `plan()`:
 *  - storm service = first request type whose name looks like login/access/sign-in/SSO, else the first type;
 *  - the other services fill the remaining types in order (with 2–4 types, several services share the last one);
 *  - no non-storm type may reach ⌊N_min/2⌋ arrivals in any sliding W_demo window, counting arrivals already on the
 *    site: drop background rows first (densest window), then move phase-2 rows LATER only. Decoys and misfiled storm
 *    members are never dropped, so every refusal kind still shows on screen.
 */
export const DEMO_LABEL = 'floodgate-demo';
export const N_MIN = 12;
export const FALSE_STORM_CAP = Math.floor(N_MIN / 2);
export const W_SEC = 900;
export const STORM_TYPE_RE = /login|access|sign.?in|sso/i;
export const SERVICE_ORDER = ['billing', 'invoices', 'integrations', 'general'] as const;

export type OrgId = 'acme' | 'birchwood' | 'corvid';
export const ORGS: Record<OrgId, { name: string; customers: number; portalTag: string }> = {
  acme: { name: 'Acme Freight', customers: 26, portalTag: 'fg-acme' },
  birchwood: { name: 'Birchwood Dental', customers: 18, portalTag: 'fg-birch' },
  corvid: { name: 'Corvid Labs', customers: 12, portalTag: 'fg-corvid' },
};
export const ORG_IDS = Object.keys(ORGS) as OrgId[];

export interface FixtureRow {
  rowId: number;
  truth: string;
  status: string;
  linked: boolean;
  kind: string;
  service: string;
  offsetSec: number;
  summary: string;
  description: string;
  orgId: string;
}
export interface Fixture {
  name: string;
  phase2StartSec: number;
  rows: FixtureRow[];
}

export interface PlanRow {
  rowId: number;
  kind: string;
  truth: string;
  type: string;
  /** Seconds after the arrival clock starts (compressed, after the cap). */
  offsetSec: number;
  org: OrgId;
  /** Index into that org's customer list (0 = the portal-check customer when an email was given). */
  customer: number;
  summary: string;
  description: string;
  linked: boolean;
  done: boolean;
}

export interface SeedPlan {
  fixture: string;
  compression: number;
  mapping: Record<string, string>;
  windowSec: number;
  phase2StartSec: number;
  rows: PlanRow[];
  dropped: number[];
  retimed: number[];
  preserved: number[];
  peaks: Record<string, number>;
  durationSec: number;
  portal: { acme: string; birchwood: string } | null;
}

export class PlanError extends Error {}

/** Largest number of times inside any half-open window of length w. */
export function windowPeak(times: readonly number[], w: number): number {
  const t = [...times].sort((a, b) => a - b);
  let best = 0;
  for (let i = 0, j = 0; i < t.length; i++) {
    while (t[j]! <= t[i]! - w) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

/** `local+tag@domain`; null when the address cannot carry a plus tag. */
export function plusAddress(email: string, tag: string): string | null {
  const m = /^([^@\s+]+)(?:\+[^@\s]*)?@([^@\s]+\.[^@\s]+)$/.exec(email.trim());
  return m ? `${m[1]}+${tag}@${m[2]}` : null;
}

export function customerEmail(org: OrgId, idx: number, portal: SeedPlan['portal']): string {
  if (idx === 0 && portal && org !== 'corvid') return portal[org];
  return `fg-${org}-${idx + 1}@example.com`;
}

interface Work extends PlanRow {
  orgRaw: string;
}

function retime(rows: Work[], fixed: readonly number[], w: number, phase2Start: number, retimed: number[]): void {
  const late = rows.filter((r) => r.offsetSec >= phase2Start).sort((a, b) => a.offsetSec - b.offsetSec || a.rowId - b.rowId);
  const placed = [...fixed, ...rows.filter((r) => r.offsetSec < phase2Start).map((r) => r.offsetSec)].sort((a, b) => a - b);
  const k = FALSE_STORM_CAP - 1;
  for (const r of late) {
    let t = r.offsetSec;
    if (placed.length >= k) t = Math.max(t, placed[placed.length - k]! + w + 0.001);
    if (t !== r.offsetSec) {
      r.offsetSec = t;
      retimed.push(r.rowId);
    }
    placed.push(t);
    placed.sort((a, b) => a - b);
  }
}

export interface PlanInput {
  fixture: Fixture;
  typeNames: readonly string[];
  compression: number;
  /** Arrivals already on the site per request type name, in seconds relative to the arrival clock (≤ 0). */
  existing?: Readonly<Record<string, readonly number[]>>;
  portalEmail?: string | null;
}

export function planSeed(input: PlanInput): SeedPlan {
  const { fixture, typeNames, compression } = input;
  if (typeNames.length < 2) throw new PlanError("Floodgate's demo needs at least two request types in this project");
  if (!(compression >= 1)) throw new PlanError('compression must be ≥ 1');
  let portal: SeedPlan['portal'] = null;
  if (input.portalEmail && input.portalEmail.trim()) {
    const acme = plusAddress(input.portalEmail, ORGS.acme.portalTag);
    const birchwood = plusAddress(input.portalEmail, ORGS.birchwood.portalTag);
    if (!acme || !birchwood) throw new PlanError('The portal-check email must look like name@company.com');
    portal = { acme, birchwood };
  }
  const found = typeNames.findIndex((n) => STORM_TYPE_RE.test(n));
  const stormIdx = found >= 0 ? found : 0;
  const others = typeNames.filter((_, i) => i !== stormIdx);
  const mapping: Record<string, string> = { login: typeNames[stormIdx]! };
  SERVICE_ORDER.forEach((svc, i) => (mapping[svc] = others[Math.min(i, others.length - 1)]!));

  const w = W_SEC / compression;
  const phase2 = fixture.phase2StartSec / compression;
  const existing = input.existing ?? {};
  const rows: Work[] = fixture.rows.map((r) => {
    const type = mapping[r.service];
    if (!type) throw new PlanError(`fixture row ${r.rowId}: unknown service ${r.service}`);
    if (!(r.orgId in ORGS)) throw new PlanError(`fixture row ${r.rowId}: unknown org ${r.orgId}`);
    return {
      rowId: r.rowId,
      kind: r.kind,
      truth: r.truth,
      type,
      offsetSec: r.offsetSec / compression,
      org: r.orgId as OrgId,
      orgRaw: r.orgId,
      customer: 0,
      summary: r.summary,
      description: r.description,
      linked: r.linked,
      done: r.status === 'done',
    };
  });

  const dropped = new Set<number>();
  const retimed: number[] = [];
  for (const t of [...new Set(Object.values(mapping))].filter((x) => x !== mapping.login).sort()) {
    const fixed = existing[t] ?? [];
    for (;;) {
      const mine = rows.filter((r) => r.type === t && !dropped.has(r.rowId));
      if (windowPeak([...fixed, ...mine.map((r) => r.offsetSec)], w) < FALSE_STORM_CAP) break;
      const bg = mine.filter((r) => r.kind === 'background');
      if (!bg.length) {
        retime(mine, fixed, w, phase2, retimed);
        break;
      }
      const all = [...fixed, ...mine.map((r) => r.offsetSec)];
      const dens = (r: Work) => all.filter((x) => Math.abs(x - r.offsetSec) < w).length;
      const pick = bg.reduce((best, r) => (dens(r) > dens(best) || (dens(r) === dens(best) && r.rowId < best.rowId) ? r : best));
      dropped.add(pick.rowId);
    }
  }

  const seeded = rows.filter((r) => !dropped.has(r.rowId)).sort((a, b) => a.offsetSec - b.offsetSec || a.rowId - b.rowId);
  // Customers: the portal-check customer (index 0 of Acme and Birchwood) raises exactly one storm request in phase 2,
  // so the portal check and the filmed portal beat are the same requests; everyone else round-robins.
  const reserved = new Set<number>();
  if (portal)
    for (const org of ['acme', 'birchwood'] as const) {
      const r = seeded.find((x) => x.org === org && x.kind === 'storm' && x.type === mapping.login && x.offsetSec >= phase2 && !x.linked && !x.done);
      if (!r) throw new PlanError(`no phase-2 storm request for ${ORGS[org].name} to give the portal-check customer`);
      r.customer = 0;
      reserved.add(r.rowId);
    }
  const rr: Record<OrgId, number> = { acme: 0, birchwood: 0, corvid: 0 };
  for (const r of seeded) {
    if (reserved.has(r.rowId)) continue;
    const n = ORGS[r.org].customers;
    const start = portal && r.org !== 'corvid' ? 1 : 0;
    r.customer = start + (rr[r.org]++ % (n - start));
  }

  const peaks: Record<string, number> = {};
  for (const t of new Set(Object.values(mapping)))
    peaks[t] = windowPeak([...(t === mapping.login ? [] : existing[t] ?? []), ...seeded.filter((r) => r.type === t).map((r) => r.offsetSec)], w);
  return {
    fixture: fixture.name,
    compression,
    mapping,
    windowSec: w,
    phase2StartSec: phase2,
    rows: seeded.map(({ orgRaw: _o, ...r }) => r),
    dropped: [...dropped],
    retimed,
    preserved: seeded.filter((r) => r.kind !== 'background').map((r) => r.rowId),
    peaks,
    durationSec: seeded.length ? Math.max(...seeded.map((r) => r.offsetSec)) : 0,
    portal,
  };
}
