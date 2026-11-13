/**
 * Offline bench of the judge path: seed the demo storm, detect, review, Approve, run the executor to the end, count what
 * was written. Every number below is MEASURED ON IN-PROCESS FAKES (MemoryStore + FakeJira + FakeJsm): there is no network,
 * so the timings are compute cost only and are NOT fold time on a Jira site. Live fold time is measured by the same flow
 * on the dev site (evidence/live-bench.md, not yet produced).
 *
 *   npm run bench               # 20 runs, writes evidence/bench-offline.{json,md}
 *   npm run bench -- --runs 5
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as app from '../src/app';
import type { AppDeps, Viewer } from '../src/app';
import { keySetHash } from '../src/core/plan';
import { computePreview, foldFromSnapshot } from '../src/flow/preview';
import { FIXTURE, runSeed, startSeed, type SeedDeps, type SeedEvent } from '../src/flow/seeder';
import { harness } from '../test/support/harness';
import { FakeJsm } from '../test/support/fake-jsm';

const created = (key: string) => ({ issue: { id: `id-${key}`, key, fields: { project: { id: '10000', projectTypeKey: 'service_desk' } } } });
const ALL = ['BROWSE_PROJECTS', 'ADMINISTER_PROJECTS', 'LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES'];

interface Run {
  run: number;
  seeded: number;
  stormMembers: number;
  folded: number;
  refused: number;
  refusedByCode: Record<string, number>;
  falseFolds: number;
  falseWrites: number;
  recallPct: number;
  itemsDone: number;
  itemsOther: number;
  jiraWrites: number;
  previewMs: number;
  executorMs: number;
}

async function once(n: number): Promise<Run> {
  const h = await harness();
  const jsm = new FakeJsm(h.jira);
  const queue: { ev: SeedEvent; at: number }[] = [];
  const sd: SeedDeps = {
    store: h.store, jira: h.jira, jsm, now: h.now,
    sleep: async (ms) => void (h.clock.now += ms),
    push: async (ev, d) => void queue.push({ ev, at: h.clock.now + d * 1000 }),
  };
  const ad: AppDeps = { store: h.store, jira: h.jira, now: h.now, pushFold: h.push, pushSeed: async () => {} };
  jsm.onCreate = async (key) => void (await app.onIssueCreated(ad, created(key)));
  await startSeed(sd, { projectId: '10000', projectKey: 'SUP', accountId: 'lead-1' }, { portalEmail: 'judge@example.org' });
  for (let i = 0; i < 200 && queue.length; i++) {
    queue.sort((a, b) => a.at - b.at);
    const { ev, at } = queue.shift()!;
    h.clock.now = Math.max(h.clock.now, at);
    await runSeed(sd, ev);
  }
  const seed = (await h.store.getSeed('10000'))!;
  const truth = new Map(FIXTURE.rows.map((r) => [String(r.rowId), r]));
  const byKey = new Map<string, (typeof FIXTURE.rows)[number]>();
  for (const it of await h.store.seedItems(seed.seedJobId)) if (it.issueKey && truth.has(it.rowId)) byKey.set(it.issueKey, truth.get(it.rowId)!);

  const storm = (await h.store.listStorms('10000', 5))[0]!;
  const cfg = (await h.store.getConfig('10000'))!;
  const t1 = performance.now();
  const pv = await computePreview(ad, storm, cfg);
  const previewMs = performance.now() - t1;
  const foldedRows = pv.rows.filter((r) => r.code === null);
  const refusedByCode: Record<string, number> = {};
  for (const r of pv.rows) if (r.code !== null) refusedByCode[r.code] = (refusedByCode[r.code] ?? 0) + 1;

  const viewer: Viewer = { accountId: 'lead-1', projectId: '10000', projectKey: 'SUP', permissions: async (k) => Object.fromEntries(k.map((x) => [x, ALL.includes(x)])) };
  const snap = (await h.store.getPreview(pv.previewId))!;
  const keys = foldFromSnapshot(snap, pv.sFold);
  const writesBefore = h.jira.writes.length;
  const { jobId } = await app.approve(ad, viewer, { previewId: pv.previewId, sFold: pv.sFold, keySetHash: keySetHash(keys), replyCanonical: 'We know sign-in is failing for some customers and are working on a fix.' });
  const t2 = performance.now();
  await h.drain();
  const executorMs = performance.now() - t2;
  const items = await h.store.items(jobId);
  const members = [...byKey.values()].filter((r) => r.truth === 'storm' && r.service === 'login').length;
  const written = new Set(h.jira.writes.slice(writesBefore).map((w) => w.key));
  return {
    run: n,
    seeded: byKey.size,
    stormMembers: members,
    folded: foldedRows.length,
    refused: pv.rows.length - foldedRows.length,
    refusedByCode,
    falseFolds: foldedRows.filter((r) => byKey.get(r.key)?.truth !== 'storm').length,
    falseWrites: [...written].filter((k) => byKey.has(k) && byKey.get(k)!.truth !== 'storm').length,
    recallPct: Math.round((foldedRows.length / members) * 1000) / 10,
    itemsDone: items.filter((i) => i.step === 'DONE').length,
    itemsOther: items.filter((i) => i.step !== 'DONE').length,
    jiraWrites: h.jira.writes.length - writesBefore,
    previewMs: Math.round(previewMs * 10) / 10,
    executorMs: Math.round(executorMs * 10) / 10,
  };
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

async function main() {
  const i = process.argv.indexOf('--runs');
  const N = i > 0 ? Number(process.argv[i + 1]) : 20;
  const runs: Run[] = [];
  for (let n = 1; n <= N; n++) runs.push(await once(n));
  const stat = (f: (r: Run) => number) => ({ p50: pct(runs.map(f), 50), p95: pct(runs.map(f), 95), min: Math.min(...runs.map(f)), max: Math.max(...runs.map(f)) });
  const out = {
    generatedBy: 'scripts/bench.ts',
    environment: 'in-process fakes (MemoryStore, FakeJira, FakeJsm); no network; seed A via the in-app seeder; demo profile',
    note: 'Timings are compute cost on fakes, NOT fold time on a Jira site. Live fold time is not yet measured.',
    runs: N,
    falseFoldsTotal: runs.reduce((a, r) => a + r.falseFolds, 0),
    falseWritesTotal: runs.reduce((a, r) => a + r.falseWrites, 0),
    previewMs: stat((r) => r.previewMs),
    executorMs: stat((r) => r.executorMs),
    recallPct: stat((r) => r.recallPct),
    rows: runs,
  };
  const dir = join(__dirname, '..', 'evidence');
  writeFileSync(join(dir, 'bench-offline.json'), JSON.stringify(out, null, 1) + '\n');
  const r0 = runs[0]!;
  const md = [
    '# Offline bench (in-process fakes)',
    '',
    `Generated by \`npm run bench\` (${N} runs). ${out.environment}.`,
    '',
    '> These timings are compute cost on in-process fakes. They are not fold time on a Jira site (no network, no rate limits). Live fold time is not yet measured.',
    '',
    `Fixture: ${r0.seeded} requests seeded by the in-app seeder; ${r0.stormMembers} are storm members on the storm request type.`,
    '',
    '| metric | p50 | p95 | min | max |',
    '|---|---|---|---|---|',
    `| review (preview) compute, ms | ${out.previewMs.p50} | ${out.previewMs.p95} | ${out.previewMs.min} | ${out.previewMs.max} |`,
    `| executor drain compute, ms | ${out.executorMs.p50} | ${out.executorMs.p95} | ${out.executorMs.min} | ${out.executorMs.max} |`,
    `| recall on the storm type, % | ${out.recallPct.p50} | ${out.recallPct.p95} | ${out.recallPct.min} | ${out.recallPct.max} |`,
    '',
    `False folds across ${N} runs: **${out.falseFoldsTotal}**. Requests written to that were not storm members: **${out.falseWritesTotal}**.`,
    '',
    `Run 1: ${r0.folded} folded, ${r0.refused} refused (${Object.entries(r0.refusedByCode).map(([k, v]) => `${k} ${v}`).join(', ')}); ${r0.itemsDone} items DONE, ${r0.itemsOther} not done; ${r0.jiraWrites} Jira writes.`,
    '',
    'Raw rows: `bench-offline.json`.',
    '',
  ].join('\n');
  writeFileSync(join(dir, 'bench-offline.md'), md);
  console.log(md);
  if (out.falseFoldsTotal || out.falseWritesTotal) process.exit(1);
}

void main();
