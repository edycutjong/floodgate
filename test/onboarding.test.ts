/** S0 through the app layer: the checklist, the link-type fix (Jira admins only), seeding permissions, and hourly. */
import { describe, expect, it } from 'vitest';
import * as app from '../src/app';
import type { AppDeps, Permission, SeedEvent, Viewer } from '../src/app';
import { harness, T0, type Harness } from './support/harness';
import { FakeJsm } from './support/fake-jsm';
import { storm } from './support/builders';

const ALL: Permission[] = ['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS', 'ADMINISTER', 'LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES'];

function world(h: Harness, jsm = new FakeJsm(h.jira)) {
  const seeds: SeedEvent[] = [];
  const deps: AppDeps = { store: h.store, jira: h.jira, now: h.now, pushFold: h.push, pushSeed: async (ev) => void seeds.push(ev), jsm, sleep: async (ms) => void (h.clock.now += ms) };
  const viewer = (grant: readonly Permission[] = ALL): Viewer => ({
    accountId: 'lead-1',
    projectId: '10000',
    projectKey: 'SUP',
    permissions: async (keys) => Object.fromEntries(keys.map((k) => [k, grant.includes(k)])),
  });
  return { deps, seeds, viewer, jsm };
}

describe('onboarding checklist (S0)', () => {
  it('fresh site: link type missing → admin fix; parent type auto-mapped; transitions wait for a request; demo not ready', async () => {
    const h = await harness({ parentIssueTypeId: null });
    const w = world(h);
    w.jsm.linkTypes = [];
    const r = await app.onboarding(w.deps, w.viewer());
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.service!.ok).toBe(true);
    expect(by.linkType).toMatchObject({ ok: false, fix: 'createLinkType' });
    expect(by.parentType!.ok).toBe(true);
    expect((await h.store.getConfig('10000'))!.parentIssueTypeId).toBe('10050');
    expect(by.transitions!.ok).toBeNull();
    expect(by.permissions!.ok).toBe(true);
    expect(r.ready).toBe(false);
    expect(r.demoReady).toBe(false);
    expect(r.seed).toBeNull();
    expect(r.canAdminJira).toBe(true);
  });

  it('createLinkType: Jira admins only, idempotent, audited; then the checklist is ready', async () => {
    const h = await harness();
    const w = world(h);
    w.jsm.linkTypes = [];
    const create = async (name: string, inward: string, outward: string) => void w.jsm.linkTypes.push({ id: '99', name, inward, outward });
    await expect(app.createLinkTypeFor(w.deps, w.viewer(['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS']), create)).rejects.toThrow(/ADMINISTER/);
    expect(await app.createLinkTypeFor(w.deps, w.viewer(), create)).toEqual({ result: 'CREATED' });
    expect(await app.createLinkTypeFor(w.deps, w.viewer(), create)).toEqual({ result: 'EXISTS' });
    expect(w.jsm.linkTypes).toHaveLength(1);
    expect(w.jsm.linkTypes[0]).toMatchObject({ name: 'Problem/Incident', inward: 'is caused by', outward: 'causes' });
    h.jira.addRequest({ key: 'SUP-5', summary: 'x', serviceKey: '1' });
    const r = await app.onboarding(w.deps, w.viewer());
    expect(r.checks.find((c) => c.id === 'transitions')).toMatchObject({ ok: true });
    expect(r.ready).toBe(true);
    expect(r.demoReady).toBe(true);
  });

  it('an agent without transition rights sees why they cannot approve', async () => {
    const h = await harness();
    const w = world(h);
    const r = await app.onboarding(w.deps, w.viewer(['BROWSE_PROJECTS', 'LINK_ISSUES', 'ADD_COMMENTS']));
    expect(r.checks.find((c) => c.id === 'permissions')).toMatchObject({ ok: false, fix: 'projectRoles' });
    expect(r.checks.find((c) => c.id === 'permissions')!.detail).toMatch(/TRANSITION_ISSUES/);
  });

  it('a mapped pending transition that the workflow does not offer fails the check', async () => {
    const h = await harness({ pendingTransition: 'Escalate' });
    const w = world(h);
    h.jira.addRequest({ key: 'SUP-5', summary: 'x', serviceKey: '1' });
    const r = await app.onboarding(w.deps, w.viewer());
    expect(r.checks.find((c) => c.id === 'transitions')).toMatchObject({ ok: false, fix: 'settings' });
  });
});

describe('seeding through the app layer', () => {
  it('seed / retry / remove need project admin; seeding pushes the seed event and watches the project', async () => {
    const h = await harness();
    await h.store.upsertConfig({ ...h.cfg, projectId: 'other' }); // unrelated
    h.store.configs.delete('10000');
    const w = world(h);
    const agent = w.viewer(['BROWSE_PROJECTS', 'LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES']);
    await expect(app.seedDemo(w.deps, agent, {})).rejects.toThrow(/ADMINISTER_PROJECTS/);
    await expect(app.removeDemo(w.deps, agent)).rejects.toThrow(/ADMINISTER_PROJECTS/);
    await expect(app.seedRetry(w.deps, agent)).rejects.toThrow(/ADMINISTER_PROJECTS/);
    const v = await app.seedDemo(w.deps, w.viewer(), { portalEmail: 'me@corp.example' });
    expect(v!.step).toBe('PREFLIGHT');
    expect(w.seeds).toEqual([{ kind: 'seed', projectId: '10000', seedJobId: v!.seedJobId }]);
    expect(await h.store.getConfig('10000')).not.toBeNull();
    expect(h.store.auditRows.some((a) => a.action === 'DEMO_SEED')).toBe(true);
    // The judge profile (c = 10) runs ~14 min of arrival clock: more than one 780 s invocation, so it hands over once.
    let r = await app.seedWork(w.deps, w.seeds[0] as never);
    for (let i = 0; r.outcome === 'CONTINUE' && i < 5; i++) r = await app.seedWork(w.deps, w.seeds.at(-1) as never);
    expect(r.outcome).toBe('DONE');
    expect((await app.seedStatus(w.deps, agent))!.step).toBe('DONE');
  });
});

describe('hourly', () => {
  it('marks a quiet storm SUBSIDED and prunes old buckets and ledger rows', async () => {
    const h = await harness();
    const w = world(h);
    const base = { projectId: '10000', serviceKey: 'login', reporterId: 'r', isCustomer: true, orgIds: [], via: 'trigger' as const };
    await h.store.recordArrival({ ...base, issueId: 'old', issueKey: 'SUP-1', createdMs: T0 - 40 * 86_400_000 }, T0);
    await h.store.recordArrival({ ...base, issueId: 'new', issueKey: 'SUP-2', createdMs: T0 - 60_000 }, T0);
    await h.store.insertStorm(storm({ stormId: 's-quiet', serviceKey: 'login', activity: 'ACTIVE', phase: 'OPEN', t0Ms: T0 - 3 * 3600_000, detectedMs: T0 - 3 * 3600_000 }));
    const r = await app.hourly(w.deps);
    expect(r.evaluated).toBe(1);
    expect(r.ledger).toBe(1);
    expect(r.buckets).toBeGreaterThanOrEqual(1);
    expect((await h.store.getStorm('s-quiet'))!.activity).toBe('SUBSIDED');
    expect((await h.store.ledger('10000', 0)).map((a) => a.issueKey)).toEqual(['SUP-2']);
  });
});
