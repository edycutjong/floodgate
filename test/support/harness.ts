/** A Forge-free world for flow tests: MemoryStore + FakeJira + a fake clock + a delayed queue that `drain()` runs. */
import { runJob, type ExecDeps, type RunResult } from '../../src/flow/executor';
import { MemoryStore } from '../../src/store/memory';
import { defaultConfig, type Item, type ProjectConfig } from '../../src/store/types';
import { FakeJira, type Clock } from './fake-jira';
import { item, job, storm } from './builders';

export const T0 = Date.UTC(2026, 11, 1, 6, 0, 0);

export interface Harness {
  clock: Clock;
  store: MemoryStore;
  jira: FakeJira;
  queue: { jobId: string; at: number }[];
  deps: ExecDeps;
  cfg: ProjectConfig;
  now: () => number;
  push: ExecDeps['push'];
  run(jobId: string, owner?: string): Promise<RunResult>;
  drain(max?: number): Promise<RunResult[]>;
}

export async function harness(cfgOver: Partial<ProjectConfig> = {}): Promise<Harness> {
  const clock: Clock = { now: T0 };
  const store = new MemoryStore();
  const jira = new FakeJira(clock);
  const queue: { jobId: string; at: number }[] = [];
  const cfg = { ...defaultConfig('10000', 'SUP', T0), parentIssueTypeId: '10050', pendingTransition: 'Wait on incident', ...cfgOver };
  await store.upsertConfig(cfg);
  const deps: ExecDeps = {
    store,
    jira,
    now: () => clock.now,
    push: async (ev, delaySec) => {
      queue.push({ jobId: ev.jobId, at: clock.now + delaySec * 1000 });
    },
    sleep: async (ms) => {
      clock.now += ms;
    },
  };
  const h: Harness = {
    clock,
    store,
    jira,
    queue,
    deps,
    cfg,
    now: deps.now,
    push: deps.push,
    run: (jobId, owner) => runJob({ ...deps, owner }, jobId),
    async drain(max = 500) {
      const out: RunResult[] = [];
      for (let i = 0; i < max && queue.length; i++) {
        queue.sort((a, b) => a.at - b.at);
        const ev = queue.shift()!;
        clock.now = Math.max(clock.now, ev.at);
        out.push(await runJob(deps, ev.jobId));
      }
      return out;
    },
  };
  return h;
}

/** n requests in two orgs, a storm, and an APPROVED fold job over them (bypasses preview: executor-only tests). */
export async function approvedFold(h: Harness, n = 5, over: { jobId?: string; stormId?: string; keys?: string[]; reply?: string } = {}) {
  const stormId = over.stormId ?? 'storm-0001-aaaa';
  const jobId = over.jobId ?? 'job-0001-aaaa';
  const keys = over.keys ?? Array.from({ length: n }, (_, i) => `SUP-${101 + i}`);
  if (!(await h.store.getStorm(stormId))) await h.store.insertStorm(storm({ stormId, activeKey: `10000:login:${stormId}` }));
  for (const [i, k] of keys.entries()) {
    if (h.jira.issues.has(k)) continue;
    const org = i % 2 ? { id: '2', name: 'Birchwood Dental' } : { id: '1', name: 'Acme Freight' };
    h.jira.addRequest({ key: k, summary: 'SSO login fails AUTH-502', orgs: [org], reporter: { accountId: `c${i}`, displayName: `Dana Example${i}`, accountType: 'customer' } });
  }
  await h.store.savePreview({
    previewId: `pv-${jobId}`,
    stormId,
    createdMs: h.clock.now,
    serviceSet: ['login'],
    centroidVersion: 'x',
    t0Ms: T0 - 60_000,
    rows: keys.map((k) => {
      const s = h.jira.issues.get(k)!.snap;
      return { key: k, service: 'login', createdMs: s.createdMs, score: 0.5, code: null, codeOnly: false, orgIds: s.orgs.map((o) => o.id), orgNames: s.orgs.map((o) => o.name), reporterName: s.reporter.displayName, matched: [], summary: s.summary };
    }),
  });
  await h.store.insertJob(job({ jobId, stormId, status: 'APPROVED', approvedBy: 'lead-1', approvedMs: h.clock.now, nTotal: keys.length, previewId: `pv-${jobId}`, fingerprint: `fp-${jobId}`, replyCanonical: over.reply ?? 'We are aware of the sign-in problem and are working on it.' }));
  await h.store.insertItems(keys.map((k): Item => item(k, { jobId, orgIds: h.jira.issues.get(k)!.snap.orgs.map((o) => o.id) })));
  await h.store.claim(jobId, keys);
  return { stormId, jobId, keys };
}
