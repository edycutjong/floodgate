/**
 * The app layer as Forge sees it: permissions from Jira's answer about the viewer, ids from the client scoped to the
 * viewer's project, the trigger/reconcile ledger feed, reconcile-on-open, the janitor and settings validation.
 */
import { describe, expect, it } from 'vitest';
import * as app from '../src/app';
import type { AppDeps, Permission, SeedEvent, Viewer } from '../src/app';
import { harness, T0, type Harness } from './support/harness';
import { FakeJsm } from './support/fake-jsm';
import { job, storm } from './support/builders';

const SUMMARIES = ['SSO sign-in fails with AUTH-502', 'Cannot log in, SSO error AUTH-502', 'SSO login broken AUTH-502 since this morning'];
const ALL: Permission[] = ['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS', 'LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES'];

function world(h: Harness) {
  const seeds: SeedEvent[] = [];
  const deps: AppDeps = { store: h.store, jira: h.jira, now: h.now, pushFold: h.push, pushSeed: async (ev) => void seeds.push(ev) };
  const viewer = (grant: readonly Permission[] = ALL, over: Partial<Viewer> = {}): Viewer => ({
    accountId: 'lead-1',
    projectId: '10000',
    projectKey: 'SUP',
    permissions: async (keys) => Object.fromEntries(keys.map((k) => [k, grant.includes(k)])),
    ...over,
  });
  return { deps, seeds, viewer };
}

const created = (key: string, projectTypeKey = 'service_desk', projectId = '10000') => ({ issue: { id: `id-${key}`, key, fields: { project: { id: projectId, projectTypeKey } } } });

/** 14 storm requests over ~4.5 min, plus one internal-reporter row and one opted-out row inside the storm. */
async function storm14(h: Harness, deps: AppDeps) {
  for (let i = 0; i < 14; i++) {
    const key = `SUP-${600 + i}`;
    h.clock.now = T0 + i * 20_000;
    h.jira.addRequest({ key, summary: SUMMARIES[i % 3]!, description: 'Single sign-on redirects back with AUTH-502.', createdMs: h.clock.now, orgs: [{ id: i % 2 ? 'birchwood' : 'acme', name: i % 2 ? 'Birchwood Dental' : 'Acme Freight' }] });
    expect(await app.onIssueCreated(deps, created(key))).toBe('RECORDED');
  }
  h.jira.addRequest({ key: 'SUP-650', summary: SUMMARIES[0]!, description: 'Agent-raised on behalf of nobody.', createdMs: T0 + 30_000, reporter: { accountId: 'agent-9', displayName: 'Agent Nine', accountType: 'atlassian' } });
  await app.onIssueCreated(deps, created('SUP-650'));
  h.jira.addRequest({ key: 'SUP-651', summary: SUMMARIES[1]!, description: 'Single sign-on redirects back with AUTH-502.', createdMs: T0 + 40_000, labels: ['floodgate-skip'] });
  await app.onIssueCreated(deps, created('SUP-651'));
  return (await h.store.activeStorm('10000', 'login'))!;
}

describe('authorization comes from Jira, never from inputs', () => {
  it('no BROWSE_PROJECTS → getState refuses; a viewer without agent permissions sees canAct=false and cannot act', async () => {
    const h = await harness();
    const { deps, viewer } = world(h);
    await expect(app.getState(deps, viewer([]))).rejects.toBeInstanceOf(app.Forbidden);
    const s = await storm14(h, deps);
    const reader = viewer(['BROWSE_PROJECTS']);
    expect((await app.getState(deps, reader)).canAct).toBe(false);
    const p = await app.getPreview(deps, reader, { stormId: s.stormId });
    await expect(app.approve(deps, reader, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: 'We are on it.' })).rejects.toBeInstanceOf(app.Forbidden);
    await expect(app.resolve(deps, reader, { stormId: s.stormId, fixNote: 'Fixed.' })).rejects.toBeInstanceOf(app.Forbidden);
    await expect(app.dismiss(deps, reader, { stormId: s.stormId, what: 'storm' })).rejects.toBeInstanceOf(app.Forbidden);
    await expect(app.saveSettings(deps, viewer(['BROWSE_PROJECTS', 'LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES']), { sFold: 0.3 })).rejects.toBeInstanceOf(app.Forbidden);
    expect(await h.store.jobsForStorm(s.stormId)).toEqual([]);
    expect(h.jira.writes).toEqual([]);
    await expect(app.getState(deps, viewer(ALL, { accountId: '' }))).rejects.toThrow(/Sign in/);
  });

  it('a storm, preview or job id from another project is not found, whatever the viewer may do there', async () => {
    const h = await harness();
    const { deps, viewer } = world(h);
    const s = await storm14(h, deps);
    const p = await app.getPreview(deps, viewer(), { stormId: s.stormId });
    const other = viewer(ALL, { projectId: '20000', projectKey: 'OPS' });
    await expect(app.getPreview(deps, other, { stormId: s.stormId })).rejects.toBeInstanceOf(app.NotFound);
    await expect(app.approve(deps, other, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: 'x' })).rejects.toBeInstanceOf(app.NotFound);
    await expect(app.resolve(deps, other, { stormId: s.stormId, fixNote: 'x' })).rejects.toBeInstanceOf(app.NotFound);
    await expect(app.report(deps, other, { stormId: s.stormId })).rejects.toBeInstanceOf(app.NotFound);
    await expect(app.getPreview(deps, viewer(), { stormId: { $ne: 1 } })).rejects.toBeInstanceOf(app.NotFound);
    await h.store.insertJob(job({ jobId: 'j-x', stormId: s.stormId }));
    await expect(app.jobControl(deps, other, { jobId: 'j-x', op: 'pause' })).rejects.toBeInstanceOf(app.NotFound);
  });
});

describe('ledger feed', () => {
  it('a warm instance does not keep skipping a project that was onboarded after its first event', async () => {
    const h = await harness();
    const { deps } = world(h);
    const ev = (key: string) => ({ issue: { id: `id-${key}`, key, fields: { project: { id: '30000' } } } }); // no projectTypeKey
    expect(await app.onIssueCreated(deps, ev('NEW-1'))).toBe('NOT_WATCHED');
    await h.store.upsertConfig({ ...h.cfg, projectId: '30000', projectKey: 'NEW' });
    h.jira.addRequest({ key: 'NEW-2', projectId: '30000' });
    expect(await app.onIssueCreated(deps, ev('NEW-2'))).toBe('RECORDED');
  });

  it('created trigger: other project types and unwatched projects cost no REST read; parents never count; reporters keep their type', async () => {
    const h = await harness();
    const { deps } = world(h);
    expect(await app.onIssueCreated(deps, created('DEV-1', 'software'))).toBe('SKIPPED');
    expect(await app.onIssueCreated(deps, created('OPS-1', 'service_desk', '20000'))).toBe('NOT_WATCHED');
    expect(h.jira.calls).toEqual([]);
    h.jira.addRequest({ key: 'SUP-1', serviceKey: null, labels: ['floodgate-storm-abc'] });
    expect(await app.onIssueCreated(deps, created('SUP-1'))).toBe('NOT_A_REQUEST');
    h.jira.addRequest({ key: 'SUP-2', reporter: { accountId: 'agent-1', displayName: 'Agent', accountType: 'atlassian' } });
    expect(await app.onIssueCreated(deps, created('SUP-2'))).toBe('RECORDED');
    expect(await app.onIssueCreated(deps, created('SUP-2'))).toBe('DUPLICATE');
    expect(await app.onIssueCreated(deps, created('SUP-404'))).toBe('SKIPPED');
    const row = (await h.store.ledger('10000', 0)).find((r) => r.issueKey === 'SUP-2')!;
    expect(row).toMatchObject({ issueId: 'id-SUP-2', isCustomer: false, via: 'trigger' });
  });

  it('reconcile alone (every created event lost) records every request and opens the storm; a second pass adds nothing', async () => {
    const h = await harness();
    const { deps } = world(h);
    for (let i = 0; i < 14; i++) h.jira.addRequest({ key: `SUP-${700 + i}`, summary: SUMMARIES[i % 3]!, createdMs: T0 + i * 20_000 });
    h.clock.now = T0 + 14 * 20_000;
    expect(await app.reconcile(deps, '10000')).toEqual({ seen: 14, recorded: 14 });
    expect(await h.store.activeStorm('10000', 'login')).not.toBeNull();
    expect((await app.reconcile(deps, '10000')).recorded).toBe(0);
    expect((await h.store.getConfig('10000'))!.lastReconcileAt).toBe(h.clock.now);
  });

  it('getState pushes one reconcile when the last one is older than 15 s, never twice while one is in flight', async () => {
    const h = await harness();
    const { deps, seeds, viewer } = world(h);
    expect((await app.getState(deps, viewer())).reconciling).toBe(true);
    expect((await app.getState(deps, viewer())).reconciling).toBe(false);
    expect(seeds).toEqual([{ kind: 'reconcile', projectId: '10000' }]);
    await app.reconcile(deps, '10000');
    h.clock.now += 16_000;
    await app.getState(deps, viewer());
    expect(seeds).toHaveLength(2);
  });
});

describe('the whole lifecycle through the app layer', () => {
  it('trigger → storm → preview (internal reporter and opt-out refused) → approve → executor → parent resolved proposes → lead resolves → cascade', async () => {
    const h = await harness();
    const { deps, viewer } = world(h);
    const s = await storm14(h, deps);
    const state = await app.getState(deps, viewer());
    expect(state.active.map((a) => a.storm.stormId)).toEqual([s.stormId]);
    expect(state.gauges.find((g) => g.serviceKey === 'login')!.count).toBe(16);

    const p = await app.getPreview(deps, viewer(), { stormId: s.stormId });
    const code = Object.fromEntries(p.rows.map((r) => [r.key, r.code]));
    expect(code['SUP-650']).toBe('NOT_CUSTOMER');
    expect(code['SUP-651']).toBe('OPTED_OUT');
    const { jobId, total } = await app.approve(deps, viewer(), { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: 'We know sign-in is failing and are fixing it.' });
    expect(total).toBe(14);
    await h.drain();
    expect((await h.store.getJob(jobId))!.status).toBe('DONE');
    const log = await app.jobLog(deps, viewer(['BROWSE_PROJECTS']), { jobId });
    expect(log.items).toHaveLength(14);
    expect(log.items.every((i) => i.step === 'DONE')).toBe(true);
    await expect(app.jobLog(deps, viewer(ALL, { projectId: '20000', projectKey: 'OPS' }), { jobId })).rejects.toBeInstanceOf(app.NotFound);
    expect(h.jira.writes.some((w) => w.key === 'SUP-650' || w.key === 'SUP-651')).toBe(false);

    const parentKey = (await h.store.getStorm(s.stormId))!.parentKey!;
    expect(await app.onIssueUpdated(deps, { issue: { key: 'SUP-600' } })).toBe('NONE');
    const parent = h.jira.issues.get(parentKey)!.snap;
    parent.statusCategory = 'done';
    parent.statusId = '4';
    const before = h.jira.writes.length;
    expect(await app.onIssueUpdated(deps, { issue: { key: parentKey } })).toBe('PROPOSED');
    expect(h.jira.writes.slice(before).every((w) => w.op === 'postInternalComment')).toBe(true);

    const { jobId: cascadeId } = await app.resolve(deps, viewer(), { stormId: s.stormId, fixNote: 'Sign-in is fixed. Thanks for your patience.' });
    await h.drain();
    expect((await h.store.getJob(cascadeId))!.status).toBe('DONE');
    const rep = (await app.report(deps, viewer(), { stormId: s.stormId })).report!;
    expect(rep.estimate.label).toMatch(/estimate/i);
    expect((await app.report(deps, viewer(), {})).history!.length).toBe(1);
    expect((await app.explainRefusal(deps, viewer(), { issueKey: 'SUP-650' })).refusal!.code).toBe('NOT_CUSTOMER');
    await expect(app.explainRefusal(deps, viewer(), { issueKey: 'SUP-1 OR 1=1' })).rejects.toThrow(/look like/);
  });
});

describe('janitor and settings', () => {
  it('revives an approved job nobody ran, a running job with a stale heartbeat and an automatic pause whose event was lost; leaves lead-paused, waiting and fresh jobs', async () => {
    const h = await harness();
    const { deps } = world(h);
    await h.store.insertStorm(storm({ stormId: 'st-1' }));
    const now = h.clock.now;
    await h.store.insertJob(job({ jobId: 'j-lost', status: 'APPROVED', approvedBy: 'lead', approvedMs: now - 5 * 60_000, fingerprint: 'a' }));
    await h.store.insertJob(job({ jobId: 'j-dead', status: 'RUNNING', approvedBy: 'lead', approvedMs: now - 9e5, heartbeatMs: now - 5 * 60_000, fingerprint: 'b' }));
    await h.store.insertJob(job({ jobId: 'j-fresh', status: 'RUNNING', approvedBy: 'lead', approvedMs: now - 9e5, heartbeatMs: now - 10_000, fingerprint: 'c' }));
    await h.store.insertJob(job({ jobId: 'j-paused', status: 'PAUSED', approvedBy: 'lead', approvedMs: now - 9e5, pausedBy: 'lead', fingerprint: 'd' }));
    await h.store.insertJob(job({ jobId: 'j-429', status: 'PAUSED', approvedBy: 'lead', approvedMs: now - 9e5, heartbeatMs: now - 5 * 60_000, resumeAtMs: now - 60_000, fingerprint: 'f' }));
    await h.store.insertJob(job({ jobId: 'j-429-wait', status: 'PAUSED', approvedBy: 'lead', approvedMs: now - 9e5, heartbeatMs: now - 5 * 60_000, resumeAtMs: now + 60_000, fingerprint: 'g' }));
    await h.store.insertJob(job({ jobId: 'j-wait', status: 'RUNNING', approvedBy: 'lead', approvedMs: now - 9e5, heartbeatMs: now - 5 * 60_000, resumeAtMs: now + 30_000, fingerprint: 'e' }));
    expect((await app.janitor(deps)).sort()).toEqual(['j-429', 'j-dead', 'j-lost']);
  });

  it('clears an approval that was killed mid-way: its row is retired and its claims are free again; a fresh one is left alone', async () => {
    const h = await harness();
    const { deps } = world(h);
    await h.store.insertStorm(storm({ stormId: 'st-1' }));
    const now = h.clock.now;
    await h.store.insertJob(job({ jobId: 'j-killed', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: now - 11 * 60_000, fingerprint: 'k' }));
    await h.store.insertJob(job({ jobId: 'j-inflight', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: now - 5_000, fingerprint: 'i' }));
    await h.store.insertJob(job({ jobId: 'rovo-1', status: 'PROPOSED', proposedBy: 'rovo', heartbeatMs: null, fingerprint: 'r' }));
    await h.store.claim('j-killed', ['SUP-1', 'SUP-2']);
    await h.store.claim('j-inflight', ['SUP-3']);
    await app.janitor(deps);
    expect((await h.store.getJob('j-killed'))!.status).toBe('SUPERSEDED');
    expect((await h.store.getJob('j-inflight'))!.status).toBe('PROPOSED');
    expect((await h.store.getJob('rovo-1'))!.status).toBe('PROPOSED');
    expect(await h.store.claimedBy(['SUP-1', 'SUP-2', 'SUP-3'])).toEqual({ 'SUP-3': 'j-inflight' });
  });

  it('a cleanup interrupted between freeing claims and retiring the row is finished by the next run (claims never stranded)', async () => {
    const h = await harness();
    const { deps } = world(h);
    await h.store.insertStorm(storm({ stormId: 'st-1' }));
    await h.store.insertJob(job({ jobId: 'j-killed', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: h.clock.now - 11 * 60_000, fingerprint: 'k' }));
    await h.store.claim('j-killed', ['SUP-1']);
    const real = h.store.updateJob.bind(h.store);
    h.store.updateJob = async () => {
      throw new Error('SQL connection lost');
    };
    await expect(app.janitor(deps)).rejects.toThrow(/connection lost/);
    h.store.updateJob = real;
    expect(await h.store.claimedBy(['SUP-1'])).toEqual({});
    expect((await h.store.getJob('j-killed'))!.status).toBe('PROPOSED'); // still found by the next scan
    await app.janitor(deps);
    expect((await h.store.getJob('j-killed'))!.status).toBe('SUPERSEDED');
  });

  it('a Rovo proposal stranded ACCEPTED by an approval killed after its CAS is opened again when that approval is cleared', async () => {
    const h = await harness();
    const { deps } = world(h);
    await h.store.insertStorm(storm({ stormId: 'st-1' }));
    const t = h.clock.now - 20 * 60_000;
    const pid = `rovo-${t.toString(36).padStart(10, '0')}-abcdefabcdef`;
    await h.store.insertJob(job({ jobId: pid, status: 'ACCEPTED', proposedBy: 'rovo', fingerprint: 'p' }));
    await h.store.insertJob(job({ jobId: 'j-dead', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: h.clock.now - 15 * 60_000, fingerprint: 'd' }));
    await app.janitor(deps);
    expect((await h.store.getJob('j-dead'))!.status).toBe('SUPERSEDED');
    expect((await h.store.getJob(pid))!.status).toBe('PROPOSED');
  });

  it('settings: thresholds below the validated floor, k < 2 and N_min < 5 are rejected; minutes per request is editable (D7)', async () => {
    const h = await harness();
    const cfg = h.cfg;
    expect(() => app.validateSettings(cfg, { sFold: 0.1 })).toThrow(/between/);
    expect(() => app.validateSettings(cfg, { kMult: 1 })).toThrow(/k must/);
    expect(() => app.validateSettings(cfg, { nMin: 3 })).toThrow(/N_min/);
    expect(() => app.validateSettings(cfg, { demoCompression: 0 })).toThrow(/compression/);
    expect(app.validateSettings(cfg, { minutesPerRequest: 7, sFold: 0.3, projectId: 'evil' })).toMatchObject({ minutesPerRequest: 7, sFold: 0.3, projectId: '10000' });
    const { deps, viewer } = world(h);
    expect((await app.saveSettings(deps, viewer(), { minutesPerRequest: 8 })).minutesPerRequest).toBe(8);
    expect((await h.store.getConfig('10000'))!.minutesPerRequest).toBe(8);
  });
});

describe('request-type names', () => {
  it('the page shows the desk\'s request-type names; a failed lookup leaves ids and the page still loads', async () => {
    const h = await harness();
    const { deps, viewer } = world(h);
    const jsm = new FakeJsm(h.jira);
    jsm.inject('requestTypes', '5xx');
    expect((await app.getState({ ...deps, jsm }, viewer())).serviceNames).toEqual({});
    const named = await app.getState({ ...deps, jsm }, viewer());
    expect(named.serviceNames['1']).toBe('Login & SSO');
    const lookups = jsm.calls.filter((c) => c.op === 'requestTypes').length;
    expect(await app.serviceNames({ ...deps, jsm }, '10000')).toBe(named.serviceNames);
    expect(jsm.calls.filter((c) => c.op === 'requestTypes').length).toBe(lookups); // cached per warm instance
  });
});
