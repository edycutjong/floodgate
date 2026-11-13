/** Executor: idempotent, batched, resumable, one writer per storm — with failure injection on every write. */
import { describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, parentLabel, pickDone, UNKNOWN_SETTLE_MS } from '../src/flow/executor';
import { cancelRemaining, pauseJob, resumeJob, retryFailed } from '../src/flow/approve';
import { approvedFold, harness, type Harness } from './support/harness';
import { job, storm as stormRow } from './support/builders';
import { dismissStorm } from '../src/flow/cascade';

const ops = (h: Harness, op: string) => h.jira.writes.filter((w) => w.op === op);
const countBy = (xs: { key: string }[]) => xs.reduce<Record<string, number>>((a, x) => ((a[x.key] = (a[x.key] ?? 0) + 1), a), {});

function expectExactlyOnce(h: Harness, keys: string[]) {
  for (const op of ['createLink', 'postPublicComment', 'transition'] as const) {
    const c = countBy(ops(h, op));
    for (const k of keys) expect(c[k], `${op} on ${k}`).toBe(1);
  }
  expect(ops(h, 'createIssue')).toHaveLength(1);
}

describe('executor: happy path', () => {
  it('creates one parent, then links, replies, transitions and marks every request; job DONE, storm FOLDED', async () => {
    const h = await harness();
    const { jobId, stormId, keys } = await approvedFold(h, 6);
    const r = await h.run(jobId);
    expect(r.outcome).toBe('DONE');
    expectExactlyOnce(h, keys);
    const parent = (await h.store.getStorm(stormId))!.parentKey!;
    expect(h.jira.issues.get(parent)!.snap.labels).toContain(parentLabel(stormId));
    for (const k of keys) {
      const s = h.jira.issues.get(k)!.snap;
      expect(s.links).toContainEqual({ typeName: 'Problem/Incident', otherKey: parent, direction: 'inward' });
      expect(s.statusId).toBe('2');
      expect(h.jira.issues.get(k)!.props.floodgate).toEqual({ jobId, role: 'child', step: 'DONE' });
      expect(h.jira.publicReplies(k)[0]!.text).toMatch(/Ref FG-job-0001$/);
    }
    const j = (await h.store.getJob(jobId))!;
    expect([j.status, j.nDone, j.nFailed]).toEqual(['DONE', 6, 0]);
    expect((await h.store.getStorm(stormId))!.phase).toBe('FOLDED');
    expect((await h.store.getStorm(stormId))!.writerOwner).toBeNull();
  });

  it('replay is a no-op: a DONE job re-delivered writes nothing; items forced back to PENDING write nothing new', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 4);
    await h.run(jobId);
    const before = h.jira.writes.length;
    expect((await h.run(jobId)).outcome).toBe('NOOP');
    await h.store.updateJob(jobId, { status: 'RUNNING' });
    for (const k of keys) await h.store.updateItem(jobId, k, { step: 'PENDING' });
    expect((await h.run(jobId)).outcome).toBe('DONE');
    // Only the idempotent marker PUT repeats; no link, reply or transition is written twice.
    expect(h.jira.writes.slice(before).every((w) => w.op === 'setProperty')).toBe(true);
    expectExactlyOnce(h, keys);
  });

  it('D1: a job nobody approved executes nothing', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 3);
    await h.store.updateJob(jobId, { approvedBy: null });
    expect((await h.run(jobId)).outcome).toBe('NOT_APPROVED');
    expect(h.jira.writes).toHaveLength(0);
  });
});

describe('executor: crashes and resumption', () => {
  it('worker killed right after a write commits: the next run resumes at the next non-terminal item, nothing doubled', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 5);
    h.jira.crashAfterWrites = 7; // parent + item 1 (4 writes) + item 2 link + reply = mid-item
    await expect(h.run(jobId)).rejects.toThrow('worker killed');
    expect((await h.run(jobId)).outcome).toBe('DONE');
    expectExactlyOnce(h, keys);
  });

  it('dead worker keeps the lease: a new delivery waits; after the 600 s lease expiry it takes over and finishes', async () => {
    const h = await harness();
    const { jobId, stormId, keys } = await approvedFold(h, 4);
    await h.store.acquireLease(stormId, jobId, 'dead-worker', h.clock.now, LEASE_TTL_MS);
    expect((await h.run(jobId)).outcome).toBe('WAIT_LEASE');
    expect(h.jira.writes).toHaveLength(0);
    h.clock.now += LEASE_TTL_MS + 1;
    expect((await h.run(jobId)).outcome).toBe('DONE');
    expectExactlyOnce(h, keys);
  });

  it('a worker whose lease was taken over stops before its next write', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 6);
    let stolen = false;
    const orig = h.jira.postPublicComment.bind(h.jira);
    h.jira.postPublicComment = async (k, t) => {
      const id = await orig(k, t);
      if (!stolen) {
        stolen = true;
        h.clock.now += LEASE_TTL_MS + 1; // this worker stalled past its lease
        await h.store.acquireLease(stormId, jobId, 'janitor-revived', h.clock.now, LEASE_TTL_MS);
      }
      return id;
    };
    expect((await h.run(jobId, 'stalled')).outcome).toBe('LOST_LEASE');
    expect(ops(h, 'transition')).toHaveLength(0); // the stalled worker wrote nothing after losing the lease
  });

  it('two concurrent deliveries of one job event: one worker writes, the other waits; nothing doubled', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 5);
    const [a, b] = await Promise.all([h.run(jobId, 'w-a'), h.run(jobId, 'w-b')]);
    expect([a.outcome, b.outcome].sort()).toEqual(['DONE', 'WAIT_LEASE']);
    await h.drain();
    expectExactlyOnce(h, keys);
  });

  it('two different jobs on one storm run one at a time in approval order and share one parent', async () => {
    const h = await harness();
    const a = await approvedFold(h, 3, { jobId: 'job-a', keys: ['SUP-101', 'SUP-102', 'SUP-103'] });
    h.clock.now += 1000;
    const b = await approvedFold(h, 2, { jobId: 'job-b', keys: ['SUP-104', 'SUP-105'] });
    expect((await h.run(b.jobId)).outcome).toBe('WAIT_ORDER');
    expect(h.jira.writes).toHaveLength(0);
    expect((await h.run(a.jobId)).outcome).toBe('DONE');
    await h.drain();
    expect((await h.store.getJob(b.jobId))!.status).toBe('DONE');
    expectExactlyOnce(h, [...a.keys, ...b.keys]);
  });

  it('time budget: stops taking items at the budget and continues in a fresh invocation', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 8);
    h.jira.tickMs = 20_000; // every call costs 20 s of the 700 s budget
    const first = await h.run(jobId);
    expect(first.outcome).toBe('CONTINUED');
    expect(first.processed).toBeLessThan(8);
    const rest = await h.drain();
    expect(rest.at(-1)!.outcome).toBe('DONE');
    expectExactlyOnce(h, keys);
  });
});

describe('executor: rate limits and errors', () => {
  it('429 bursts: honours Retry-After, job PAUSED then resumed, every request replied exactly once', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 5);
    h.jira.inject('postPublicComment', '429', { retryAfterSec: 30, times: 3 });
    const r = await h.run(jobId);
    expect(r).toMatchObject({ outcome: 'BACKOFF', delaySec: 30 });
    expect((await h.store.getJob(jobId))!.status).toBe('PAUSED');
    expect(h.queue[0]!.at - h.clock.now).toBe(30_000);
    const rest = await h.drain();
    expect(rest.filter((x) => x.outcome === 'BACKOFF').length).toBe(2);
    expect(rest.at(-1)!.outcome).toBe('DONE');
    expectExactlyOnce(h, keys);
  });

  it('a hard error on one request fails that item only (PARTIAL); Retry failed finishes it', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 4);
    h.jira.inject('createLink', 'fatal', { key: 'SUP-102' });
    expect((await h.run(jobId)).outcome).toBe('PARTIAL');
    const j = (await h.store.getJob(jobId))!;
    expect([j.nDone, j.nFailed]).toEqual([3, 1]);
    expect(await retryFailed(h.deps, jobId, 'lead-1', h.clock.now)).toBe(1);
    await h.drain();
    expect((await h.store.getJob(jobId))!.status).toBe('DONE');
    expectExactlyOnce(h, keys);
  });

  it('a read that stays unavailable backs the job off a few times, then fails only that item (never a write on a failed read)', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 2);
    h.jira.inject('getIssue', 'readfail', { key: 'SUP-101', times: 1000 });
    expect((await h.run(jobId)).outcome).toBe('BACKOFF');
    await h.drain();
    expect((await h.store.getJob(jobId))!.status).toBe('PARTIAL');
    expect((await h.store.items(jobId)).find((i) => i.issueKey === 'SUP-101')!.step).toBe('FAILED');
    expect(h.jira.writesTo('SUP-101')).toEqual([]);
  });

  it('a transient read failure recovers after one backoff: the item is written once, not failed', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 2);
    h.jira.inject('getIssue', 'readfail', { key: 'SUP-101', times: 3 });
    expect((await h.run(jobId)).outcome).toBe('BACKOFF');
    await h.drain();
    expect((await h.store.getJob(jobId))!.status).toBe('DONE');
    expect(h.jira.writesTo('SUP-101').filter((op) => op === 'postPublicComment')).toHaveLength(1);
  });
});

describe('executor: ambiguous writes (UNKNOWN) are re-read, never blindly retried', () => {
  for (const [op, label] of [
    ['createLink', 'link'],
    ['postPublicComment', 'comment'],
    ['transition', 'transition'],
  ] as const) {
    it(`${label}: committed but the response was lost → held, re-read after 180 s finds it, no second write`, async () => {
      const h = await harness();
      const { jobId, keys } = await approvedFold(h, 3);
      h.jira.inject(op, 'lost', { key: 'SUP-102' });
      const r = await h.run(jobId);
      expect(r.outcome).toBe('WAIT_UNKNOWN');
      expect(r.delaySec).toBe(UNKNOWN_SETTLE_MS / 1000);
      expect((await h.store.items(jobId)).find((i) => i.issueKey === 'SUP-102')!.step).toBe('HELD_UNKNOWN');
      await h.drain();
      expect((await h.store.getJob(jobId))!.status).toBe('DONE');
      expectExactlyOnce(h, keys);
    });
  }

  it('comment whose POST commits AFTER a quick negative read would have run: no retry before 180 s, so no double post', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 2);
    h.jira.inject('postPublicComment', 'late', { key: 'SUP-101', lateMs: 150_000 });
    await h.run(jobId);
    h.clock.now += 60_000; // a premature re-read here would see nothing and post again
    expect((await h.run(jobId)).outcome).toBe('WAIT_UNKNOWN');
    expect(ops(h, 'postPublicComment').filter((w) => w.key === 'SUP-101')).toHaveLength(0);
    await h.drain();
    expectExactlyOnce(h, keys);
  });

  it('5xx that did NOT commit: after 180 s the re-read is conclusive and the write is retried once', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 2);
    h.jira.inject('postPublicComment', '5xx', { key: 'SUP-102' });
    await h.run(jobId);
    await h.drain();
    expectExactlyOnce(h, keys);
  });

  it('parent created but the response was lost: adopted by its label, never duplicated', async () => {
    const h = await harness();
    const { jobId, stormId, keys } = await approvedFold(h, 3);
    h.jira.inject('createIssue', 'lost');
    expect((await h.run(jobId)).outcome).toBe('WAIT_UNKNOWN');
    await h.drain();
    expect(ops(h, 'createIssue')).toHaveLength(1);
    expect((await h.store.auditFor(stormId)).map((e) => e.action)).toContain('PARENT_ADOPTED');
    expectExactlyOnce(h, keys);
  });

  it('a parent a dead worker created (label present, key never stored) is adopted', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 2);
    h.jira.addRequest({ key: 'SUP-950', serviceKey: null, labels: [parentLabel(stormId)] });
    await h.run(jobId);
    expect(ops(h, 'createIssue')).toHaveLength(0);
    expect((await h.store.getStorm(stormId))!.parentKey).toBe('SUP-950');
  });
});

describe('executor: the request changed since the lead approved it', () => {
  it('closed, linked elsewhere, moved to another service, or marked do-not-fold → skipped with a reason, never written', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 5);
    h.jira.applyStatus('SUP-101', '4');
    h.jira.issues.get('SUP-102')!.snap.links.push({ typeName: 'Problem/Incident', otherKey: 'SUP-77', direction: 'inward' });
    h.jira.issues.get('SUP-103')!.snap.serviceKey = 'billing';
    h.jira.issues.get('SUP-104')!.snap.labels.push('floodgate-skip');
    await h.run(jobId);
    const items = await h.store.items(jobId);
    expect(Object.fromEntries(items.map((i) => [i.issueKey, i.skipReason ?? i.step]))).toEqual({
      'SUP-101': 'CHANGED_STATUS',
      'SUP-102': 'LINKED_ELSEWHERE',
      'SUP-103': 'SERVICE_CHANGED',
      'SUP-104': 'OPTED_OUT',
      'SUP-105': 'DONE',
    });
    for (const k of ['SUP-101', 'SUP-102', 'SUP-103', 'SUP-104']) expect(h.jira.writesTo(k)).toEqual([]);
  });

  it('no pending transition mapped (or none available): link + reply still happen, status untouched', async () => {
    const h = await harness({ pendingTransition: 'No such transition' });
    const { jobId } = await approvedFold(h, 1);
    await h.run(jobId);
    const it = (await h.store.items(jobId))[0]!;
    expect([it.step, it.skipReason]).toEqual(['DONE', 'NO_TRANSITION']);
    expect(ops(h, 'transition')).toHaveLength(0);
  });
});

describe('executor: lead controls', () => {
  it('Pause: a continuation delivered after Pause writes nothing; Resume finishes the job', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 4);
    await pauseJob(h.store, jobId, 'lead-1', h.clock.now);
    expect((await h.run(jobId)).outcome).toBe('PAUSED_BY_LEAD');
    expect(h.jira.writes).toHaveLength(0);
    await resumeJob(h.deps, jobId, 'lead-1', h.clock.now);
    await h.drain();
    expectExactlyOnce(h, keys);
  });

  it('Cancel remaining: unwritten requests are cancelled and their claims freed for a corrected approval', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 6);
    h.jira.tickMs = 120_000;
    await h.run(jobId); // budget ends mid-job
    h.jira.tickMs = 0;
    await pauseJob(h.store, jobId, 'lead-1', h.clock.now);
    const pending = (await h.store.items(jobId)).filter((i) => i.step === 'PENDING').map((i) => i.issueKey);
    expect(pending.length).toBeGreaterThan(0);
    expect(await cancelRemaining(h.deps, jobId, 'lead-1', h.clock.now)).toBe(pending.length);
    // Claims stay with the job until its lease-holding worker finalizes (a worker could be mid-write on a row).
    expect(Object.keys(await h.store.claimedBy(pending)).sort()).toEqual([...pending].sort());
    h.queue.length = 0;
    await h.drain();
    await h.run(jobId);
    expect(await h.store.claimedBy(pending)).toEqual({});
    for (const k of pending) expect(h.jira.writesTo(k)).toEqual([]);
    const done = keys.filter((k) => !pending.includes(k));
    for (const k of done) expect(h.jira.writesTo(k)).toContain('postPublicComment');
  });
});

describe('executor: organization boundary (D5)', () => {
  it('chooses the reply variant by the request’s own organization only; others get the canonical reply', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 3);
    await h.store.saveVariants(jobId, { '1': 'Acme Freight team: we are on the sign-in outage.' });
    h.jira.issues.get('SUP-103')!.snap.orgs.push({ id: '2', name: 'Birchwood Dental' }); // in two orgs → canonical
    await h.run(jobId);
    expect(h.jira.publicReplies('SUP-101')[0]!.text).toContain('Acme Freight team');
    expect(h.jira.publicReplies('SUP-102')[0]!.text).toContain('We are aware');
    expect(h.jira.publicReplies('SUP-103')[0]!.text).toContain('We are aware');
  });

  it('a reply naming another customer’s request or organization is withheld: item FAILED, nothing posted', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 2, { reply: 'Same issue as SUP-102 reported by Birchwood Dental.' });
    await h.run(jobId);
    const items = Object.fromEntries((await h.store.items(jobId)).map((i) => [i.issueKey, i]));
    expect(items['SUP-101']!.step).toBe('FAILED'); // Acme's request would see Birchwood's key and name
    expect(items['SUP-101']!.lastError).toMatch(/^BOUNDARY/);
    expect(h.jira.writesTo('SUP-101')).not.toContain('postPublicComment');
    expect(items['SUP-102']!.step).toBe('DONE'); // its own key and its own organization are not foreign
  });

  it('the executor never touches participants or watchers (no such call exists on the port)', async () => {
    const h = await harness();
    const { jobId } = await approvedFold(h, 3);
    await h.run(jobId);
    expect(new Set(h.jira.writes.map((w) => w.op))).toEqual(new Set(['createIssue', 'createLink', 'postPublicComment', 'transition', 'setProperty']));
  });
});

describe('executor: one cascade waits for every fold', () => {
  it('a close approved while the fold is running waits, then selects children after the last link', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 4);
    h.jira.tickMs = 150_000;
    await h.run(jobId); // partway
    h.jira.tickMs = 0;
    await h.store.insertJob(job({ jobId: 'cascade-x', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed: please try again.' }));
    expect((await h.run('cascade-x')).outcome).toBe('WAIT_ORDER');
    await h.drain();
    expect((await h.store.getJob('cascade-x'))!.status).toBe('DONE');
    expect((await h.store.getJob('cascade-x'))!.nTotal).toBe(4);
  });

  it('a fold approved AFTER a live close never deadlocks with it: the fold runs, the close waits, then selects its members', async () => {
    const h = await harness();
    const { stormId } = await approvedFold(h, 2, { jobId: 'job-a' });
    await h.run('job-a');
    await h.drain();
    await h.store.insertJob(job({ jobId: 'cascade-y', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed: please try again.' }));
    h.clock.now += 1000;
    await approvedFold(h, 2, { jobId: 'job-b', stormId, keys: ['SUP-201', 'SUP-202'] }); // approved after the close
    expect((await h.run('cascade-y')).outcome).toBe('WAIT_ORDER');
    expect((await h.run('job-b')).outcome).not.toBe('WAIT_ORDER');
    await h.drain();
    expect((await h.store.getJob('cascade-y'))!.status).toBe('DONE');
    expect((await h.store.getJob('cascade-y'))!.nTotal).toBe(4);
  });

  it('a cascade killed between two insert chunks selects the rest on its next run', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 4);
    await h.run(jobId);
    await h.store.insertJob(job({ jobId: 'cascade-y', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed: please try again.' }));
    const insert = h.store.insertItems.bind(h.store);
    h.store.insertItems = async (rows) => {
      h.store.insertItems = insert;
      await insert(rows.slice(0, 1));
      throw new Error('worker killed after the first chunk');
    };
    await expect(h.run('cascade-y')).rejects.toThrow(/killed/);
    await h.run('cascade-y');
    await h.drain();
    expect((await h.store.items('cascade-y')).length).toBe(4);
    expect((await h.store.getJob('cascade-y'))!).toMatchObject({ status: 'DONE', nTotal: 4 });
  });

  describe('fail closed', () => {
    it('a link that lands the wrong way round is caught by the re-read: no reply, no transition, item FAILED', async () => {
      const h = await harness();
      const { jobId, keys } = await approvedFold(h, 3);
      const real = h.jira.createLink.bind(h.jira);
      h.jira.createLink = async (type, parent, child) => {
        await real(type, parent, child);
        const c = h.jira.issues.get(child)!.snap.links.find((l) => l.otherKey === parent)!;
        c.direction = 'outward'; // Jira stored "request causes parent"
      };
      await h.run(jobId);
      expect(ops(h, 'postPublicComment')).toEqual([]);
      expect(ops(h, 'transition')).toEqual([]);
      for (const k of keys) expect((await h.store.items(jobId)).find((i) => i.issueKey === k)!).toMatchObject({ step: 'FAILED' });
      expect((await h.store.items(jobId))[0]!.lastError).toMatch(/LINK_DIRECTION/);
    });

    it('a request whose type was cleared after Approve is skipped, never linked', async () => {
      const h = await harness();
      const { jobId, keys } = await approvedFold(h, 2);
      h.jira.issues.get(keys[0]!)!.snap.serviceKey = null;
      await h.run(jobId);
      expect(ops(h, 'createLink').map((w) => w.key)).toEqual([keys[1]]);
      expect((await h.store.items(jobId)).find((i) => i.issueKey === keys[0])!.skipReason).toBe('SERVICE_CHANGED');
    });

    it('D3: a "waiting" transition that lands in a done status is never taken', async () => {
      const h = await harness();
      const { jobId, keys } = await approvedFold(h, 2);
      const real = h.jira.getTransitions.bind(h.jira);
      h.jira.getTransitions = async (key) => (await real(key)).map((t) => (t.name === 'Wait on incident' ? { ...t, toStatusCategory: 'done' } : t));
      await h.run(jobId);
      expect(ops(h, 'transition')).toEqual([]);
      expect(ops(h, 'postPublicComment').map((w) => w.key).sort()).toEqual([...keys].sort());
      for (const i of await h.store.items(jobId)) expect(i.skipReason).toBe('TRANSITION_WOULD_CLOSE');
    });
  });

  it('cancel never overwrites a row the worker already advanced, and a worker mid-write keeps the claim', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 3);
    // The lead cancels while the worker is linking the first request (it read that row as PENDING).
    const real = h.jira.createLink.bind(h.jira);
    let once = true;
    h.jira.createLink = async (type, parent, child) => {
      if (once) {
        once = false;
        await cancelRemaining(h.deps, jobId, 'lead-1', h.clock.now);
        expect((await h.store.claimedBy([child]))[child]).toBe(jobId);
      }
      return real(type, parent, child);
    };
    await h.run(jobId);
    await h.drain();
    const items = await h.store.items(jobId);
    // The row being written finished (partly written rows finish); the untouched ones were cancelled and freed.
    expect(items.find((i) => i.issueKey === keys[0])!.step).toBe('DONE');
    for (const k of keys.slice(1)) expect(items.find((i) => i.issueKey === k)!.step).toBe('CANCELLED');
    expect(await h.store.claimedBy(keys.slice(1))).toEqual({});
    expect((await h.store.claimedBy([keys[0]!]))[keys[0]!]).toBe(jobId);
  });

  it('a worker killed right after a link, then a Cancel: the linked request is recovered (reply posted), not hidden as CANCELLED', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 3);
    const real = h.jira.createLink.bind(h.jira);
    let once = true;
    h.jira.createLink = async (type, parent, child) => {
      const r = await real(type, parent, child);
      if (once) {
        once = false;
        throw new Error('worker killed'); // the link committed; the row never reached LINKED
      }
      return r;
    };
    await expect(h.run(jobId)).rejects.toThrow(/killed/);
    await cancelRemaining(h.deps, jobId, 'lead-1', h.clock.now);
    let items = await h.store.items(jobId);
    expect(items.find((i) => i.issueKey === keys[0])!.step).toBe('HELD_UNKNOWN'); // Cancel left the in-flight row alone
    h.clock.now += 700_000; // the dead worker's lease expires
    await h.run(jobId);
    await h.drain();
    items = await h.store.items(jobId);
    expect(items.find((i) => i.issueKey === keys[0])!.step).toBe('DONE');
    expect(h.jira.publicReplies(keys[0]!)).toHaveLength(1);
    for (const k of keys.slice(1)) expect(items.find((i) => i.issueKey === k)!.step).toBe('CANCELLED');
  });

  it('adopting an existing link to the parent never skips the live checks: opted out after the link → no reply', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 2);
    const real = h.jira.createLink.bind(h.jira);
    let once = true;
    h.jira.createLink = async (type, parent, child) => {
      const r = await real(type, parent, child);
      if (once) {
        once = false;
        throw new Error('worker killed');
      }
      return r;
    };
    await expect(h.run(jobId)).rejects.toThrow(/killed/);
    h.jira.issues.get(keys[0]!)!.snap.labels.push('floodgate-skip'); // an agent opts it out before the redelivery
    h.clock.now += 700_000;
    await h.run(jobId);
    await h.drain();
    const item = (await h.store.items(jobId)).find((i) => i.issueKey === keys[0])!;
    expect([item.step, item.skipReason]).toEqual(['SKIPPED', 'OPTED_OUT']);
    expect(h.jira.publicReplies(keys[0]!)).toEqual([]);
  });

  it('a crash inside finalize leaves the job live: the next run finishes the storm transition', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 2);
    const real = h.store.updateStorm.bind(h.store);
    let calls = 0;
    h.store.updateStorm = async (id, patch) => {
      if ('phase' in patch && patch.phase === 'FOLDED' && calls++ === 0) throw new Error('worker killed');
      return real(id, patch);
    };
    await expect(h.run(jobId)).rejects.toThrow(/killed/);
    expect(['APPROVED', 'RUNNING']).toContain((await h.store.getJob(jobId))!.status);
    h.clock.now += 700_000;
    await h.run(jobId);
    expect((await h.store.getJob(jobId))!.status).toBe('DONE');
    expect((await h.store.getStorm(stormId))!.phase).toBe('FOLDED');
  });

  it('pickDone never falls back to a done transition that reads as a refusal (Cancel request, Decline)', () => {
    const ts = [
      { id: '1', name: 'Cancel request', toStatusCategory: 'done' },
      { id: '2', name: 'Decline', toStatusCategory: 'done' },
      { id: '3', name: 'Resolve this issue', toStatusCategory: 'done' },
    ];
    expect(pickDone(ts, { doneTransition: null })!.id).toBe('3');
    expect(pickDone(ts, { doneTransition: 'Missing' })!.id).toBe('3');
    expect(pickDone(ts.slice(0, 2), { doneTransition: null })).toBeUndefined();
    expect(pickDone(ts, { doneTransition: 'Decline' })!.id).toBe('2'); // the lead's own mapping is respected
  });

  it('Retry failed restarts the transient-read budget and clears ambiguous-write state', async () => {
    const h = await harness();
    const { jobId, keys } = await approvedFold(h, 2);
    await h.run(jobId);
    await h.drain();
    await h.store.updateItem(jobId, keys[0]!, { step: 'FAILED', attempts: 3, unknownOp: 'COMMENT', unknownAtMs: h.clock.now, lastError: 'read failed' });
    await h.store.updateJob(jobId, { status: 'PARTIAL' });
    expect(await retryFailed(h.deps, jobId, 'lead-1', h.clock.now)).toBe(1);
    const it0 = (await h.store.items(jobId)).find((i) => i.issueKey === keys[0])!;
    expect([it0.step, it0.attempts, it0.unknownOp, it0.unknownAtMs]).toEqual(['PENDING', 0, null, null]);
  });

  it('dismissing a storm frees the claims of an approval still in flight', async () => {
    const h = await harness();
    await h.store.insertStorm(stormRow({ stormId: 'st-d' }));
    await h.store.insertJob(job({ jobId: 'j-flight', stormId: 'st-d', status: 'PROPOSED', proposedBy: 'ui', heartbeatMs: h.clock.now, fingerprint: 'fl' }));
    await h.store.claim('j-flight', ['SUP-9']);
    await dismissStorm(h.store, 'st-d', 'lead-1', h.clock.now);
    expect((await h.store.getJob('j-flight'))!.status).toBe('DISMISSED');
    expect(await h.store.claimedBy(['SUP-9'])).toEqual({});
  });

  it('a cause no retry can fix parks the job with its reason: no Done transition for the parent → BLOCKED, janitor leaves it', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 2);
    await h.run(jobId);
    await h.drain();
    const parent = (await h.store.getStorm(stormId))!.parentKey!;
    h.jira.getTransitions = async () => [];
    await h.store.insertJob(job({ jobId: 'cascade-b', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed: please try again.' }));
    expect((await h.run('cascade-b')).outcome).toBe('BLOCKED');
    const j = (await h.store.getJob('cascade-b'))!;
    expect([j.status, j.pausedBy]).toEqual(['PAUSED', 'floodgate']);
    expect((await h.store.auditFor(stormId)).some((a) => a.action === 'JOB_BLOCKED' && a.detail.includes(parent))).toBe(true);
    h.clock.now += 30 * 60_000;
    const { janitor } = await import('../src/app');
    expect(await janitor({ store: h.store, jira: h.jira, now: h.now, pushFold: h.push, pushSeed: async () => {} })).toEqual([]);
    // Cancel ends the parked close (re-running its prelude would only park it again); the storm can be resolved again.
    await h.store.updateStorm(stormId, { phase: 'CLOSING' });
    await cancelRemaining(h.deps, 'cascade-b', 'lead-1', h.clock.now);
    expect([(await h.store.getJob('cascade-b'))!.status, (await h.store.getStorm(stormId))!.phase]).toEqual(['DISMISSED', 'FOLDED']);
  });

  it('a parent a person reopened after the close selected its children is never closed again over them', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 2);
    await h.run(jobId);
    await h.drain();
    const parent = (await h.store.getStorm(stormId))!.parentKey!;
    await h.store.insertJob(job({ jobId: 'cascade-r', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed: please try again.' }));
    h.jira.tickMs = 150_000;
    await h.run('cascade-r'); // parent closed, children selected, budget ends part-way
    h.jira.tickMs = 0;
    expect((await h.store.getJob('cascade-r'))!.status).not.toBe('DONE'); // stopped part-way, children selected
    expect((await h.store.items('cascade-r')).length).toBeGreaterThan(0);
    h.jira.applyStatus(parent, '1'); // a person reopens the incident
    const before = h.jira.writes.filter((w) => w.op === 'transition').length;
    expect((await h.run('cascade-r')).outcome).toBe('BLOCKED');
    expect(h.jira.writes.filter((w) => w.op === 'transition').length).toBe(before);
  });

  it('a job waiting behind a lead-paused fold does not self-poke', async () => {
    const h = await harness();
    const { jobId, stormId } = await approvedFold(h, 2, { jobId: 'job-p' });
    await h.store.updateJob(jobId, { pausedBy: 'lead-1' });
    await h.store.insertJob(job({ jobId: 'cascade-w', stormId, kind: 'CASCADE', fingerprint: `cascade:${stormId}`, cascadeGuard: stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, replyCanonical: 'Fixed.' }));
    const queued = h.queue.length;
    expect((await h.run('cascade-w')).outcome).toBe('WAIT_ORDER');
    expect(h.queue.length).toBe(queued);
  });
});

