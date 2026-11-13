/**
 * The in-app seeder (judge path) end to end over MemoryStore + FakeJira + FakeJsm: setup, identity probe, the three
 * arrival phases on the compressed clock, the trigger feed into detection, a preview with 0 false folds, crash/lost
 * response/429/403 recovery without duplicates, and Remove demo data.
 */
import { describe, expect, it } from 'vitest';
import * as app from '../src/app';
import type { AppDeps } from '../src/app';
import { FALSE_STORM_CAP, windowPeak } from '../src/core/seed-plan';
import { computePreview } from '../src/flow/preview';
import { FIXTURE, SEED_BUDGET_MS, fillValue, SeedConflict, SeedStop, runSeed, retrySeed, seedView, startRemoval, startSeed, tagFor, type SeedDeps, type SeedEvent } from '../src/flow/seeder';
import { harness, type Harness } from './support/harness';
import { FakeJsm } from './support/fake-jsm';
import { job, storm } from './support/builders';

const created = (key: string) => ({ issue: { id: `id-${key}`, key, fields: { project: { id: '10000', projectTypeKey: 'service_desk' } } } });
const WHO = { projectId: '10000', projectKey: 'SUP', accountId: 'lead-1' };

async function world(setup: (h: Harness, jsm: FakeJsm) => void = () => {}) {
  const h = await harness();
  const jsm = new FakeJsm(h.jira);
  setup(h, jsm);
  const queue: { ev: SeedEvent; at: number }[] = [];
  const sd: SeedDeps = {
    store: h.store,
    jira: h.jira,
    jsm,
    now: h.now,
    sleep: async (ms) => void (h.clock.now += ms),
    push: async (ev, d) => void queue.push({ ev, at: h.clock.now + d * 1000 }),
  };
  const ad: AppDeps = { store: h.store, jira: h.jira, now: h.now, pushFold: h.push, pushSeed: async () => {} };
  jsm.onCreate = async (key) => void (await app.onIssueCreated(ad, created(key)));
  const outcomes: string[] = [];
  const drain = async (max = 50) => {
    for (let i = 0; i < max && queue.length; i++) {
      queue.sort((a, b) => a.at - b.at);
      const { ev, at } = queue.shift()!;
      h.clock.now = Math.max(h.clock.now, at);
      outcomes.push((await runSeed(sd, ev)).outcome);
    }
    return outcomes;
  };
  return { h, jsm, sd, ad, queue, drain, outcomes };
}

/** Seeded keys → fixture truth, from the item ledger. */
async function truthByKey(w: Awaited<ReturnType<typeof world>>) {
  const p = (await w.h.store.getSeed('10000'))!;
  const truth = new Map(FIXTURE.rows.map((r) => [String(r.rowId), r]));
  const out = new Map<string, (typeof FIXTURE.rows)[number]>();
  for (const it of await w.h.store.seedItems(p.seedJobId)) if (it.issueKey && truth.has(it.rowId)) out.set(it.issueKey, truth.get(it.rowId)!);
  return out;
}

describe('in-app seeder', () => {
  it('seeds the judge path end to end; detection fires on the storm type; the preview folds 0 decoys and shows every refusal kind', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, { portalEmail: 'judge@example.org' });
    const out = await w.drain();
    expect(out.at(-1)).toBe('DONE');
    const p = (await w.h.store.getSeed('10000'))!;
    const plan = JSON.parse(p.planJson!);
    expect(p.step).toBe('DONE');
    expect(p.doneCount).toBe(plan.rows.length);
    // setup: 3 orgs on the desk, 56 customers, two of them the judge's plus-addresses
    expect(w.jsm.deskOrgs.size).toBe(3);
    expect(w.jsm.customers.size).toBe(56);
    expect(w.jsm.customers.has('judge+fg-acme@example.org') && w.jsm.customers.has('judge+fg-birch@example.org')).toBe(true);
    // every seeded request: a customer reporter, the demo label, its own fgseed tag; no duplicates
    const truth = await truthByKey(w);
    expect(truth.size).toBe(plan.rows.length);
    for (const [key] of truth) {
      const s = w.h.jira.issues.get(key)!.snap;
      expect(s.reporter.accountType).toBe('customer');
      expect(s.labels).toContain('floodgate-demo');
      expect(s.labels.some((l) => l.startsWith(`fgseed-${p.seedJobId.slice(0, 8)}-`))).toBe(true);
    }
    expect(w.h.jira.issues.size).toBe(plan.rows.length + 2); // + the identity probe + the "earlier SSO problem" issue
    const tags = [...w.h.jira.issues.values()].flatMap((i) => i.snap.labels.filter((l) => l.startsWith('fgseed-')));
    expect(new Set(tags).size).toBe(tags.length);
    // the decoys are what the fixture says
    const state = JSON.parse(p.stateJson);
    for (const [key, row] of truth) {
      const s = w.h.jira.issues.get(key)!.snap;
      if (row.linked) expect(s.links.some((l) => l.otherKey === state.earlierKey)).toBe(true);
      if (row.status === 'done') expect(s.statusCategory).toBe('done');
    }
    // demo profile on; ledger holds every request (+ the probe); no non-storm type reached the false-storm cap
    const cfg = (await w.h.store.getConfig('10000'))!;
    expect(cfg.demoCompression).toBe(10);
    const ledger = await w.h.store.ledger('10000', 0);
    expect(ledger.length).toBe(plan.rows.length + 1);
    for (const t of ['2', '3', '4', '5']) expect(windowPeak(ledger.filter((a) => a.serviceKey === t).map((a) => a.createdMs / 1000), 90)).toBeLessThan(FALSE_STORM_CAP);
    // detection on the storm type only
    const storms = await w.h.store.listStorms('10000', 10);
    expect(storms.map((s) => s.serviceKey)).toEqual(['1']);
    expect(storms[0]!.isDemo).toBe(true);
    // the review: 0 false folds, recall on the storm type, every refusal kind on screen
    const pv = await computePreview(w.ad, storms[0]!, cfg);
    const folded = pv.rows.filter((r) => r.code === null);
    const falseFolds = folded.filter((r) => truth.get(r.key)?.truth !== 'storm');
    expect(falseFolds).toEqual([]);
    const members = [...truth.values()].filter((r) => r.truth === 'storm' && r.service === 'login').length;
    const recall = folded.length / members;
    expect(recall).toBeGreaterThanOrEqual(0.9);
    const codes = new Set(pv.rows.map((r) => r.code).filter(Boolean));
    for (const c of ['SERVICE', 'NOT_SIMILAR', 'BEFORE_STORM', 'LINKED', 'CLOSED']) expect(codes, c).toContain(c);
    console.info(`seeder e2e: ${plan.rows.length} seeded, ${folded.length} fold / ${members} storm members on the storm type (recall ${(recall * 100).toFixed(1)}%), 0 false folds`);
    const v = (await seedView(w.h.store, '10000'))!;
    expect(v.setup).toEqual({ orgs: 3, orgsTotal: 3, customers: 56, customersTotal: 56, probe: true });
    expect(v.arrivals.phase1 + v.arrivals.gap + v.arrivals.phase2).toBe(plan.rows.length);
  });

  it('a lost create response is adopted after the 180 s wait (by summary + reporter), never raised twice', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, {});
    w.jsm.inject('raiseRequest', 'lost');
    // The first raise is the identity probe: lost → UNKNOWN → adopted.
    expect((await w.drain()).at(-1)).toBe('DONE');
    const probes = [...w.h.jira.issues.values()].filter((i) => i.snap.summary === 'Floodgate identity probe');
    expect(probes).toHaveLength(1);
    expect(probes[0]!.snap.labels).toContain(tagFor((await w.h.store.getSeed('10000'))!.seedJobId, 'probe'));
  });

  it('a lost response in phase 2 is adopted by label without blocking the rest', async () => {
    const w = await world((_h, jsm) => {
      // Request types that expose labels: the label lands with the create, so adopt-by-label applies.
      for (const t of jsm.types) t.fields.push({ fieldId: 'labels', required: false, validValues: [], schemaType: 'array' });
    });
    await startSeed(w.sd, WHO, {});
    let n = 0;
    const raise = w.jsm.raiseRequest.bind(w.jsm);
    w.jsm.raiseRequest = async (input) => {
      if (++n === 120) w.jsm.inject('raiseRequest', 'lost');
      return raise(input);
    };
    expect((await w.drain()).at(-1)).toBe('DONE');
    const p = (await w.h.store.getSeed('10000'))!;
    expect(w.h.jira.issues.size).toBe(JSON.parse(p.planJson!).rows.length + 2);
    expect(w.jsm.calls.filter((c) => c.op === 'raiseRequest')).toHaveLength(JSON.parse(p.planJson!).rows.length + 1);
    expect(p.doneCount).toBe(JSON.parse(p.planJson!).rows.length);
  });

  it('429 continues later; 403 stops with plain words and Retry resumes the same step', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, {});
    w.jsm.inject('createCustomer', '429');
    w.jsm.inject('createOrganization', '403');
    expect(await w.drain(1)).toEqual(['FAILED']);
    let v = (await seedView(w.h.store, '10000'))!;
    expect(v.failedStep).toBe('ORGS');
    expect(v.lastError).toMatch(/Floodgate needs permission to manage customers and organizations/);
    expect(v.lastError).not.toMatch(/\{/);
    await retrySeed(w.sd, '10000');
    const out = await w.drain();
    expect(out).toContain('CONTINUE');
    expect(out.at(-1)).toBe('DONE');
    v = (await seedView(w.h.store, '10000'))!;
    expect(v.setup.orgs).toBe(3);
    expect(w.jsm.orgs.size).toBe(3);
    expect(w.jsm.customers.size).toBe(56);
  });

  it('identity probe: a site that raises requests as the app stops before any arrival (never admin-authored requests)', async () => {
    const w = await world((_h, jsm) => (jsm.reporterOverride = 'app-floodgate'));
    await startSeed(w.sd, WHO, {});
    expect((await w.drain()).at(-1)).toBe('FAILED');
    const v = (await seedView(w.h.store, '10000'))!;
    expect(v.failedStep).toBe('PROBE');
    expect(v.lastError).toMatch(/raise requests on behalf of customers/);
    expect(w.jsm.calls.filter((c) => c.op === 'raiseRequest')).toHaveLength(1);
  });

  it('preflight: needs two fillable request types and the link type; required selects are filled from their first value', async () => {
    const w = await world((_h, jsm) => {
      jsm.types = jsm.types.slice(0, 3);
      jsm.types[1]!.fields.push({ fieldId: 'customfield_1', required: true, validValues: [], schemaType: 'user' });
      jsm.types[2]!.fields.push({ fieldId: 'customfield_1', required: true, validValues: [], schemaType: 'any' });
    });
    await startSeed(w.sd, WHO, {});
    expect((await w.drain()).at(-1)).toBe('FAILED');
    expect((await seedView(w.h.store, '10000'))!.lastError).toMatch(/^Floodgate's demo needs at least two request types in this project\. Skipped: Billing, Invoices & PDF export/);

    const w2 = await world((_h, jsm) => {
      jsm.types = jsm.types.slice(0, 2);
      jsm.types[1]!.fields.push({ fieldId: 'customfield_2', required: true, validValues: ['901', '902'], schemaType: 'option' });
    });
    await startSeed(w2.sd, WHO, {});
    expect((await w2.drain()).at(-1)).toBe('DONE');
    expect((await seedView(w2.h.store, '10000'))!.mapping).toMatchObject({ login: 'Login & SSO', billing: 'Billing', general: 'Billing' });

    const w3 = await world((_h, jsm) => (jsm.linkTypes = []));
    await startSeed(w3.sd, WHO, {});
    expect((await w3.drain()).at(-1)).toBe('FAILED');
    expect((await seedView(w3.h.store, '10000'))!.lastError).toMatch(/"Problem\/Incident" link type is missing/);
  });

  it('one worker at a time; start refuses while running, after DONE, and on a bad email', async () => {
    const w = await world();
    const p = await startSeed(w.sd, WHO, {});
    await expect(startSeed(w.sd, WHO, {})).rejects.toBeInstanceOf(SeedConflict);
    await w.h.store.claimSeed('10000', 'other-worker', w.h.now(), 60_000);
    expect((await runSeed(w.sd, { kind: 'seed', projectId: '10000', seedJobId: p.seedJobId })).outcome).toBe('LEASED');
    expect((await runSeed(w.sd, { kind: 'seed', projectId: '10000', seedJobId: 'old-job' })).outcome).toBe('STALE');
    w.h.clock.now += 61_000;
    expect((await w.drain()).at(-1)).toBe('DONE');
    await expect(startSeed(w.sd, WHO, {})).rejects.toThrow(/Remove demo data first/);
    const w2 = await world();
    await expect(startSeed(w2.sd, WHO, { portalEmail: 'not-an-email' })).rejects.toBeInstanceOf(SeedStop);
    await expect(startSeed(w2.sd, WHO, { compression: 0 })).rejects.toBeInstanceOf(SeedStop);
  });

  it('judge profile (c = 10): one handover, in the gap, so phase 2 runs inside one invocation', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, {});
    const handovers: number[] = [];
    const push = w.sd.push;
    w.sd.push = async (ev, d) => {
      handovers.push(w.h.now() + d * 1000);
      return push(ev, d);
    };
    expect((await w.drain()).at(-1)).toBe('DONE');
    const p = (await w.h.store.getSeed('10000'))!;
    const plan = JSON.parse(p.planJson!);
    expect(handovers).toHaveLength(1);
    const phase2Start = p.clockStartMs! + plan.phase2StartSec * 1000;
    expect(handovers[0]!).toBeLessThan(phase2Start);
    expect(p.clockStartMs! + plan.durationSec * 1000 - handovers[0]!).toBeLessThan(SEED_BUDGET_MS);
  });

  it('a worker that outlived its lease stops instead of overwriting the new holder', async () => {
    const w = await world();
    const p = await startSeed(w.sd, WHO, {});
    let stolen = false;
    const create = w.jsm.createCustomer.bind(w.jsm);
    w.jsm.createCustomer = async (email, name) => {
      if (!stolen && w.jsm.customers.size === 10) {
        stolen = true;
        w.h.clock.now += 130_000; // past the 120 s lease
        expect(await w.h.store.claimSeed('10000', 'newer-worker', w.h.now(), 120_000)).toBe(true);
      }
      return create(email, name);
    };
    expect((await runSeed(w.sd, { kind: 'seed', projectId: '10000', seedJobId: p.seedJobId }, 'old-worker')).outcome).toBe('LEASED');
    expect((await w.h.store.getSeed('10000'))!.leaseOwner).toBe('newer-worker');
  });

  it('a run longer than one invocation budget hands over with a delayed event (production profile, c = 1)', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, { compression: 1 });
    const out = await w.drain(200);
    expect(out.filter((o) => o === 'CONTINUE').length).toBeGreaterThan(1);
    expect(out.at(-1)).toBe('DONE');
    const p = (await w.h.store.getSeed('10000'))!;
    expect(w.h.now() - p.clockStartMs!).toBeGreaterThan(SEED_BUDGET_MS);
  });

  it('Remove demo data deletes demo issues and parents, the organizations, the ledger rows, and leaves the profile off', async () => {
    const w = await world();
    await startSeed(w.sd, WHO, {});
    await w.drain();
    w.h.jira.addRequest({ key: 'SUP-1', summary: 'a real customer request', serviceKey: '2' });
    const st = (await w.h.store.listStorms('10000', 5))[0]!;
    await w.h.store.updateStorm(st.stormId, { parentKey: 'SUP-1999' });
    w.h.jira.addRequest({ key: 'SUP-1999', summary: 'Storm parent', serviceKey: null, labels: [`floodgate-storm-${st.stormId}`] });
    await startRemoval(w.sd, '10000', 'lead-1');
    expect((await w.drain()).at(-1)).toBe('REMOVED');
    expect([...w.h.jira.issues.keys()]).toEqual(['SUP-1']);
    expect(w.jsm.orgs.size).toBe(0);
    expect(await w.h.store.velocities('10000', 0, w.h.now())).toEqual({});
    expect((await w.h.store.getStorm(st.stormId))!.phase).toBe('DISMISSED');
    expect((await w.h.store.getConfig('10000'))!.demoCompression).toBeNull();
    expect(w.h.store.auditRows.some((a) => a.action === 'DEMO_REMOVED' && /customer accounts remain/.test(a.detail))).toBe(true);
    // and the judge can seed again
    await startSeed(w.sd, WHO, {});
    expect((await w.drain()).at(-1)).toBe('DONE');
  });

  it('Remove demo data waits for a running fold on the demo storm', async () => {
    const w = await world();
    await w.h.store.insertStorm(storm({ stormId: 's-demo', isDemo: true }));
    await w.h.store.insertJob(job({ jobId: 'j-run', stormId: 's-demo', status: 'RUNNING' }));
    await expect(startRemoval(w.sd, '10000', 'lead-1')).rejects.toThrow(/still running/);
  });

  it('required free-text, number and date fields get labelled demo defaults; users and unknown schemas cannot be filled', () => {
    const now = Date.UTC(2026, 11, 1);
    expect(fillValue({ validValues: [], schemaType: 'string' }, now)).toBe('Demo data (Floodgate)');
    expect(fillValue({ validValues: [], schemaType: 'number' }, now)).toBe(1);
    expect(fillValue({ validValues: [], schemaType: 'date' }, now)).toBe('2026-12-01');
    expect(fillValue({ validValues: ['7'], schemaType: 'array' }, now)).toEqual([{ id: '7' }]);
    expect(fillValue({ validValues: [], schemaType: 'user' }, now)).toBeNull();
  });

  it('a FAILED seeding can only be retried or removed (a fresh start would leave the first run behind)', async () => {
    const w = await world((_h, jsm) => (jsm.reporterOverride = 'app-floodgate'));
    await startSeed(w.sd, WHO, {});
    await w.drain();
    await expect(startSeed(w.sd, WHO, {})).rejects.toThrow(/Retry it, or Remove demo data first/);
    await startRemoval(w.sd, '10000', 'lead-1');
    expect((await w.drain()).at(-1)).toBe('REMOVED');
    expect([...w.h.jira.issues.values()].filter((i) => i.snap.labels.includes('floodgate-demo'))).toEqual([]);
  });

  it('Remove demo data is refused while seeding runs, even when the lease looks free', async () => {
    const w = await world();
    const p = await startSeed(w.sd, WHO, {});
    await w.h.store.putSeed({ ...p, step: 'PHASE1', leaseOwner: null, leaseUntilMs: 0 });
    await expect(startRemoval(w.sd, '10000', 'lead-1')).rejects.toThrow(/still running/);
  });

  it('Remove demo data leaves a real storm and a pre-existing organization alone', async () => {
    const w = await world((_h, jsm) => jsm.orgs.set('77', 'Acme Freight'));
    await startSeed(w.sd, WHO, {});
    await w.drain();
    const demo = (await w.h.store.listStorms('10000', 5))[0]!;
    // A real storm on another request type while the demo profile was on (stamped isDemo by the project profile).
    w.h.jira.addRequest({ key: 'SUP-1', summary: 'real outage', serviceKey: '5', createdMs: w.h.now() });
    await w.h.store.recordArrival({ issueId: 'id-SUP-1', issueKey: 'SUP-1', projectId: '10000', serviceKey: '5', createdMs: w.h.now(), reporterId: 'c', isCustomer: true, orgIds: [], via: 'trigger' }, w.h.now());
    await w.h.store.insertStorm(storm({ stormId: 's-real', serviceKey: '5', isDemo: true, t0Ms: w.h.now() - 1000, detectedMs: w.h.now(), parentKey: 'SUP-2' }));
    w.h.jira.addRequest({ key: 'SUP-2', summary: 'real parent', serviceKey: null });
    await startRemoval(w.sd, '10000', 'lead-1');
    expect((await w.drain()).at(-1)).toBe('REMOVED');
    expect(w.h.jira.issues.has('SUP-1') && w.h.jira.issues.has('SUP-2')).toBe(true);
    expect((await w.h.store.getStorm('s-real'))!.phase).toBe('OPEN');
    expect((await w.h.store.getStorm(demo.stormId))!.phase).toBe('DISMISSED');
    expect([...w.jsm.orgs.entries()]).toEqual([['77', 'Acme Freight']]);
  });
});
