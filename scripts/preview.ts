/**
 * Local preview: the real queue page (static/queue-page) and the real resolvers (src/app.ts) over the in-memory Jira
 * double the tests use (test/support), seeded with the demo fixture by the in-app seeder.
 *
 * NOT a Jira site: no Forge, no network, one viewer with every permission, and a simulated clock that stands still
 * between events (each Jira write the executor makes moves it 150 ms). Times and durations it shows are not
 * measurements. Use it for design work, screenshots, and to see the flow without a Jira test site.
 *
 *   npm run preview              # the demo storm has been seeded and is waiting for review
 *   npm run preview -- --fresh   # a fresh site: start at the first-run checklist and seed from the page
 *   PREVIEW_PORT=4320 npm run preview
 *   npm run preview -- --snapshot evidence/preview-snapshot.json   # write what the review shows, then exit
 *   POST /__preview/agent {"name":"propose-fold","input":{…}}   # run an agent action the way Rovo would (not Rovo chat)
 *   POST /__preview/touch {"customerReply":"SUP-…","agentNote":"SUP-…"}  # a customer writes back / an agent adds a note
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import * as app from '../src/app';
import type { AppDeps, Permission, SeedEvent, Viewer } from '../src/app';
import { runJob } from '../src/flow/executor';
import type { JiraPort } from '../src/flow/ports';
import { FakeJsm } from '../test/support/fake-jsm';
import { harness } from '../test/support/harness';

const PORT = Number(process.env.PREVIEW_PORT ?? 4319);
const FRESH = process.argv.includes('--fresh');
const SNAPSHOT = process.argv.includes('--snapshot') ? process.argv[process.argv.indexOf('--snapshot') + 1] : undefined;
const ROOT = join(__dirname, '..', 'static', 'queue-page', 'preview-build');
const WRITE_MS = 150; // simulated cost of one Jira write, so a fold visibly progresses
const TICK_MS = 250; // one queued event per tick

type P = Record<string, unknown>;
type AgentName = Parameters<typeof app.agentAction>[2];
const AGENT_ACTIONS: readonly AgentName[] = ['draft-replies', 'list-weakest-folds', 'explain-refusal', 'propose-fold'];

async function main() {
  const h = await harness({ parentIssueTypeId: '10050' });
  const jsm = new FakeJsm(h.jira);
  const writes = new Set(['createIssue', 'createLink', 'postPublicComment', 'postInternalComment', 'transition', 'setProperty']);
  const jira = new Proxy(h.jira, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        if (writes.has(String(prop))) h.clock.now += WRITE_MS;
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as JiraPort;

  const seedQ: { ev: SeedEvent; at: number }[] = [];
  const ad: AppDeps = {
    store: h.store,
    jira,
    jsm,
    now: h.now,
    pushFold: h.push,
    pushSeed: async (ev, d) => void seedQ.push({ ev, at: h.clock.now + d * 1000 }),
    sleep: async (ms) => void (h.clock.now += ms),
  };
  jsm.onCreate = async (key) =>
    void (await app.onIssueCreated(ad, { issue: { id: `id-${key}`, key, fields: { project: { id: '10000', projectTypeKey: 'service_desk' } } } }));

  const all = async (keys: readonly Permission[]) => Object.fromEntries(keys.map((k) => [k, true]));
  const viewer: Viewer = { accountId: 'lead-1', projectId: '10000', projectKey: 'SUP', permissions: all };

  // One queued event per tick; the clock jumps forward to the event's time, never back.
  let paused = false;
  let busy = false;
  const next = <T extends { at: number }>(q: T[]) => (q.sort((a, b) => a.at - b.at), q.shift()!);
  async function step(): Promise<string | null> {
    if (seedQ.length) {
      const e = next(seedQ);
      // No SQL to migrate, and the double feeds the created trigger directly, so there is nothing to reconcile.
      if (e.ev.kind === 'reconcile' || e.ev.kind === 'migrate') return `${e.ev.kind} skipped`;
      h.clock.now = Math.max(h.clock.now, e.at);
      return `seed ${(await app.seedWork(ad, e.ev)).outcome}`;
    }
    if (h.queue.length) {
      const e = next(h.queue);
      h.clock.now = Math.max(h.clock.now, e.at);
      return `fold ${(await runJob({ ...h.deps, jira, budgetMs: 2_500 }, e.jobId)).outcome}`;
    }
    return null;
  }
  // One event at a time, whoever asks (the ticker, the boot seeding, POST /__preview step): a promise chain is the lock.
  let chain: Promise<unknown> = Promise.resolve();
  const locked = () => {
    const run = chain.then(step);
    chain = run.catch((e: unknown) => console.error('preview step failed:', e));
    return run;
  };
  setInterval(() => {
    if (paused || busy) return;
    busy = true;
    void locked().finally(() => (busy = false));
  }, TICK_MS);

  if (!FRESH) {
    paused = true;
    await app.seedDemo(ad, viewer, {});
    for (let i = 0; i < 5_000 && seedQ.some((e) => e.ev.kind !== 'reconcile' && e.ev.kind !== 'migrate'); i++) await locked();
    seedQ.length = 0;
    paused = false;
    const seed = await app.seedStatus(ad, viewer);
    console.info(`preview: seeded (${seed?.step ?? 'no seed'})`);
  }

  if (SNAPSHOT) {
    const st = await app.getState(ad, viewer);
    const live = st.active[0];
    if (!live) throw new Error('no storm after seeding');
    const pv = await app.getPreview(ad, viewer, { stormId: live.storm.stormId });
    const fold = pv.rows.filter((r) => r.code === null);
    const byReason: Record<string, number> = {};
    for (const r of pv.rows) if (r.code) byReason[r.code] = (byReason[r.code] ?? 0) + 1;
    const g = st.gauges.find((x) => x.serviceKey === live.storm.serviceKey)!;
    const name = st.serviceNames[live.storm.serviceKey] ?? live.storm.serviceKey;
    const out = {
      what: 'What the queue page shows right after "Seed a demo storm" finishes, from `npm run preview`: the shipped resolvers (src/app.ts) over the in-memory Jira double, demo fixture seeded by the in-app seeder, demo profile (window 15 min / 10). Simulated clock and no network: not a live Jira site, and no time here is a measurement.',
      gauge: { requestType: name, count: g.count, floodLine: g.threshold, windowMin: st.windowMin },
      storm: { requestType: name, peak: live.storm.peakV, baseline: live.storm.baseline, timesNormal: live.storm.baseline > 0 ? Math.round(live.storm.peakV / live.storm.baseline) : null },
      review: {
        requests: pv.rows.length,
        fold: fold.length,
        refused: pv.rows.length - fold.length,
        byReason,
        // NOT_SIMILAR rows refused by the code-only guard (they share only an error code), whatever their score
        codeOnly: pv.rows.filter((r) => r.code === 'NOT_SIMILAR' && r.codeOnly).length,
        organizations: new Set(fold.flatMap((r) => r.orgIds)).size,
        sFold: pv.sFold,
        lowestScores: [...fold].sort((a, b) => a.score - b.score).slice(0, 5).map((r) => ({ key: r.key, summary: r.summary, score: Number(r.score.toFixed(2)), matched: r.matched.slice(0, 5) })),
      },
    };
    await writeFile(SNAPSHOT, JSON.stringify(out, null, 2) + '\n');
    console.info(`preview: snapshot written to ${SNAPSHOT}`);
    process.exit(0);
  }

  const routes: Record<string, (p: P) => Promise<unknown>> = {
    getState: async () => ({ ...(await app.getState(ad, viewer)), diagnostics: false, preview: true }),
    getPreview: (p) => app.getPreview(ad, viewer, p),
    approveFold: (x) =>
      app.approve(ad, viewer, {
        previewId: String(x.previewId ?? ''),
        sFold: Number(x.sFold),
        keySetHash: String(x.keySetHash ?? ''),
        replyCanonical: String(x.replyCanonical ?? ''),
        variants: (x.variants ?? undefined) as Record<string, string> | undefined,
        excludedKeys: Array.isArray(x.excludedKeys) ? x.excludedKeys.map(String) : undefined,
        proposalJobId: typeof x.proposalJobId === 'string' ? x.proposalJobId : undefined,
      }),
    decideSuggestion: (p) => app.decideSuggestion(ad, viewer, p),
    jobControl: (p) => app.jobControl(ad, viewer, p),
    jobLog: (p) => app.jobLog(ad, viewer, p),
    resolveIncident: (p) => app.resolve(ad, viewer, p),
    dismiss: (p) => app.dismiss(ad, viewer, p),
    getReport: (p) => app.report(ad, viewer, p),
    explainRefusal: (p) => app.explainRefusal(ad, viewer, p),
    getOnboarding: () => app.onboarding(ad, viewer),
    createLinkType: () =>
      app.createLinkTypeFor(ad, viewer, async (name, inward, outward) => void jsm.linkTypes.push({ id: String(jsm.linkTypes.length + 10), name, inward, outward })),
    seedDemoStorm: (p) => app.seedDemo(ad, viewer, p),
    getSeed: () => app.seedStatus(ad, viewer),
    retrySeed: () => app.seedRetry(ad, viewer),
    removeDemoData: () => app.removeDemo(ad, viewer),
    getSettings: () => app.getSettings(ad, viewer),
    saveSettings: (p) => app.saveSettings(ad, viewer, p),
  };

  const send = (res: ServerResponse, code: number, type: string, body: string | Buffer) => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };
  const json = (res: ServerResponse, code: number, v: unknown) => send(res, code, 'application/json', JSON.stringify(v));
  const readBody = (req: IncomingMessage) =>
    new Promise<P>((resolve, reject) => {
      let s = '';
      req.on('data', (c: Buffer) => (s += c.toString('utf8')));
      req.on('end', () => {
        try {
          resolve(s ? (JSON.parse(s) as P) : {});
        } catch (e) {
          reject(e as Error);
        }
      });
      req.on('error', reject);
    });
  const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

  createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'POST' && url.pathname.startsWith('/__invoke/')) {
        const fn = routes[decodeURIComponent(url.pathname.slice('/__invoke/'.length))];
        if (!fn) return json(res, 404, { ok: false, error: 'No such resolver' });
        try {
          return json(res, 200, { ok: true, value: (await fn(await readBody(req))) ?? null });
        } catch (e) {
          // Only an Error's own message reaches the page (the UI shows it, e.g. "You need … on SUP"); the stack and any
          // non-Error value stay in the server log.
          console.error('preview: resolver failed', e);
          return json(res, 200, { ok: false, error: e instanceof Error ? e.message.split('\n')[0] : 'Unexpected error, see the preview server log' });
        }
      }
      // Stand-in for a Rovo chat, NOT Rovo: calls the same dispatcher the four Forge action handlers call
      // (src/index.ts agentFn → app.agentAction), so a proposal can be seen on the review screen without a site.
      //   curl -s localhost:4319/__preview/agent -d '{"name":"explain-refusal","input":{"issueKey":"SUP-2085"}}'
      if (url.pathname === '/__preview/agent' && req.method === 'POST') {
        const b = await readBody(req);
        const name = String(b.name ?? '');
        if (!AGENT_ACTIONS.includes(name as AgentName)) return json(res, 400, { ok: false, error: `name must be one of ${AGENT_ACTIONS.join(', ')}` });
        const input = typeof b.input === 'object' && b.input !== null ? (b.input as P) : {};
        return json(res, 200, { ok: true, action: name, text: await app.agentAction(ad, viewer, name as AgentName, input) });
      }
      // Stand-in for what happens on a real site between the fold and the fix (NOT a Jira site): a customer writes back on
      // one request, an agent adds an internal note on another. The cascade then shows both exceptions.
      //   curl -s localhost:4319/__preview/touch -d '{"customerReply":"SUP-2101","agentNote":"SUP-2102"}'
      if (url.pathname === '/__preview/touch' && req.method === 'POST') {
        const b = await readBody(req);
        if (typeof b.customerReply === 'string') h.jira.addComment(b.customerReply, 'Still broken for two of our users after the restart.', 'customer');
        if (typeof b.agentNote === 'string') h.jira.addComment(b.agentNote, 'Checked with this customer: a different SSO problem, handling it here.', 'atlassian', false);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/__preview') {
        if (req.method === 'POST') {
          const b = await readBody(req);
          if (typeof b.paused === 'boolean') paused = b.paused;
          if (b.step === true) await locked();
        }
        return json(res, 200, { paused, clock: h.clock.now, seedQueue: seedQ.length, foldQueue: h.queue.length });
      }
      const rel = normalize(decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)).replace(/^([/\\])+/, '');
      const file = join(ROOT, rel);
      if (!file.startsWith(ROOT + sep)) return send(res, 403, 'text/plain', 'forbidden');
      try {
        return send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', await readFile(file));
      } catch {
        return send(res, 404, 'text/plain', 'Not found. Build the page first: npm run preview:ui');
      }
    })();
  }).listen(PORT, '127.0.0.1', () => console.info(`preview: http://127.0.0.1:${PORT}/  (local double, simulated clock — not a Jira site)`));
}

void main();
