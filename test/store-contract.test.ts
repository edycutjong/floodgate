/**
 * One contract, two stores. MemoryStore always runs; SqlStore runs the same cases against a real TiDB (Forge SQL's
 * engine) when FLOODGATE_TIDB_URL is set — `npm run test:tidb` starts the container.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/store/memory';
import { SqlStore } from '../src/store/sql';
import { defaultConfig, type Store } from '../src/store/types';
import { item, job, storm } from './support/builders';
import { freshTidb, TIDB_URL } from './support/tidb';

type Factory = () => Promise<{ store: Store; close: () => Promise<void> }>;
const factories: [string, Factory][] = [['memory', async () => ({ store: new MemoryStore(), close: async () => {} })]];
if (TIDB_URL)
  factories.push([
    'tidb',
    async () => {
      const t = await freshTidb();
      return { store: new SqlStore(t.exec), close: t.close };
    },
  ]);

describe.each(factories)('Store contract: %s', (_name, make) => {
  let store: Store;
  let close: () => Promise<void>;
  beforeAll(async () => ({ store, close } = await make()));
  afterAll(async () => close());

  it('config round-trips with nullable fields, and the reconcile slot is claimed once', async () => {
    const c = { ...defaultConfig('p1', 'SUP', 5), demoCompression: 10, orgFieldId: 'customfield_10002', minutesPerRequest: 6.5 };
    await store.upsertConfig(c);
    expect(await store.getConfig('p1')).toEqual(c);
    await store.upsertConfig({ ...c, sFold: 0.25 });
    expect((await store.getConfig('p1'))!.sFold).toBe(0.25);
    expect(await store.claimReconcile('p1', 1000, 30_000)).toBe(true);
    expect(await store.claimReconcile('p1', 2000, 30_000)).toBe(false);
    expect(await store.claimReconcile('p1', 40_000, 30_000)).toBe(true);
  });

  it('arrival ledger is idempotent and velocity is exact', async () => {
    const a = { issueId: '1', issueKey: 'SUP-1', projectId: 'p1', serviceKey: 'login', createdMs: 60_000, reporterId: 'u1', isCustomer: true, orgIds: ['o1', 'o2'], via: 'trigger' as const };
    expect(await store.recordArrival(a, 1)).toBe(true);
    expect(await store.recordArrival(a, 2)).toBe(false);
    await store.recordArrival({ ...a, issueId: '2', issueKey: 'SUP-2', createdMs: 90_000 }, 3);
    await store.recordArrival({ ...a, issueId: '3', issueKey: 'SUP-3', serviceKey: 'billing', createdMs: 95_000 }, 3);
    expect(await store.arrivals('p1', 'login', 0, 100_000)).toEqual([60_000, 90_000]);
    expect(await store.velocities('p1', 60_000, 100_000)).toEqual({ login: 1, billing: 1 });
    const l = await store.ledger('p1', 0);
    expect(l.map((x) => x.issueKey).sort()).toEqual(['SUP-1', 'SUP-2', 'SUP-3']);
    expect(l.find((x) => x.issueKey === 'SUP-1')!.orgIds).toEqual(['o1', 'o2']);
    expect(await store.rebuildBuckets('p1', 0)).toBeGreaterThan(0);
  });

  it('one active storm per service: a racing second insert loses', async () => {
    expect(await store.insertStorm(storm({ stormId: 's-a', projectId: 'p1', activeKey: 'p1:login' }))).toBe(true);
    expect(await store.insertStorm(storm({ stormId: 's-b', projectId: 'p1', activeKey: 'p1:login' }))).toBe(false);
    expect((await store.activeStorm('p1', 'login'))!.stormId).toBe('s-a');
    await store.updateStorm('s-a', { activeKey: null, phase: 'CLOSED', parentKey: 'SUP-900', isDemo: true });
    expect(await store.activeStorm('p1', 'login')).toBeNull();
    expect((await store.stormByParent('SUP-900'))!.isDemo).toBe(true);
    expect(await store.insertStorm(storm({ stormId: 's-b', projectId: 'p1', activeKey: 'p1:login' }))).toBe(true);
    expect((await store.listStorms('p1', 10)).length).toBe(2);
  });

  it('storm writer lease: one holder, renew only by the holder, takeover only after expiry', async () => {
    await store.insertStorm(storm({ stormId: 's-l', activeKey: null }));
    expect(await store.acquireLease('s-l', 'j1', 'w1', 1000, 600_000)).toBe(true);
    expect(await store.acquireLease('s-l', 'j2', 'w2', 2000, 600_000)).toBe(false);
    expect(await store.renewLease('s-l', 'w2', 3000, 600_000)).toBe(false);
    expect(await store.renewLease('s-l', 'w1', 3000, 600_000)).toBe(true);
    expect(await store.renewLease('s-l', 'w1', 3000, 600_000)).toBe(true); // same ms: still reported as held
    expect(await store.acquireLease('s-l', 'j2', 'w2', 700_000, 600_000)).toBe(true); // w1 expired
    expect(await store.renewLease('s-l', 'w1', 700_001, 600_000)).toBe(false);
    await store.releaseLease('s-l', 'w1'); // not the holder: no effect
    expect((await store.getStorm('s-l'))!.writerOwner).toBe('w2');
    await store.releaseLease('s-l', 'w2');
    expect((await store.getStorm('s-l'))!.writerOwner).toBeNull();
  });

  it('jobs: unique fingerprint per storm, one cascade per storm, conditional status updates', async () => {
    expect(await store.insertJob(job({ jobId: 'j-1', stormId: 's-j', fingerprint: 'A' }))).toBe(true);
    expect(await store.insertJob(job({ jobId: 'j-2', stormId: 's-j', fingerprint: 'A' }))).toBe(false);
    expect(await store.insertJob(job({ jobId: 'c-1', stormId: 's-j', kind: 'CASCADE', fingerprint: 'cascade:s-j', cascadeGuard: 's-j' }))).toBe(true);
    expect(await store.insertJob(job({ jobId: 'c-2', stormId: 's-j', kind: 'CASCADE', fingerprint: 'cascade:x', cascadeGuard: 's-j' }))).toBe(false);
    expect(await store.updateJob('j-1', { status: 'APPROVED', approvedBy: 'acc-1', approvedMs: 5 }, ['PROPOSED'])).toBe(true);
    expect(await store.updateJob('j-1', { status: 'APPROVED' }, ['PROPOSED'])).toBe(false);
    expect(await store.updateJob('j-1', { heartbeatMs: 9 }, ['APPROVED'])).toBe(true);
    expect(await store.updateJob('j-1', { heartbeatMs: 9 }, ['APPROVED'])).toBe(true); // unchanged values still match
    const j = (await store.getJob('j-1'))!;
    expect([j.status, j.approvedBy, j.heartbeatMs]).toEqual(['APPROVED', 'acc-1', 9]);
    expect((await store.jobsForStorm('s-j')).map((x) => x.jobId)).toEqual(['j-1', 'c-1']);
    expect((await store.liveJobs()).map((x) => x.jobId)).toContain('j-1');
  });

  it('items: next non-terminal item, exclusions, updates; insert is idempotent', async () => {
    const keys = ['SUP-10', 'SUP-11', 'SUP-12'];
    await store.insertItems(keys.map((k) => item(k, { jobId: 'j-i', orgIds: ['o1'] })));
    await store.insertItems([item('SUP-10', { jobId: 'j-i', step: 'DONE' })]);
    expect((await store.items('j-i')).map((i) => i.step)).toEqual(['PENDING', 'PENDING', 'PENDING']);
    await store.updateItem('j-i', 'SUP-10', { step: 'DONE', commentId: 'c9', postStatus: '10001', postUpdatedMs: 77, unknownOp: null });
    await store.updateItem('j-i', 'SUP-11', { step: 'HELD_UNKNOWN', unknownOp: 'COMMENT', unknownAtMs: 5 });
    const next = await store.nextItem('j-i');
    expect(next!.issueKey).toBe('SUP-11');
    expect(next!.unknownOp).toBe('COMMENT');
    expect((await store.nextItem('j-i', ['SUP-11']))!.issueKey).toBe('SUP-12');
    const done = (await store.items('j-i')).find((i) => i.issueKey === 'SUP-10')!;
    expect([done.commentId, done.postStatus, done.postUpdatedMs, done.orgIds]).toEqual(['c9', '10001', 77, ['o1']]);
  });

  it('claims: a request belongs to one fold job only', async () => {
    expect(await store.claim('j-a', ['K-1', 'K-2'])).toEqual(['K-1', 'K-2']);
    expect(await store.claim('j-b', ['K-2', 'K-3'])).toEqual(['K-3']);
    expect(await store.claim('j-a', ['K-1'])).toEqual(['K-1']); // re-claim by the owner is idempotent
    expect(await store.claimedBy(['K-1', 'K-2', 'K-3', 'K-4'])).toEqual({ 'K-1': 'j-a', 'K-2': 'j-a', 'K-3': 'j-b' });
    await store.unclaim('j-b', ['K-2', 'K-3']);
    expect(await store.claimedBy(['K-2', 'K-3'])).toEqual({ 'K-2': 'j-a' });
  });

  it('conditional item update, abandoned approvals and whole-job unclaim', async () => {
    await store.insertItems([item('SUP-20', { jobId: 'j-c' }), item('SUP-21', { jobId: 'j-c' })]);
    expect(await store.updateItemIf('j-c', 'SUP-20', { step: 'CANCELLED' }, ['PENDING'])).toBe(true);
    expect(await store.updateItemIf('j-c', 'SUP-20', { step: 'CANCELLED' }, ['PENDING'])).toBe(false);
    await store.updateItem('j-c', 'SUP-21', { step: 'LINKED' });
    expect(await store.updateItemIf('j-c', 'SUP-21', { step: 'CANCELLED' }, ['PENDING'])).toBe(false);
    expect((await store.items('j-c')).map((i) => i.step)).toEqual(['CANCELLED', 'LINKED']);
    await store.insertJob(job({ jobId: 'j-old', stormId: 's-c', fingerprint: 'o', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: 100 }));
    await store.insertJob(job({ jobId: 'j-new', stormId: 's-c', fingerprint: 'n', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: 900 }));
    await store.insertJob(job({ jobId: 'j-rovo', stormId: 's-c', fingerprint: 'r', status: 'PROPOSED', proposedBy: 'rovo', heartbeatMs: 100 }));
    await store.insertJob(job({ jobId: 'j-ok', stormId: 's-c', fingerprint: 'k', status: 'APPROVED', proposedBy: 'ui', heartbeatMs: 100 }));
    expect((await store.staleApprovals(500)).map((j) => j.jobId)).toEqual(['j-old']);
    await store.claim('j-old', ['K-7', 'K-8']);
    await store.claim('j-new', ['K-9']);
    await store.unclaimJob('j-old');
    expect(await store.claimedBy(['K-7', 'K-8', 'K-9'])).toEqual({ 'K-9': 'j-new' });
  });

  it('orphan claims: only jobs that ended unapproved (superseded / dismissed) are listed', async () => {
    await store.insertJob(job({ jobId: 'o-sup', stormId: 's-o', fingerprint: 'os', status: 'SUPERSEDED', approvedBy: null }));
    await store.insertJob(job({ jobId: 'o-dis', stormId: 's-o', fingerprint: 'od', status: 'DISMISSED', approvedBy: null }));
    await store.insertJob(job({ jobId: 'o-app', stormId: 's-o', fingerprint: 'oa', status: 'APPROVED', approvedBy: 'lead' }));
    await store.insertJob(job({ jobId: 'o-acc', stormId: 's-o', fingerprint: 'oc', status: 'ACCEPTED', proposedBy: 'rovo', approvedBy: null }));
    await store.claim('o-sup', ['O-1']);
    await store.claim('o-dis', ['O-2']);
    await store.claim('o-app', ['O-3']);
    await store.claim('o-acc', ['O-4']);
    expect((await store.orphanClaimJobs()).sort()).toEqual(['o-dis', 'o-sup']);
  });

  it('previews, variants, refusals and audit round-trip', async () => {
    const rows = [{ key: 'SUP-1', service: 'login', createdMs: 5, score: 0.4, code: null, codeOnly: false, orgIds: ['o1'], matched: ['sso'], summary: 'SSO down' }];
    await store.savePreview({ previewId: 'pv-1', stormId: 's-p', createdMs: 10, serviceSet: ['login', 'billing'], centroidVersion: 'c1', t0Ms: 3, rows });
    await store.savePreview({ previewId: 'pv-2', stormId: 's-p', createdMs: 20, serviceSet: ['login'], centroidVersion: 'c2', t0Ms: 3, rows: [] });
    expect((await store.getPreview('pv-1'))!.rows).toEqual(rows);
    expect((await store.getPreview('pv-1'))!.serviceSet).toEqual(['login', 'billing']);
    expect((await store.latestPreview('s-p'))!.previewId).toBe('pv-2');
    await store.saveVariants('j-v', { o1: 'Hi Acme' });
    await store.saveVariants('j-v', { o1: 'Hello Acme', o2: 'Hi Birchwood' });
    expect(await store.variants('j-v')).toEqual({ o1: 'Hello Acme', o2: 'Hi Birchwood' });
    await store.saveVariants('j-v', { o2: 'Only Birchwood' }); // replaces: o1 is gone
    expect(await store.variants('j-v')).toEqual({ o2: 'Only Birchwood' });
    await store.saveVariants('j-v', {});
    expect(await store.variants('j-v')).toEqual({});
    await store.saveRefusals([
      { stormId: 's-p', issueKey: 'SUP-2', code: 'NOT_SIMILAR', detail: 'Not similar enough (0.12 < 0.22)', score: 0.12 },
      { stormId: 's-p', issueKey: 'SUP-3', code: 'CLOSED', detail: 'Already resolved', score: null },
    ]);
    expect(await store.refusal('SUP-2')).toEqual({ stormId: 's-p', issueKey: 'SUP-2', code: 'NOT_SIMILAR', detail: 'Not similar enough (0.12 < 0.22)', score: 0.12 });
    expect((await store.refusals('s-p')).length).toBe(2);
    await store.audit({ atMs: 1, actor: 'acc-1', action: 'APPROVE_FOLD', stormId: 's-p', detail: '12 requests' });
    expect((await store.auditFor('s-p'))[0]!.action).toBe('APPROVE_FOLD');
  });

  it('suggested exclusions: saved per job, replaced on a re-proposal, decided per row', async () => {
    await store.saveSuggestions('j-sg', [
      { issueKey: 'SUP-9', reason: 'Billing, not sign-in' },
      { issueKey: 'SUP-2', reason: 'How-to question' },
      { issueKey: 'SUP-9', reason: 'duplicate key ignored' },
    ]);
    const first = await store.suggestions('j-sg');
    expect(first.map((x) => [x.issueKey, x.state, x.decidedBy])).toEqual([['SUP-2', 'PENDING', null], ['SUP-9', 'PENDING', null]]);
    expect(first[1]!.reason).toBe('Billing, not sign-in');
    expect(await store.decideSuggestion('j-sg', 'SUP-2', 'ACCEPTED', 'acc-1')).toBe(true);
    expect(await store.decideSuggestion('j-sg', 'SUP-9', 'KEPT', 'acc-1')).toBe(true);
    expect(await store.decideSuggestion('j-sg', 'SUP-77', 'KEPT', 'acc-1')).toBe(false);
    expect((await store.suggestions('j-sg')).map((x) => [x.issueKey, x.state, x.decidedBy])).toEqual([['SUP-2', 'ACCEPTED', 'acc-1'], ['SUP-9', 'KEPT', 'acc-1']]);
    await store.saveSuggestions('j-sg', [{ issueKey: 'SUP-3', reason: 'later' }]);
    expect((await store.suggestions('j-sg')).map((x) => [x.issueKey, x.state])).toEqual([['SUP-3', 'PENDING']]);
    expect(await store.suggestions('j-none')).toEqual([]);
  });

  it('seed progress round-trips; the seed lease has one holder; seed items upsert', async () => {
    const p = {
      projectId: 'p-seed', seedJobId: 'job-1', step: 'PREFLIGHT' as const, failedStep: null, doneCount: 0, total: 0, lastError: null,
      startedMs: 1000, clockStartMs: null, planJson: null, stateJson: '{}', leaseOwner: null, leaseUntilMs: 0, updatedMs: 1000,
    };
    await store.putSeed(p);
    expect(await store.getSeed('p-seed')).toEqual(p);
    expect(await store.claimSeed('p-seed', 'w1', 2000, 60_000)).toBe(true);
    expect(await store.claimSeed('p-seed', 'w2', 3000, 60_000)).toBe(false);
    expect(await store.claimSeed('p-seed', 'w1', 3000, 60_000)).toBe(true);
    expect(await store.claimSeed('p-seed', 'w2', 70_000, 60_000)).toBe(true);
    expect(await store.claimSeed('nope', 'w1', 1, 1)).toBe(false);
    const cur = (await store.getSeed('p-seed'))!;
    await store.putSeed({ ...cur, step: 'FAILED', failedStep: 'CUSTOMERS', lastError: 'x'.repeat(2000), clockStartMs: 5, planJson: '{"a":1}' });
    expect((await store.getSeed('p-seed'))!.failedStep).toBe('CUSTOMERS');
    expect((await store.getSeed('p-seed'))!.clockStartMs).toBe(5);
    await store.putSeedItem({ jobId: 'job-1', rowId: '7', issueKey: null, state: 'UNKNOWN', atMs: 10 });
    await store.putSeedItem({ jobId: 'job-1', rowId: '7', issueKey: 'SUP-7', state: 'POSTED', atMs: 20 });
    await store.putSeedItem({ jobId: 'job-1', rowId: 'probe', issueKey: 'SUP-1', state: 'CREATED', atMs: 5 });
    const items = (await store.seedItems('job-1')).sort((a, b) => a.atMs - b.atMs);
    expect(items).toEqual([
      { jobId: 'job-1', rowId: 'probe', issueKey: 'SUP-1', state: 'CREATED', atMs: 5 },
      { jobId: 'job-1', rowId: '7', issueKey: 'SUP-7', state: 'POSTED', atMs: 20 },
    ]);
  });

  it('forgetArrivals drops demo rows and their velocity; prune drops old buckets and ledger rows', async () => {
    await store.upsertConfig(defaultConfig('p-prune', 'PR', 1));
    const base = { projectId: 'p-prune', serviceKey: 'svc', reporterId: 'r', isCustomer: true, orgIds: [], via: 'trigger' as const };
    await store.recordArrival({ ...base, issueId: 'pr-1', issueKey: 'PR-1', createdMs: 60_000 }, 1);
    await store.recordArrival({ ...base, issueId: 'pr-2', issueKey: 'PR-2', createdMs: 10 * 86_400_000 }, 1);
    await store.recordArrival({ ...base, issueId: 'pr-3', issueKey: 'PR-3', createdMs: 10 * 86_400_000 + 1 }, 1);
    expect(await store.forgetArrivals('p-prune', ['PR-3', 'PR-404'])).toBe(1);
    expect(await store.velocities('p-prune', 0, 11 * 86_400_000)).toEqual({ svc: 2 });
    const r = await store.prune(86_400_000, 86_400_000);
    expect(r.ledger).toBeGreaterThanOrEqual(1);
    expect(r.buckets).toBeGreaterThanOrEqual(1);
    expect(await store.velocities('p-prune', 0, 11 * 86_400_000)).toEqual({ svc: 1 });
    expect((await store.listConfigs()).some((c) => c.projectId === 'p-prune')).toBe(true);
  });
});
