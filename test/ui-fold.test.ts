/** The browser's fold set and hash agree with the server's, on every threshold step over the decoy fixture. */
import { describe, expect, it } from 'vitest';
import { approvedFolds, closeStepText, foldAt, isPaused, keySetHash as uiHash, gateRefused, logOrder, skipText } from '../static/queue-page/src/fold';
import { foldFromSnapshot } from '../src/flow/preview';
import { keySetHash } from '../src/core/plan';
import { computePreview } from '../src/flow/preview';
import { makeFixture } from '../fixtures/generate';
import { evaluateService } from '../src/flow/detect';
import { harness, T0 } from './support/harness';

describe('queue page fold set = server fold set', () => {
  it('for every slider step from the floor to 0.80, on seed A', async () => {
    const h = await harness();
    const f = makeFixture('A');
    for (const r of [...f.rows].sort((a, b) => a.offsetSec - b.offsetSec)) {
      const key = `SUP-${101 + r.rowId}`;
      const createdMs = T0 + r.offsetSec * 1000;
      h.clock.now = Math.max(h.clock.now, createdMs);
      h.jira.addRequest({ key, serviceKey: r.service, summary: r.summary, description: r.description, createdMs, statusCategory: r.status === 'done' ? 'done' : 'new' });
      await h.store.recordArrival({ issueId: key, issueKey: key, projectId: '10000', serviceKey: r.service, createdMs, reporterId: key, isCustomer: true, orgIds: [r.orgId], via: 'trigger' }, h.clock.now);
      await evaluateService(h.store, h.cfg, r.service, h.clock.now);
    }
    const storm = (await h.store.listStorms('10000', 5))[0]!;
    const p = await computePreview(h, storm, h.cfg);
    expect(gateRefused(p.rows).length).toBeGreaterThan(0);
    for (let s = h.cfg.sFoldFloor; s <= 0.8 + 1e-9; s += 0.01) {
      const server = foldFromSnapshot(p, s);
      expect(foldAt(p.rows, s)).toEqual(server);
      expect(await uiHash(foldAt(p.rows, s))).toBe(keySetHash(server));
    }
    expect(await uiHash(foldAt(p.rows, p.sFold))).toBe(p.keySetHash);
  });
});

describe('storm card fold logs', () => {
  it('only approved folds get a progress log: a Rovo proposal or an unfinished approval never looks like a running fold', () => {
    const jobs = [
      { jobId: 'rovo-1', kind: 'FOLD', status: 'PROPOSED', approvedBy: null },
      { jobId: 'rovo-0', kind: 'FOLD', status: 'ACCEPTED', approvedBy: null },
      { jobId: 'ui-dead', kind: 'FOLD', status: 'SUPERSEDED', approvedBy: null },
      { jobId: 'fold-1', kind: 'FOLD', status: 'RUNNING', approvedBy: 'lead-1' },
      { jobId: 'close-1', kind: 'CASCADE', status: 'APPROVED', approvedBy: 'lead-1' },
    ];
    expect(approvedFolds(jobs).map((j) => j.jobId)).toEqual(['fold-1']);
    // and a running fold a person paused offers Resume: pauseJob sets pausedBy and leaves the status alone
    expect(isPaused({ status: 'RUNNING', pausedBy: 'lead-1' })).toBe(true);
    expect(isPaused({ status: 'PAUSED', pausedBy: 'floodgate' })).toBe(true);
    expect(isPaused({ status: 'RUNNING', pausedBy: null })).toBe(false);
    // the log speaks words, not codes, and a close item the customer wrote back on is never shown as resolved
    expect(skipText('REOPENED')).toBe('an agent reopened it or added a note after the fold');
    expect(skipText('SOMETHING_NEW')).toBe('something new');
    expect(closeStepText('TRANSITIONED', 'CUSTOMER_REPLIED')).toMatch(/left open/);
    expect(closeStepText('DONE', null)).toBeNull();
    // exceptions first, then newest first
    const log = [
      { step: 'DONE', skipReason: null, atMs: 9 },
      { step: 'SKIPPED', skipReason: 'REOPENED', atMs: 1 },
      { step: 'DONE', skipReason: 'CUSTOMER_REPLIED', atMs: 2 },
      { step: 'FAILED', skipReason: null, atMs: 0 },
      { step: 'DONE', skipReason: null, atMs: 5 },
    ];
    expect(logOrder(log).map((i) => i.atMs)).toEqual([0, 2, 1, 9, 5]);
  });
});
