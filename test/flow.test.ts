/**
 * The core flow end to end on Forge-free fakes: ledger → detector → preview snapshot → Approve → executor → parent
 * resolved → proposed close → lead approves → cascade. The decoy-storm fixture runs through every layer: a single write
 * to a decoy fails the build.
 */
import { describe, expect, it } from 'vitest';
import { makeFixture, ORGS } from '../fixtures/generate';
import { evaluateService, maxVelocityOver, stormConfigOf } from '../src/flow/detect';
import { computePreview, foldFromSnapshot } from '../src/flow/preview';
import { approveFold, ApproveError } from '../src/flow/approve';
import { dismissCascade, dismissStorm, onParentUpdated, resolveIncident } from '../src/flow/cascade';
import { getHistory, getReport } from '../src/flow/report';
import { keySetHash, subtract } from '../src/core/plan';
import { refLine } from '../src/core/replies';
import { harness, T0, type Harness } from './support/harness';

const REPLY = 'We know sign-in is failing for some customers and are working on a fix. No need to send more details.';

async function arrive(h: Harness, key: string, service: string, createdMs: number, extra: { org?: string; customer?: boolean } = {}) {
  h.clock.now = Math.max(h.clock.now, createdMs);
  const org = ORGS.find((o) => o.id === extra.org);
  await h.store.recordArrival(
    { issueId: key, issueKey: key, projectId: '10000', serviceKey: service, createdMs, reporterId: `r-${key}`, isCustomer: extra.customer ?? true, orgIds: org ? [org.id] : [], via: 'trigger' },
    h.clock.now,
  );
  return evaluateService(h.store, h.cfg, service, h.clock.now);
}

/** Loads a fixture seed into the fake Jira + ledger, in arrival order, running the detector on every arrival. */
async function loadFixture(h: Harness, set: 'A' | 'B', c: number) {
  const f = makeFixture(set);
  h.jira.addRequest({ key: 'SUP-100', serviceKey: null, summary: 'Older incident' });
  const rows = [...f.rows].sort((a, b) => a.offsetSec - b.offsetSec);
  const truth = new Map<string, string>();
  const opened: string[] = [];
  for (const r of rows) {
    const key = `SUP-${101 + r.rowId}`;
    const createdMs = T0 + Math.round((r.offsetSec * 1000) / c);
    truth.set(key, r.truth);
    const org = ORGS.find((o) => o.id === r.orgId)!;
    h.jira.addRequest({
      key,
      serviceKey: r.service,
      summary: r.summary,
      description: r.description,
      createdMs,
      statusId: r.status === 'done' ? '4' : '1',
      statusCategory: r.status === 'done' ? 'done' : 'new',
      links: r.linked ? [{ typeName: 'Problem/Incident', otherKey: 'SUP-100', direction: 'inward' }] : [],
      orgs: [{ id: org.id, name: org.name }],
      reporter: { accountId: `cust-${key}`, displayName: org.person, accountType: 'customer' },
    });
    const ev = await arrive(h, key, r.service, createdMs, { org: r.orgId });
    if (ev.opened) opened.push(ev.storm!.stormId);
  }
  return { truth, opened };
}

describe('detector on the arrival ledger', () => {
  it('opens exactly one storm when velocity crosses max(N_min, k·b); a concurrent second detector reads it back', async () => {
    const h = await harness();
    let opened = 0;
    for (let i = 0; i < 14; i++) if ((await arrive(h, `SUP-${200 + i}`, 'login', T0 + i * 30_000)).opened) opened++;
    expect(opened).toBe(1);
    const s = (await h.store.activeStorm('10000', 'login'))!;
    expect(s.threshold).toBe(12);
    expect(s.detectedMs).toBe(T0 + 11 * 30_000); // the 12th arrival's created time, not the check's wall clock
    expect(s.t0Ms).toBeLessThanOrEqual(s.detectedMs);
    const again = await evaluateService(h.store, h.cfg, 'login', h.clock.now);
    expect([again.opened, again.storm!.stormId]).toEqual([false, s.stormId]);
  });

  it('a quiet service never pages: 11 in a window is below N_min', async () => {
    const h = await harness();
    for (let i = 0; i < 11; i++) expect((await arrive(h, `SUP-${300 + i}`, 'billing', T0 + i * 60_000)).opened).toBe(false);
  });

  it('SUBSIDED after a full window below threshold/2; an unfolded storm keeps its slot, a folded one releases it', async () => {
    const h = await harness();
    for (let i = 0; i < 14; i++) await arrive(h, `SUP-${400 + i}`, 'login', T0 + i * 20_000);
    const s = (await h.store.activeStorm('10000', 'login'))!;
    h.clock.now += 3 * 15 * 60_000;
    const ev = await evaluateService(h.store, h.cfg, 'login', h.clock.now);
    expect(ev.subsided).toBe(true);
    expect((await h.store.activeStorm('10000', 'login'))!.stormId).toBe(s.stormId); // still OPEN: the lead can fold it
    await h.store.updateStorm(s.stormId, { phase: 'FOLDED', activity: 'ACTIVE' });
    h.clock.now += 1000;
    await evaluateService(h.store, h.cfg, 'login', h.clock.now);
    expect(await h.store.activeStorm('10000', 'login')).toBeNull();
  });

  it('only arrivals after the last storm ended can open the next one', async () => {
    const h = await harness();
    for (let i = 0; i < 14; i++) await arrive(h, `SUP-${500 + i}`, 'login', T0 + i * 20_000);
    const s = (await h.store.activeStorm('10000', 'login'))!;
    await dismissStorm(h.store, s.stormId, 'lead-1', h.clock.now);
    const ev = await arrive(h, 'SUP-599', 'login', h.clock.now + 1000);
    expect(ev.opened).toBe(false); // the dismissed storm's arrivals do not count again
  });

  it('demo profile divides W by the compression factor; maxVelocityOver is exact', async () => {
    const h = await harness({ demoCompression: 10 });
    expect(stormConfigOf((await h.store.getConfig('10000'))!).windowMs).toBe(90_000);
    expect(maxVelocityOver([120, 130, 140, 200], 215, 90)).toBe(4); // v(now) is 3; the peak inside the window was 4
  });
});

describe('preview and Approve', () => {
  async function stormWithDecoys() {
    const h = await harness();
    const sum = ['SSO sign-in fails with AUTH-502', 'Cannot log in, SSO error AUTH-502', 'SSO login broken AUTH-502 since this morning'];
    for (let i = 0; i < 14; i++) {
      const key = `SUP-${600 + i}`;
      h.jira.addRequest({ key, summary: sum[i % 3]!, description: 'Single sign-on redirects back with AUTH-502.', createdMs: T0 + i * 20_000, orgs: [{ id: i % 2 ? 'birchwood' : 'acme', name: i % 2 ? 'Birchwood Dental' : 'Acme Freight' }] });
      await arrive(h, key, 'login', T0 + i * 20_000, { org: i % 2 ? 'birchwood' : 'acme' });
    }
    h.jira.addRequest({ key: 'SUP-700', summary: 'How do I reset my password?', description: 'Where is the reset link?', createdMs: T0 + 100_000 });
    await arrive(h, 'SUP-700', 'login', T0 + 100_000);
    h.jira.addRequest({ key: 'SUP-701', summary: 'Invoice PDF export fails AUTH-502', description: 'Export button errors.', serviceKey: 'invoices', createdMs: T0 + 110_000 });
    await arrive(h, 'SUP-701', 'invoices', T0 + 110_000);
    const storm = (await h.store.activeStorm('10000', 'login'))!;
    const p = await computePreview(h, storm, h.cfg);
    return { h, storm, p };
  }

  it('stores a snapshot: fold rows plus refused rows with reason chips; refusals are recorded for explain-refusal', async () => {
    const { h, p } = await stormWithDecoys();
    const fold = p.rows.filter((r) => r.code === null).map((r) => r.key);
    expect(fold).toContain('SUP-605');
    expect(fold).not.toContain('SUP-700');
    expect(fold).not.toContain('SUP-701');
    expect(p.rows.find((r) => r.key === 'SUP-700')!.chip).toMatch(/how-to|Not similar/);
    expect(p.rows.find((r) => r.key === 'SUP-701')?.code ?? 'SERVICE').toBe('SERVICE');
    expect((await h.store.refusal('SUP-700'))!.code).toBe('NOT_SIMILAR');
    expect(foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold).sort()).toEqual([...fold].sort());
  });

  it('subtract-only: an exclusion outside the fold set, a stale hash, or a threshold below the floor is rejected', async () => {
    const { h, p } = await stormWithDecoys();
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    const base = { previewId: p.previewId, sFold: p.sFold, replyCanonical: REPLY, accountId: 'lead-1' };
    await expect(approveFold(h.deps, { ...base, keySetHash: p.keySetHash, excludedKeys: ['SUP-700'] })).rejects.toThrow(/only remove/);
    await expect(approveFold(h.deps, { ...base, keySetHash: keySetHash([...fold, 'SUP-700']) })).rejects.toThrow(/changed since/);
    await expect(approveFold(h.deps, { ...base, sFold: 0.1, keySetHash: p.keySetHash })).rejects.toThrow(/floor/);
    await expect(approveFold(h.deps, { ...base, keySetHash: p.keySetHash, replyCanonical: 'Acme Freight and Birchwood Dental are affected' })).rejects.toThrow(ApproveError);
    expect(h.jira.writes).toHaveLength(0);
  });

  it('approve re-runs the gate on current state (a request closed since the preview drops out) and folds the rest', async () => {
    const { h, p } = await stormWithDecoys();
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    const excluded = [fold[0]!];
    h.jira.applyStatus(fold[1]!, '4');
    const r = await approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: keySetHash(subtract(fold, excluded)), replyCanonical: REPLY, excludedKeys: excluded, accountId: 'lead-1' });
    expect(r.dropped).toEqual([{ key: fold[1], reason: 'CLOSED' }]);
    expect((await h.store.refusal(excluded[0]!))!.code).toBe('EXCLUDED');
    await h.drain();
    expect(h.jira.writesTo(excluded[0]!)).toEqual([]);
    expect(h.jira.writesTo(fold[1]!)).toEqual([]);
    expect((await h.store.getJob(r.jobId))!.nDone).toBe(fold.length - 2);
  });

  it('D5 at approve time: a canonical reply naming an org, a variant naming another org or request, or an unknown org is rejected', async () => {
    const { h, p } = await stormWithDecoys();
    const base = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' };
    await expect(approveFold(h.deps, { ...base, replyCanonical: 'Birchwood Dental, we are on it.' })).rejects.toThrow(/canonical reply names/);
    await expect(approveFold(h.deps, { ...base, variants: { acme: 'Hi Acme Freight, Birchwood Dental sees this too.' } })).rejects.toThrow(/names another customer or request/);
    await expect(approveFold(h.deps, { ...base, variants: { acme: 'Hi Acme Freight, see SUP-601 for details.' } })).rejects.toThrow(/names another customer or request/);
    await expect(approveFold(h.deps, { ...base, variants: { corvid: 'Hi Corvid' } })).rejects.toThrow(/Unknown organization corvid/);
    expect(await h.store.claimedBy(foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold))).toEqual({});
    const ok = await approveFold(h.deps, { ...base, variants: { acme: 'Hi Acme Freight, we are on it.' } });
    expect(ok.total).toBeGreaterThan(0);
  });

  it('a failure after the claim releases it: the same set can be approved again', async () => {
    const { h, p } = await stormWithDecoys();
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    const save = h.store.saveVariants.bind(h.store);
    h.store.saveVariants = async () => {
      throw new Error('worker killed');
    };
    const input = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' };
    await expect(approveFold(h.deps, input)).rejects.toThrow(/worker killed/);
    expect(await h.store.claimedBy(fold)).toEqual({});
    h.store.saveVariants = save;
    const queued = h.queue.length;
    const again = await approveFold(h.deps, input);
    expect(again.total).toBe(fold.length);
    // The retry is a real, approved, queued fold, not the dead attempt handed back by its fingerprint.
    expect((await h.store.getJob(again.jobId))!).toMatchObject({ status: 'APPROVED', approvedBy: 'lead-1' });
    expect(h.queue.length).toBe(queued + 1);
    expect(Object.values(await h.store.claimedBy(fold))).toEqual(fold.map(() => again.jobId));
    await h.drain();
    expect((await h.store.getJob(again.jobId))!.status).toBe('DONE');
  });

  it('only a Rovo proposal can be accepted: another lead\'s in-flight approval row is refused and left alone', async () => {
    const { h, storm, p } = await stormWithDecoys();
    await h.store.insertJob({ jobId: 'ui-1', stormId: storm.stormId, kind: 'FOLD', fingerprint: 'ui-1', status: 'PROPOSED', proposedBy: 'ui', approvedBy: null, approvedMs: null, replyCanonical: REPLY, heartbeatMs: h.clock.now, pausedBy: null, startedMs: null, finishedMs: null, nTotal: 0, nDone: 0, nSkipped: 0, nFailed: 0, resumeAtMs: null, previewId: p.previewId, cascadeGuard: null });
    await expect(approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, proposalJobId: 'ui-1', accountId: 'lead-1' })).rejects.toThrow(/not a Floodgate agent proposal/);
    expect((await h.store.getJob('ui-1'))!.status).toBe('PROPOSED');
  });

  it('a failed job insert decides nothing: the proposal stays open for the next Approve', async () => {
    const { h, storm, p } = await stormWithDecoys();
    const proposal = { jobId: 'prop-2', stormId: storm.stormId, kind: 'FOLD' as const, fingerprint: 'rovo-2', status: 'PROPOSED' as const, proposedBy: 'rovo' as const, approvedBy: null, approvedMs: null, replyCanonical: REPLY, heartbeatMs: null, pausedBy: null, startedMs: null, finishedMs: null, nTotal: 0, nDone: 0, nSkipped: 0, nFailed: 0, resumeAtMs: null, previewId: p.previewId, cascadeGuard: null };
    await h.store.insertJob(proposal);
    const real = h.store.insertJob.bind(h.store);
    h.store.insertJob = async () => {
      throw new Error('SQL error');
    };
    const input = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, proposalJobId: 'prop-2', accountId: 'lead-1' };
    await expect(approveFold(h.deps, input)).rejects.toThrow(/SQL error/);
    expect((await h.store.getJob('prop-2'))!.status).toBe('PROPOSED');
    h.store.insertJob = real;
    expect((await approveFold(h.deps, input)).fromProposal).toBe('prop-2');
  });

  it('two approvers of one proposal: one wins before any claim, the loser writes nothing and holds nothing', async () => {
    const { h, storm, p } = await stormWithDecoys();
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    const proposal = { jobId: 'prop-1', stormId: storm.stormId, kind: 'FOLD' as const, fingerprint: 'rovo', status: 'PROPOSED' as const, proposedBy: 'rovo' as const, approvedBy: null, approvedMs: null, replyCanonical: REPLY, heartbeatMs: null, pausedBy: null, startedMs: null, finishedMs: null, nTotal: 0, nDone: 0, nSkipped: 0, nFailed: 0, resumeAtMs: null, previewId: p.previewId, cascadeGuard: null };
    await h.store.insertJob(proposal);
    const input = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, proposalJobId: 'prop-1' };
    // Both calls interleave on the same event loop (every store call is async).
    const [r1, r2] = await Promise.allSettled([approveFold(h.deps, { ...input, accountId: 'lead-1' }), approveFold(h.deps, { ...input, accountId: 'lead-2' })]);
    const won = [r1, r2].filter((r) => r.status === 'fulfilled');
    const lost = [r1, r2].filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String((lost[0] as PromiseRejectedResult).reason)).toMatch(/already decided/);
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof approveFold>>>).value;
    expect(winner.fromProposal).toBe('prop-1');
    expect(Object.values(await h.store.claimedBy(fold))).toEqual(fold.map(() => winner.jobId));
    expect((await h.store.items(winner.jobId)).length).toBe(fold.length);
    expect(await h.store.items('prop-1')).toEqual([]);
    expect((await h.store.getJob('prop-1'))!.status).toBe('ACCEPTED');
    expect((await h.store.jobsForStorm(storm.stormId)).filter((j) => j.kind === 'FOLD' && j.approvedBy)).toHaveLength(1);
  });

  it('Approve before onboarding chose the parent issue type is refused before any claim', async () => {
    const { h, p } = await stormWithDecoys();
    await h.store.upsertConfig({ ...h.cfg, parentIssueTypeId: null });
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    await expect(approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' })).rejects.toThrow(/onboarding/);
    expect(await h.store.claimedBy(fold)).toEqual({});
  });

  it('a proposal whose approval fails is open again, holds nothing, and can be approved', async () => {
    const { h, storm, p } = await stormWithDecoys();
    const fold = foldFromSnapshot((await h.store.getPreview(p.previewId))!, p.sFold);
    const proposal = { jobId: 'prop-2', stormId: storm.stormId, kind: 'FOLD' as const, fingerprint: 'rovo-2', status: 'PROPOSED' as const, proposedBy: 'rovo' as const, approvedBy: null, approvedMs: null, replyCanonical: REPLY, heartbeatMs: null, pausedBy: null, startedMs: null, finishedMs: null, nTotal: 0, nDone: 0, nSkipped: 0, nFailed: 0, resumeAtMs: null, previewId: p.previewId, cascadeGuard: null };
    await h.store.insertJob(proposal);
    const input = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, proposalJobId: 'prop-2', accountId: 'lead-1' };
    const save = h.store.saveVariants.bind(h.store);
    h.store.saveVariants = async () => {
      throw new Error('worker killed');
    };
    await expect(approveFold(h.deps, input)).rejects.toThrow(/worker killed/);
    expect(await h.store.claimedBy(fold)).toEqual({});
    expect((await h.store.getJob('prop-2'))!.status).toBe('PROPOSED');
    h.store.saveVariants = save;
    const ok = await approveFold(h.deps, input);
    expect((await h.store.getJob(ok.jobId))!).toMatchObject({ status: 'APPROVED', approvedBy: 'lead-1' });
  });

  it('D4 window upper bound: after a storm subsides, a similar later request never enters its universe', async () => {
    const { h, storm } = await stormWithDecoys();
    const subsided = T0 + 30 * 60_000;
    await h.store.updateStorm(storm.stormId, { activity: 'SUBSIDED', subsidedMs: subsided });
    h.clock.now = subsided + 3600_000;
    h.jira.addRequest({ key: 'SUP-690', summary: 'SSO sign-in fails with AUTH-502', description: 'Single sign-on redirects back with AUTH-502.', createdMs: subsided + 60_000, orgs: [{ id: 'acme', name: 'Acme Freight' }] });
    await arrive(h, 'SUP-690', 'login', subsided + 60_000, { org: 'acme' });
    const p = await computePreview(h, (await h.store.getStorm(storm.stormId))!, h.cfg);
    expect(p.rows.map((r) => r.key)).not.toContain('SUP-690');
    expect(p.rows.filter((r) => r.code === null).length).toBeGreaterThan(10);
  });

  it('a double-click approves once; a delta fold on the same storm reuses the parent and skips folded requests', async () => {
    const { h, storm, p } = await stormWithDecoys();
    const input = { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' };
    const a = await approveFold(h.deps, input);
    const b = await approveFold(h.deps, input).catch((e: Error) => e);
    expect(b instanceof Error ? b.message : b.jobId).toMatch(new RegExp(`already folded|${a.jobId}`));
    await h.drain();
    const parent = (await h.store.getStorm(storm.stormId))!.parentKey;
    for (let i = 0; i < 3; i++) {
      const key = `SUP-${620 + i}`;
      h.jira.addRequest({ key, summary: 'SSO sign-in fails with AUTH-502', description: 'Single sign-on redirects back with AUTH-502.', createdMs: h.clock.now + i });
      await arrive(h, key, 'login', h.clock.now + i);
    }
    const p2 = await computePreview(h, (await h.store.getStorm(storm.stormId))!, h.cfg);
    expect(p2.rows.filter((r) => r.code === null).map((r) => r.key).sort()).toEqual(['SUP-620', 'SUP-621', 'SUP-622']);
    expect(p2.rows.find((r) => r.key === 'SUP-605')!.code).toBe('LINKED');
    await approveFold(h.deps, { ...input, previewId: p2.previewId, keySetHash: p2.keySetHash });
    await h.drain();
    expect((await h.store.getStorm(storm.stormId))!.parentKey).toBe(parent);
    expect(h.jira.writes.filter((w) => w.op === 'createIssue')).toHaveLength(1);
  });

  it('enforces the universe cap: at most 500 are scored, the storm\'s own requests are kept first; the fold set holds', async () => {
    const { h, storm, p: full } = await stormWithDecoys();
    for (let i = 0; i < 20; i++) h.jira.addRequest({ key: `SUP-${2000 + i}`, summary: 'Old question', description: 'Unrelated.', createdMs: T0 - 3_600_000 + i * 1000 });
    // Busy other services DURING the storm, newer than its first members: they must not push the members out.
    for (let i = 0; i < 520; i++) h.jira.addRequest({ key: `SUP-${3000 + i}`, summary: 'Invoice export', description: 'Unrelated.', serviceKey: 'invoices', createdMs: T0 + 400_000 + i * 1000 });
    const p = await computePreview(h, storm, h.cfg);
    expect(full.truncated).toBe(false);
    expect(p.truncated).toBe(true);
    expect(p.rows.length).toBeLessThanOrEqual(500);
    const folds = (x: typeof p) => x.rows.filter((r) => r.code === null).map((r) => r.key).sort();
    expect(folds(p)).toEqual(folds(full));
  });
});

describe('cascade close (D6 with D1)', () => {
  async function folded() {
    const h = await harness();
    for (let i = 0; i < 13; i++) {
      const key = `SUP-${800 + i}`;
      h.jira.addRequest({ key, summary: 'SSO sign-in fails AUTH-502', description: 'SSO error AUTH-502 on login.', createdMs: T0 + i * 20_000, orgs: [{ id: 'acme', name: 'Acme Freight' }] });
      await arrive(h, key, 'login', T0 + i * 20_000, { org: 'acme' });
    }
    const storm = (await h.store.activeStorm('10000', 'login'))!;
    const p = await computePreview(h, storm, h.cfg);
    const { jobId } = await approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' });
    await h.drain();
    const parent = (await h.store.getStorm(storm.stormId))!.parentKey!;
    return { h, stormId: storm.stormId, parent, jobId, keys: (await h.store.items(jobId)).map((i) => i.issueKey) };
  }

  it('the parent resolved in Jira only proposes the close: an internal note, nothing a customer can see', async () => {
    const { h, stormId, parent, keys } = await folded();
    const before = h.jira.writes.length;
    h.jira.applyStatus(parent, '4');
    expect(await onParentUpdated(h, parent)).toBe('PROPOSED');
    expect(await onParentUpdated(h, parent)).toBe('EXISTS');
    const after = h.jira.writes.slice(before);
    expect(after.map((w) => [w.op, w.key])).toEqual([['postInternalComment', parent]]);
    for (const k of keys) expect(h.jira.issues.get(k)!.snap.statusCategory).not.toBe('done');
    expect(h.queue).toHaveLength(0);
    const c = (await h.store.jobsForStorm(stormId)).find((j) => j.kind === 'CASCADE')!;
    expect([c.status, c.approvedBy]).toEqual(['PROPOSED', null]);
  });

  it('a parent reopened in Jira auto-dismisses the proposal; Dismiss keeps folds allowed', async () => {
    const { h, stormId, parent } = await folded();
    h.jira.applyStatus(parent, '4');
    await onParentUpdated(h, parent);
    h.jira.applyStatus(parent, '1');
    expect(await onParentUpdated(h, parent)).toBe('DISMISSED');
    h.jira.applyStatus(parent, '4');
    const before = h.jira.writes.length;
    expect(await onParentUpdated(h, parent)).toBe('PROPOSED'); // resolved again → proposed again, still nothing customer-visible
    expect(h.jira.writes.slice(before).map((w) => [w.op, w.key])).toEqual([['postInternalComment', parent]]);
    expect((await h.store.jobsForStorm(stormId)).find((j) => j.kind === 'CASCADE')!.status).toBe('PROPOSED');
    expect(h.queue).toHaveLength(0);
    expect(await dismissCascade(h.store, stormId, 'lead-1', h.clock.now)).toBe(true);
    expect(await dismissCascade(h.store, stormId, 'lead-1', h.clock.now)).toBe(false); // already dismissed
  });

  it('the lead approves the fix note: every folded request gets it and closes; skip rules hold', async () => {
    const { h, stormId, parent, keys } = await folded();
    const [held, reopened, agentNote, customer, unlinked, closed] = keys;
    h.clock.now += 60_000;
    h.jira.issues.get(held!)!.snap.labels.push('floodgate-skip');
    h.jira.applyStatus(reopened!, '3'); // an agent picked it up again
    h.jira.applyStatus(agentNote!, '3');
    h.jira.applyStatus(agentNote!, '2'); // away and back: same status id, but a licensed user moved it
    h.jira.addComment(customer!, 'Any ETA?', 'customer');
    h.jira.issues.get(unlinked!)!.snap.links = [];
    h.jira.applyStatus(closed!, '4');
    await expect(resolveIncident(h, stormId, 'Fixed. Sorry about SUP-805.', 'lead-1')).rejects.toThrow(/fix note/);
    await expect(resolveIncident(h, stormId, 'Fixed for Acme Freight.', 'lead-1')).rejects.toThrow(/fix note/);
    const { jobId } = await resolveIncident(h, stormId, 'The sign-in fix is live. Please try again.', 'lead-1');
    const foldJob = (await h.store.jobsForStorm(stormId)).find((j) => j.kind === 'FOLD')!;
    expect((await h.store.getJob(jobId))!.previewId).toBe(foldJob.previewId); // boundary judged on the approved fold's preview
    await expect(approveFold(h.deps, { previewId: (await h.store.latestPreview(stormId))!.previewId, sFold: 0.22, keySetHash: 'x', replyCanonical: REPLY, accountId: 'lead-1' })).rejects.toThrow(/close is approved/);
    await h.drain();
    expect(h.jira.issues.get(parent)!.snap.statusCategory).toBe('done');
    const items = Object.fromEntries((await h.store.items(jobId)).map((i) => [i.issueKey, i]));
    expect(items[held!]!.skipReason).toBe('HELD');
    expect(items[reopened!]!.skipReason).toBe('REOPENED');
    expect(items[agentNote!]!.skipReason).toBe('REOPENED');
    expect(items[unlinked!]!.skipReason).toBe('NOT_LINKED');
    expect(items[closed!]!.skipReason).toBe('ALREADY_CLOSED');
    expect([items[customer!]!.step, items[customer!]!.skipReason]).toEqual(['DONE', 'CUSTOMER_REPLIED']);
    expect(h.jira.issues.get(customer!)!.snap.statusCategory).not.toBe('done'); // note posted, left open
    expect(h.jira.publicReplies(customer!).at(-1)!.text).toContain('sign-in fix is live');
    for (const k of keys.slice(6)) {
      expect(h.jira.issues.get(k)!.snap.statusCategory).toBe('done');
      expect(h.jira.publicReplies(k).at(-1)!.text).toContain('sign-in fix is live');
    }
    const s = (await h.store.getStorm(stormId))!;
    expect([s.phase, s.activeKey]).toEqual(['CLOSED', null]);
    const rep = (await getReport(h.store, h.cfg, stormId))!;
    expect(rep.cascade).toMatchObject({ status: 'DONE', customerReplied: 1 });
    expect(rep.estimate.label).toMatch(/^Estimate: 13 folded requests × 5 min each/);
    expect((await getHistory(h.store, '10000'))[0]).toMatchObject({ stormId, phase: 'CLOSED', folded: 13 });
  });

  it('a fold approved while a close completes backs out: no late request is linked and left open', async () => {
    const { h, stormId } = await folded();
    const late = 'SUP-850';
    h.clock.now += 60_000;
    h.jira.addRequest({ key: late, summary: 'SSO sign-in fails AUTH-502', description: 'SSO error AUTH-502 on login.', createdMs: h.clock.now, orgs: [{ id: 'acme', name: 'Acme Freight' }] });
    await arrive(h, late, 'login', h.clock.now, { org: 'acme' });
    const p2 = await computePreview(h, (await h.store.getStorm(stormId))!, h.cfg);
    expect(p2.rows.find((r) => r.key === late)!.code).toBeNull();
    const orig = h.jira.getIssues.bind(h.jira);
    let once = false;
    h.jira.getIssues = async (keys: string[]) => {
      if (!once) {
        once = true; // the close is approved and runs to the end while this Approve waits on Jira
        await resolveIncident(h, stormId, 'The sign-in fix is live. Please try again.', 'lead-2');
        await h.drain();
      }
      return orig(keys);
    };
    await expect(approveFold(h.deps, { previewId: p2.previewId, sFold: p2.sFold, keySetHash: p2.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' })).rejects.toThrow(/close was approved/);
    await h.drain();
    expect(h.jira.writes.filter((w) => w.key === late)).toEqual([]);
    expect(await h.store.claimedBy([late])).toEqual({});
  });

  it('a fold row that failed after its link: a person\'s status change from before the fold is history, not a reopen', async () => {
    const h = await harness();
    for (let i = 0; i < 13; i++) {
      const key = `SUP-${860 + i}`;
      h.jira.addRequest({ key, summary: 'SSO sign-in fails AUTH-502', description: 'SSO error AUTH-502 on login.', createdMs: T0 + i * 20_000, orgs: [{ id: 'acme', name: 'Acme Freight' }] });
      await arrive(h, key, 'login', T0 + i * 20_000, { org: 'acme' });
    }
    const first = 'SUP-860';
    h.jira.applyStatus(first, '3'); // an agent touched it before the storm was folded
    h.jira.applyStatus(first, '1');
    h.clock.now += 60_000;
    const storm = (await h.store.activeStorm('10000', 'login'))!;
    const p = await computePreview(h, storm, h.cfg);
    h.jira.inject('postPublicComment', 'fatal', { key: first }); // linked, then the reply fails: FAILED, no post time
    const { jobId } = await approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' });
    await h.drain();
    expect((await h.store.items(jobId)).find((i) => i.issueKey === first)!.step).toBe('FAILED');
    h.clock.now += 60_000;
    const { jobId: close } = await resolveIncident(h, storm.stormId, 'The sign-in fix is live. Please try again.', 'lead-1');
    await h.drain();
    const item = (await h.store.items(close)).find((i) => i.issueKey === first)!;
    expect([item.step, item.skipReason]).toEqual(['DONE', null]);
  });

  it('a project automation moving a folded request is not a reopen: the customer still gets the fix note', async () => {
    const { h, stormId, keys } = await folded();
    const k = keys[0]!;
    h.clock.now += 60_000;
    h.jira.applyStatus(k, '3', 'app'); // e.g. a JSM rule reacting to Floodgate's own public reply
    const { jobId } = await resolveIncident(h, stormId, 'The sign-in fix is live. Please try again.', 'lead-1');
    await h.drain();
    const item = (await h.store.items(jobId)).find((i) => i.issueKey === k)!;
    expect([item.step, item.skipReason]).toEqual(['DONE', null]);
    expect(h.jira.publicReplies(k).some((c) => c.text.includes('fix is live'))).toBe(true);
  });

  it('close notes carry a per-storm reference; a failed agent note on the parent does not throw the trigger', async () => {
    expect(refLine('cascade-11111111-2222')).not.toBe(refLine('cascade-33333333-2222'));
    const { h, stormId, parent } = await folded();
    h.jira.inject('postInternalComment', 'fatal');
    h.jira.applyStatus(parent, '4');
    expect(await onParentUpdated(h, parent)).toBe('PROPOSED');
    expect((await h.store.jobsForStorm(stormId)).find((j) => j.kind === 'CASCADE')!.status).toBe('PROPOSED');
  });
});

describe.each(['A', 'B'] as const)('decoy storm through every layer, seed %s (demo profile c=10)', (set) => {
  it('a second preview after the first fold still scores against the incident: no decoy enters a later fold set', async () => {
    const h = await harness({ demoCompression: 10 });
    const { truth, opened } = await loadFixture(h, set, 10);
    for (const stormId of opened) {
      const s = (await h.store.getStorm(stormId))!;
      if (s.phase !== 'OPEN') continue;
      const p = await computePreview(h, s, h.cfg);
      if (!p.rows.some((r) => r.code === null)) continue;
      await approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' });
      await h.drain();
    }
    for (const stormId of opened) {
      const p2 = await computePreview(h, (await h.store.getStorm(stormId))!, h.cfg);
      const again = p2.rows.filter((r) => r.code === null).map((r) => r.key);
      expect(again.filter((k) => truth.get(k) !== 'storm')).toEqual([]);
    }
  });

  it('0 false folds: no decoy receives any write; recall ≥ 90 % of the 170 members; the close reaches only folded requests', async () => {
    const h = await harness({ demoCompression: 10 });
    const { truth, opened } = await loadFixture(h, set, 10);
    expect(opened.length).toBeGreaterThanOrEqual(1);
    for (const stormId of opened) {
      const s = (await h.store.getStorm(stormId))!;
      if (s.phase !== 'OPEN') continue;
      const p = await computePreview(h, s, h.cfg);
      if (!p.rows.some((r) => r.code === null)) continue;
      await approveFold(h.deps, { previewId: p.previewId, sFold: p.sFold, keySetHash: p.keySetHash, replyCanonical: REPLY, accountId: 'lead-1' });
      await h.drain();
    }
    const touched = new Set(h.jira.writes.map((w) => w.key).filter((k) => truth.has(k)));
    const falseFolds = [...touched].filter((k) => truth.get(k) !== 'storm');
    expect(falseFolds).toEqual([]);
    const members = [...truth].filter(([k, t]) => t === 'storm' && h.jira.issues.get(k)!.snap.serviceKey === 'login');
    expect(members).toHaveLength(170);
    const recall = members.filter(([k]) => touched.has(k)).length / members.length;
    expect(recall).toBeGreaterThanOrEqual(0.9);

    const main = (await h.store.listStorms('10000', 10)).find((s) => s.parentKey)!;
    h.jira.applyStatus(main.parentKey!, '4');
    expect(await onParentUpdated(h, main.parentKey!)).toBe('PROPOSED');
    await resolveIncident(h, main.stormId, 'The sign-in fix is live. Please try again.', 'lead-1');
    await h.drain();
    const closedNow = [...truth.keys()].filter((k) => h.jira.publicReplies(k).some((c) => c.text.includes('fix is live')));
    expect(closedNow.every((k) => truth.get(k) === 'storm')).toBe(true);
    expect(closedNow.length).toBe(members.filter(([k]) => touched.has(k)).length);
  });
});
