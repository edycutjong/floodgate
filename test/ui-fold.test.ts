/** The browser's fold set and hash agree with the server's, on every threshold step over the decoy fixture. */
import { describe, expect, it } from 'vitest';
import { foldAt, keySetHash as uiHash, gateRefused } from '../static/queue-page/src/fold';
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
