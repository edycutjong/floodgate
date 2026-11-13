/**
 * The executor: runs one APPROVED job (FOLD or CASCADE) as a single chain under the storm writer lease.
 *
 * - One writer per storm: the worker takes the lease or re-pushes itself; jobs of one storm run in approval order and a
 *   CASCADE waits for every FOLD to be terminal.
 * - Each item is a small state machine (PENDING → LINKED → REPLIED → TRANSITIONED → DONE) and every step re-reads before
 *   it writes, so a replayed item is a no-op.
 * - A write with an ambiguous outcome (timeout, 5xx, lost response) is UNKNOWN: the item is HELD and not retried until
 *   the 180 s outbound limit has passed and a re-read still shows nothing. Only a 429 counts as "not written".
 * - The lease is re-asserted immediately before every outbound write; a worker that lost it stops before writing.
 * - Nothing runs without `approvedBy` (D1). There is no participant or watcher call anywhere (D5).
 */
import { randomUUID } from 'node:crypto';
import { JiraError } from '../jira/client';
import { assertNoForeignTokens, BoundaryViolation, chooseReply, hasRef, withRef, type BoundaryContext, type BoundaryParty } from '../core/replies';
import { boundaryParties } from './preview';
import { OPT_OUT_LABEL } from '../core/gate';
import type { IssueSnapshot, JiraPort } from './ports';
import { TERMINAL_JOB, type Item, type ItemStep, type Job, type PreviewSnapshot, type ProjectConfig, type Storm, type Store, type WriteOp } from '../store/types';

export const LEASE_TTL_MS = 600_000;
export const UNKNOWN_SETTLE_MS = 180_000;
export const BUDGET_MS = 700_000;
export const ORDER_RETRY_SEC = 15;
export const PROPERTY = 'floodgate';
export const LINK_DIRECTION = 'LINK_DIRECTION: the request does not read as "is caused by" the parent; nothing was posted. Check the link type\'s inward/outward wording';

export interface JobEvent {
  jobId: string;
}

export interface ExecDeps {
  store: Store;
  jira: JiraPort;
  now: () => number;
  /** Unique per invocation. */
  owner?: string;
  push: (ev: JobEvent, delaySec: number) => Promise<void>;
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type RunOutcome =
  | 'BLOCKED'
  | 'NOOP'
  | 'NOT_APPROVED'
  | 'PAUSED_BY_LEAD'
  | 'WAIT_ORDER'
  | 'WAIT_LEASE'
  | 'LOST_LEASE'
  | 'CONTINUED'
  | 'WAIT_UNKNOWN'
  | 'BACKOFF'
  | 'DONE'
  | 'PARTIAL'
  | 'FAILED';

export interface RunResult {
  outcome: RunOutcome;
  processed: number;
  delaySec?: number;
}

class LostLease extends Error {}
class Backoff extends Error {
  readonly sec: number;
  /** Any delay that is not a finite positive number (an unparsed Retry-After) becomes 10 s; at most 900 s (Async Events). */
  constructor(sec: number | null | undefined) {
    const s = typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? Math.min(Math.ceil(sec), 900) : 10;
    super(`429: retry after ${s}s`);
    this.sec = s;
  }
}
/** Reads that stay transiently unavailable back the job off this many times per item before the item fails. */
export const READ_BACKOFFS = 3;

export const parentLabel = (stormId: string) => `floodgate-storm-${stormId.slice(0, 8)}`;

/** HELD_UNKNOWN resumes at the step before the ambiguous write. */
function effectiveStep(it: Item): ItemStep {
  if (it.step !== 'HELD_UNKNOWN') return it.step;
  return it.unknownOp === 'LINK' ? 'PENDING' : it.unknownOp === 'COMMENT' ? 'LINKED' : 'REPLIED';
}

/** A cause no retry can fix (no parent type, no Done transition, a parent a person reopened, a Jira 4xx in the
 *  prelude): the job is parked with the reason instead of crashing into a janitor replay loop. */
export class Blocked extends Error {}

const isRateLimit = (e: unknown) => e instanceof JiraError && (e.status === 429 || (e.outcome === 'RETRY' && e.status === 503));

export async function runJob(deps: ExecDeps, jobId: string): Promise<RunResult> {
  const { store, jira, now } = deps;
  const owner = deps.owner ?? randomUUID();
  const budget = deps.budgetMs ?? BUDGET_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  let processed = 0;

  let job = await store.getJob(jobId);
  if (!job || !['APPROVED', 'RUNNING', 'PAUSED'].includes(job.status)) return { outcome: 'NOOP', processed };
  if (!job.approvedBy) return { outcome: 'NOT_APPROVED', processed };
  if (job.pausedBy) return { outcome: 'PAUSED_BY_LEAD', processed };
  if (job.status === 'PAUSED' && job.resumeAtMs !== null && job.resumeAtMs > now() + 1000) {
    const delaySec = Math.ceil((job.resumeAtMs - now()) / 1000);
    await deps.push({ jobId }, delaySec);
    return { outcome: 'BACKOFF', processed, delaySec };
  }

  // Order within the storm: folds by approval order, and a cascade after every live fold. A fold never waits on a
  // cascade, so the two can never block each other (a fold approved after a close is refused by Approve; if one ever
  // got through, it would run first and the close would then select its members).
  const siblings = await store.jobsForStorm(job.stormId);
  const live = (j: Job) => ['APPROVED', 'RUNNING', 'PAUSED'].includes(j.status);
  const me = job;
  const earlier = (j: Job) => j.approvedMs !== null && me.approvedMs !== null && (j.approvedMs < me.approvedMs || (j.approvedMs === me.approvedMs && j.jobId < me.jobId));
  const blocking = siblings.filter(
    (j) => j.jobId !== me.jobId && live(j) && (me.kind === 'CASCADE' ? j.kind === 'FOLD' || (j.kind === 'CASCADE' && earlier(j)) : j.kind === 'FOLD' && earlier(j)),
  );
  // A waiting job is alive: stamp its heartbeat so the janitor does not start a second wake-up chain beside this one
  // (it revives only jobs whose heartbeat went stale, i.e. whose chain was really lost).
  if (blocking.length) {
    // Behind a pause nothing moves until someone resumes: no 15 s self-poke for days; the janitor's pass (which
    // revives a job whose heartbeat went stale) is then its only wake-up, so there is still exactly one chain.
    if (blocking.every((j) => j.pausedBy)) return { outcome: 'WAIT_ORDER', processed };
    await store.updateJob(jobId, { heartbeatMs: now() });
    await deps.push({ jobId }, ORDER_RETRY_SEC);
    return { outcome: 'WAIT_ORDER', processed, delaySec: ORDER_RETRY_SEC };
  }

  if (!(await store.acquireLease(job.stormId, jobId, owner, now(), LEASE_TTL_MS))) {
    await store.updateJob(jobId, { heartbeatMs: now() });
    await deps.push({ jobId }, ORDER_RETRY_SEC);
    return { outcome: 'WAIT_LEASE', processed, delaySec: ORDER_RETRY_SEC };
  }
  const release = () => store.releaseLease(job!.stormId, owner);
  const guard = async () => {
    if (!(await store.renewLease(job!.stormId, owner, now(), LEASE_TTL_MS))) throw new LostLease();
  };

  let cfg!: ProjectConfig;
  let snapshot: PreviewSnapshot | null = null;
  let parties: BoundaryParty[] = [];
  let variants: Record<string, string> = {};
  let waitUntil: number | null = null;
  const readRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (isRateLimit(e)) throw new Backoff((e as JiraError).retryAfterSec);
        if (e instanceof JiraError && e.outcome === 'RETRY' && attempt < 2) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
  };


  try {
    job = (await store.getJob(jobId))!;
    if (TERMINAL_JOB.includes(job.status) || job.pausedBy) {
      await release();
      return { outcome: job.pausedBy ? 'PAUSED_BY_LEAD' : 'NOOP', processed };
    }
    waitUntil = job.resumeAtMs;
    await store.updateJob(jobId, { status: 'RUNNING', startedMs: job.startedMs ?? now(), heartbeatMs: now() });

    let storm = (await store.getStorm(job.stormId))!;
    cfg = (await store.getConfig(storm.projectId))!;
    snapshot = job.previewId ? await store.getPreview(job.previewId) : await store.latestPreview(storm.stormId);
    parties = await boundaryParties(store, storm.stormId, [job.previewId, snapshot?.previewId]);
    variants = await store.variants(jobId);

    // ---------------------------------------------------------------- parent
    if (job.kind === 'FOLD') {
      const r = await ensureParent();
      if (r !== null) {
        await store.updateJob(jobId, { resumeAtMs: now() + r * 1000 });
        await release();
        await deps.push({ jobId }, r);
        return { outcome: 'WAIT_UNKNOWN', processed, delaySec: r };
      }
    } else {
      const r = await closeParentAndSelectChildren();
      if (r !== null) {
        await release();
        await deps.push({ jobId }, r);
        return { outcome: 'WAIT_UNKNOWN', processed, delaySec: r };
      }
    }
    storm = (await store.getStorm(job.stormId))!;
    const parentKey = storm.parentKey!;

    // ---------------------------------------------------------------- items
    const held = new Set<string>();
    let backoffSec: number | null = null;
    while (now() - started < budget) {
      const fresh = (await store.getJob(jobId))!;
      if (fresh.pausedBy) {
        await refreshCounts();
        await release();
        return { outcome: 'PAUSED_BY_LEAD', processed };
      }
      const it = await store.nextItem(jobId, [...held]);
      if (!it) break;
      await guard();
      try {
        const r = job.kind === 'FOLD' ? await foldItem(it, parentKey) : await cascadeItem(it, parentKey);
        if (r === 'held') held.add(it.issueKey);
        else processed++;
      } catch (e) {
        if (e instanceof LostLease) throw e;
        if (e instanceof Backoff) {
          backoffSec = e.sec;
          break;
        }
        throw e;
      }
      if (processed % 10 === 0) await refreshCounts();
    }

    if (backoffSec !== null) {
      await refreshCounts();
      await store.updateJob(jobId, { status: 'PAUSED', resumeAtMs: now() + backoffSec * 1000 });
      await release();
      await deps.push({ jobId }, backoffSec);
      return { outcome: 'BACKOFF', processed, delaySec: backoffSec };
    }
    if (!(await store.nextItem(jobId))) return await finalize();
    if (await store.nextItem(jobId, [...held])) {
      await refreshCounts();
      await release();
      await deps.push({ jobId }, 0);
      return { outcome: 'CONTINUED', processed, delaySec: 0 };
    }
    // Only HELD_UNKNOWN items remain: come back when the earliest settles.
    const items = await store.items(jobId);
    const until = Math.min(now() + UNKNOWN_SETTLE_MS, ...items.filter((i) => i.step === 'HELD_UNKNOWN').map((i) => (i.unknownAtMs ?? now()) + UNKNOWN_SETTLE_MS));
    const delaySec = Math.max(1, Math.ceil((until - now()) / 1000));
    await refreshCounts();
    await store.updateJob(jobId, { resumeAtMs: until });
    await release();
    await deps.push({ jobId }, delaySec);
    return { outcome: 'WAIT_UNKNOWN', processed, delaySec };
  } catch (e) {
    if (e instanceof LostLease) return { outcome: 'LOST_LEASE', processed };
    if (e instanceof Blocked || (e instanceof JiraError && e.outcome === 'FATAL')) {
      const why = e instanceof JiraError ? `${e.message}: ${JSON.stringify(e.body ?? '').slice(0, 400)}` : e.message;
      await store.updateJob(jobId, { status: 'PAUSED', pausedBy: 'floodgate' });
      await store.audit({ atMs: now(), actor: 'floodgate', action: 'JOB_BLOCKED', stormId: job!.stormId, detail: why.slice(0, 500) });
      await release();
      return { outcome: 'BLOCKED', processed };
    }
    if (e instanceof Backoff) {
      await store.updateJob(jobId, { status: 'PAUSED', resumeAtMs: now() + e.sec * 1000 });
      await release();
      await deps.push({ jobId }, e.sec);
      return { outcome: 'BACKOFF', processed, delaySec: e.sec };
    }
    await release();
    throw e;
  }

  // ================================================================ helpers (closures over the run)

  async function refreshCounts() {
    const items = await store.items(jobId);
    await store.updateJob(jobId, {
      nDone: items.filter((i) => i.step === 'DONE').length,
      nSkipped: items.filter((i) => i.step === 'SKIPPED' || i.step === 'CANCELLED').length,
      nFailed: items.filter((i) => i.step === 'FAILED').length,
      heartbeatMs: now(),
    });
  }

  async function finalize(): Promise<RunResult> {
    await refreshCounts();
    const j = (await store.getJob(jobId))!;
    const status = j.nFailed > 0 ? 'PARTIAL' : 'DONE';
    // A fold row that ended with nothing written (cancelled, or skipped before its link) gives its request back:
    // otherwise it would read "already in another fold" forever. Released here, under the lease, after every write.
    if (j.kind === 'FOLD') await store.unclaim(jobId, (await store.items(jobId)).filter((i) => i.step === 'CANCELLED' || i.step === 'SKIPPED').map((i) => i.issueKey));
    // Storm first, job status last: a crash in between leaves the job live, so the janitor revives it and this
    // (idempotent) finalize runs again. The other order would strand the storm OPEN/CLOSING behind a terminal job.
    const s = (await store.getStorm(j.stormId))!;
    if (j.kind === 'FOLD') {
      const patch: Partial<Storm> = {};
      if (s.phase === 'OPEN') patch.phase = 'FOLDED';
      if (s.activity === 'SUBSIDED') patch.activeKey = null;
      await store.updateStorm(s.stormId, patch);
    } else {
      await store.updateStorm(s.stormId, { phase: 'CLOSED', activeKey: null });
    }
    await store.updateJob(jobId, { status, finishedMs: now(), resumeAtMs: null });
    await store.audit({
      atMs: now(),
      actor: 'floodgate',
      action: j.kind === 'FOLD' ? 'FOLD_FINISHED' : 'CASCADE_FINISHED',
      stormId: j.stormId,
      detail: `${status}: ${j.nDone} done, ${j.nSkipped} skipped, ${j.nFailed} failed`,
    });
    await release();
    return { outcome: status, processed };
  }

  /** Returns null when the parent is in place, else seconds to wait. */
  async function ensureParent(): Promise<number | null> {
    const s = (await store.getStorm(job!.stormId))!;
    if (s.parentKey) return null;
    const label = parentLabel(s.stormId);
    const found = await readRetry(() => jira.findByLabel(s.projectId, label));
    if (found.length) {
      await store.updateStorm(s.stormId, { parentKey: found[0]! });
      await store.audit({ atMs: now(), actor: 'floodgate', action: 'PARENT_ADOPTED', stormId: s.stormId, detail: found[0]! });
      return null;
    }
    if (waitUntil !== null && waitUntil > now()) return Math.ceil((waitUntil - now()) / 1000);
    if (!cfg.parentIssueTypeId) throw new Blocked('No issue type is mapped for the internal parent: run the onboarding checks, then Resume');
    const n = job!.nTotal;
    await guard();
    try {
      const key = await jira.createIssue({
        projectId: s.projectId,
        issueTypeId: cfg.parentIssueTypeId,
        summary: `Storm: ${n} requests about one incident (${s.isDemo ? 'demo storm, ' : ''}since ${new Date(s.t0Ms).toISOString().slice(11, 16)} UTC)`,
        description: `Internal parent created by Floodgate after a lead approved the fold. Each folded request is linked to this issue with "is caused by".\nResolve this issue to propose closing them.`,
        labels: [label],
      });
      await store.updateStorm(s.stormId, { parentKey: key });
      await store.audit({ atMs: now(), actor: 'floodgate', action: 'PARENT_CREATED', stormId: s.stormId, detail: key });
      return null;
    } catch (e) {
      if (e instanceof JiraError && e.outcome === 'UNKNOWN') return UNKNOWN_SETTLE_MS / 1000; // adopt by label next time
      if (isRateLimit(e)) throw new Backoff((e as JiraError).retryAfterSec);
      throw e;
    }
  }

  /** CASCADE prelude: the parent is Done (the lead may have resolved it in Jira or via Resolve), children selected. */
  async function closeParentAndSelectChildren(): Promise<number | null> {
    const s = (await store.getStorm(job!.stormId))!;
    if (!s.parentKey) throw new Blocked('This storm has no parent yet: nothing to close');
    let p: IssueSnapshot;
    try {
      p = await readRetry(() => jira.getIssue(s.parentKey!));
    } catch (e) {
      if (e instanceof JiraError && e.status === 404) throw new Blocked(`${s.parentKey} no longer exists (deleted or moved): Cancel this close`);
      throw e;
    }
    if (p.statusCategory !== 'done') {
      // Children are selected only once the parent is done, so rows here mean a PERSON reopened the parent after the
      // close was approved: never close it again over them.
      if ((await store.items(jobId)).length > 0) throw new Blocked(`${s.parentKey} was reopened after the close was approved: resolve it again, then Resume`);
      if (waitUntil !== null && waitUntil > now()) return Math.ceil((waitUntil - now()) / 1000);
      const ts = await readRetry(() => jira.getTransitions(s.parentKey!));
      const t = pickDone(ts, cfg);
      if (!t) throw new Blocked(`${s.parentKey} has no transition into Done that Floodgate can take: resolve it in Jira, then Resume`);
      await guard();
      try {
        await jira.transition(s.parentKey, t.id, t.fields);
      } catch (e) {
        if (e instanceof JiraError && e.outcome === 'UNKNOWN') {
          await store.updateJob(jobId, { resumeAtMs: now() + UNKNOWN_SETTLE_MS });
          return UNKNOWN_SETTLE_MS / 1000;
        }
        if (isRateLimit(e)) throw new Backoff((e as JiraError).retryAfterSec);
        throw e;
      }
    }
    // Selection runs on every invocation until it is complete (insertItems ignores rows that exist), so a run killed
    // between two insert chunks cannot leave members out. The set is stable: a cascade waits for every fold to be
    // terminal and Approve refuses new folds once a close is approved. A FAILED fold row may already be linked (its
    // reply failed after the link); cascadeItem re-reads and skips anything not linked to the parent.
    const folds = (await store.jobsForStorm(s.stormId)).filter((j) => j.kind === 'FOLD' && j.approvedBy);
    const rows: Item[] = [];
    for (const f of folds)
      for (const i of await store.items(f.jobId))
        if (i.step === 'DONE' || i.step === 'FAILED')
          // A row that failed before recording its post time gets the fold's approval as its "since": a person's
          // status change or note from BEFORE the fold is history, not a reopen (epoch 0 would count it).
          rows.push({ ...i, jobId, step: 'PENDING', skipReason: null, attempts: 0, lastError: null, commentId: null, unknownOp: null, unknownAtMs: null, postStatus: i.step === 'DONE' ? i.postStatus : null, postUpdatedMs: i.postUpdatedMs ?? f.approvedMs, updatedMs: now() });
    if ((await store.items(jobId)).length < rows.length) await store.insertItems(rows);
    // Outside the branch: a run killed after the last insert still gets its total repaired on the next invocation.
    await store.updateJob(jobId, { nTotal: (await store.items(jobId)).length });
    await store.updateJob(jobId, { resumeAtMs: null });
    return null;
  }

  function boundary(it: Item, snap: IssueSnapshot, parentKey: string): BoundaryContext {
    // Fail closed: with no approved preview there is nothing to check a customer-visible post against.
    if (!parties.length) throw new BoundaryViolation(['no approved preview to check the reply against']);
    return {
      self: { key: it.issueKey, orgIds: snap.orgs.map((o) => o.id), orgNames: snap.orgs.map((o) => o.name), reporterName: snap.reporter.displayName },
      others: parties.filter((r) => r.key !== it.issueKey),
      internalKeys: [parentKey],
      projectKey: cfg.projectKey,
    };
  }

  async function hold(it: Item, op: WriteOp, extra: Partial<Item> = {}): Promise<'held'> {
    await store.updateItem(jobId, it.issueKey, { step: 'HELD_UNKNOWN', unknownOp: op, unknownAtMs: now(), attempts: it.attempts + 1, updatedMs: now(), ...extra });
    return 'held';
  }
  async function fail(it: Item, why: string): Promise<'ok'> {
    await store.updateItem(jobId, it.issueKey, { step: 'FAILED', lastError: why.slice(0, 512), attempts: it.attempts + 1, updatedMs: now() });
    return 'ok';
  }
  async function skip(it: Item, reason: string): Promise<'ok'> {
    await store.updateItem(jobId, it.issueKey, { step: 'SKIPPED', skipReason: reason, updatedMs: now() });
    return 'ok';
  }
  /** Runs one outbound write; maps failures to the item's next state. Returns null when the write succeeded. */
  async function attempt<T>(it: Item, op: WriteOp, fn: () => Promise<T>, extra: Partial<Item> = {}): Promise<{ v: T } | 'held' | 'ok'> {
    await guard();
    try {
      return { v: await fn() };
    } catch (e) {
      if (isRateLimit(e)) throw new Backoff((e as JiraError).retryAfterSec);
      if (!(e instanceof JiraError)) throw e; // our bug or a killed worker: crash, the janitor revives the job
      if (e.outcome === 'UNKNOWN') return hold(it, op, extra);
      return fail(it, e.message);
    }
  }
  async function readOrFail<T>(it: Item, fn: () => Promise<T>): Promise<{ v: T } | 'ok'> {
    try {
      return { v: await readRetry(fn) };
    } catch (e) {
      if (e instanceof Backoff || !(e instanceof JiraError)) throw e;
      // A 5xx that outlasted the quick retries pauses the job (a few times) instead of failing a customer's item.
      if (e.outcome === 'RETRY' && it.attempts < READ_BACKOFFS) {
        await store.updateItem(jobId, it.issueKey, { attempts: it.attempts + 1, lastError: `read retry: ${e.message}`.slice(0, 512), updatedMs: now() });
        throw new Backoff(e.retryAfterSec ?? 30);
      }
      return fail(it, `read failed: ${e.message}`);
    }
  }
  async function writeMarker(it: Item, role: 'child' | 'cascade') {
    try {
      await guard();
      await jira.setProperty(it.issueKey, PROPERTY, { jobId, role, step: 'DONE' });
    } catch (e) {
      if (e instanceof LostLease) throw e;
      if (isRateLimit(e)) throw new Backoff((e as JiraError).retryAfterSec);
      await store.updateItem(jobId, it.issueKey, { lastError: 'marker property not written' });
    }
  }

  async function foldItem(it0: Item, parentKey: string): Promise<'ok' | 'held'> {
    let it = it0;
    if (it.step === 'HELD_UNKNOWN' && (it.unknownAtMs ?? 0) + UNKNOWN_SETTLE_MS > now()) return 'held';
    const r0 = await readOrFail(it, () => jira.getIssue(it.issueKey));
    if (r0 === 'ok') return 'ok';
    let snap = r0.v;
    let step = effectiveStep(it);

    if (step === 'PENDING') {
      const toParent = snap.links.filter((l) => l.typeName === cfg.linkTypeName && l.otherKey === parentKey);
      if (toParent.length && !toParent.some((l) => l.direction === 'inward')) return fail(it, LINK_DIRECTION);
      // The request must still be what the lead approved, also when a link to the parent already exists (our own
      // link from a run that died, or someone else's): adopting a link never skips these checks. A skip after a link
      // posts nothing to the customer; the cascade leaves such a request alone.
      if (snap.statusCategory === 'done') return skip(it, 'CHANGED_STATUS');
      if (snap.links.some((l) => l.typeName === cfg.linkTypeName && l.otherKey !== parentKey)) return skip(it, 'LINKED_ELSEWHERE');
      if (snapshot && (snap.serviceKey === null || !snapshot.serviceSet.includes(snap.serviceKey))) return skip(it, 'SERVICE_CHANGED');
      if (snap.labels.includes(OPT_OUT_LABEL)) return skip(it, 'OPTED_OUT');
      if (!toParent.length) {
        // Take the item away from Cancel (which flips PENDING rows only) BEFORE the link: Cancel won first → nothing is
        // written; this write won → a crash after the link is recovered on redelivery (HELD_UNKNOWN 'LINK' reads as
        // PENDING above and adopts the existing link) instead of a CANCELLED row hiding a linked request. Already
        // settled (unknownAtMs in the past): a redelivery does not wait on it.
        if (it.step === 'PENDING') {
          const intent = { step: 'HELD_UNKNOWN' as const, unknownOp: 'LINK' as const, unknownAtMs: now() - UNKNOWN_SETTLE_MS, updatedMs: now() };
          if (!(await store.updateItemIf(jobId, it.issueKey, intent, ['PENDING']))) return 'ok';
          it = { ...it, ...intent };
        }
        const w = await attempt(it, 'LINK', () => jira.createLink(cfg.linkTypeName, parentKey, it.issueKey));
        if (w === 'held' || w === 'ok') return w;
        // Verify before any customer-visible write: the request must now read as "is caused by" the parent.
        const back = await readOrFail(it, () => jira.getIssue(it.issueKey));
        if (back === 'ok') return 'ok';
        snap = back.v;
        if (!snap.links.some((l) => l.typeName === cfg.linkTypeName && l.direction === 'inward' && l.otherKey === parentKey)) return fail(it, LINK_DIRECTION);
      }
      await store.updateItem(jobId, it.issueKey, { step: 'LINKED', unknownOp: null, unknownAtMs: null, updatedMs: now() });
      it = { ...it, step: 'LINKED' };
      step = 'LINKED';
    }

    if (step === 'LINKED') {
      const c = await readOrFail(it, () => jira.listComments(it.issueKey));
      if (c === 'ok') return 'ok';
      let commentId = c.v.find((x) => hasRef(x.text, jobId))?.id ?? null;
      if (!commentId) {
        const body = withRef(chooseReply(snap.orgs.map((o) => o.id), variants, job!.replyCanonical), jobId);
        try {
          assertNoForeignTokens(body, boundary(it, snap, parentKey));
        } catch (e) {
          if (e instanceof BoundaryViolation) return fail(it, `BOUNDARY: ${e.message}`);
          throw e;
        }
        const w = await attempt(it, 'COMMENT', () => jira.postPublicComment(it.issueKey, body));
        if (w === 'held' || w === 'ok') return w;
        commentId = w.v;
      }
      await store.updateItem(jobId, it.issueKey, { step: 'REPLIED', commentId, unknownOp: null, unknownAtMs: null, updatedMs: now() });
      it = { ...it, step: 'REPLIED', commentId };
      step = 'REPLIED';
    }

    if (step === 'REPLIED') {
      let note: string | null = null;
      if (cfg.pendingTransition) {
        // An ambiguous transition stashed its target status id in postStatus: already there = it committed.
        const already = it.step === 'HELD_UNKNOWN' && it.postStatus !== null && snap.statusId === it.postStatus;
        if (!already) {
          const ts = await readOrFail(it, () => jira.getTransitions(it.issueKey));
          if (ts === 'ok') return 'ok';
          // D3: folding never closes a request. A "waiting" transition that lands in a done status is not taken.
          const t = ts.v.find((x) => x.name === cfg.pendingTransition && x.toStatusCategory !== 'done');
          if (!t) note = ts.v.some((x) => x.name === cfg.pendingTransition) ? 'TRANSITION_WOULD_CLOSE' : 'NO_TRANSITION';
          else if (snap.statusId !== t.toStatusId) {
            const w = await attempt(it, 'TRANSITION', () => jira.transition(it.issueKey, t.id, t.fields), { postStatus: t.toStatusId });
            if (w === 'held' || w === 'ok') return w;
            const again = await readOrFail(it, () => jira.getIssue(it.issueKey));
            if (again === 'ok') return 'ok';
            snap = again.v;
          }
        }
      }
      await store.updateItem(jobId, it.issueKey, {
        step: 'TRANSITIONED',
        postStatus: snap.statusId,
        postUpdatedMs: snap.updatedMs,
        skipReason: note,
        unknownOp: null,
        unknownAtMs: null,
        updatedMs: now(),
      });
      step = 'TRANSITIONED';
    }

    if (step === 'TRANSITIONED') {
      await writeMarker(it, 'child');
      await store.updateItem(jobId, it.issueKey, { step: 'DONE', updatedMs: now() });
    }
    return 'ok';
  }

  async function cascadeItem(it0: Item, parentKey: string): Promise<'ok' | 'held'> {
    let it = it0;
    if (it.step === 'HELD_UNKNOWN' && (it.unknownAtMs ?? 0) + UNKNOWN_SETTLE_MS > now()) return 'held';
    const r0 = await readOrFail(it, () => jira.getIssue(it.issueKey));
    if (r0 === 'ok') return 'ok';
    const snap = r0.v;
    let step = effectiveStep(it);

    if (step === 'PENDING') {
      if (!snap.links.some((l) => l.typeName === cfg.linkTypeName && l.direction === 'inward' && l.otherKey === parentKey)) return skip(it, 'NOT_LINKED');
      if (snap.statusCategory === 'done') return skip(it, 'ALREADY_CLOSED');
      if (snap.labels.includes(OPT_OUT_LABEL)) return skip(it, 'HELD');
      const since = it.postUpdatedMs ?? 0;
      // Reopened = a PERSON moved it (or wrote an agent note) after the fold. A bare status compare is not used: a
      // project automation that reacts to Floodgate's own reply (or to a customer's comment) changes the status too,
      // and the customer would never get the fix note.
      const ch = await readOrFail(it, () => jira.statusChanges(it.issueKey));
      if (ch === 'ok') return 'ok';
      if (ch.v.some((x) => x.atMs > since && x.authorType === 'atlassian')) return skip(it, 'REOPENED');
      const cm = await readOrFail(it, () => jira.listComments(it.issueKey));
      if (cm === 'ok') return 'ok';
      const after = cm.v.filter((x) => x.createdMs > since && !hasRef(x.text, jobId));
      if (after.some((x) => x.authorType === 'atlassian')) return skip(it, 'REOPENED');
      const customerReplied = after.some((x) => x.authorType === 'customer');
      await store.updateItem(jobId, it.issueKey, { step: 'LINKED', skipReason: customerReplied ? 'CUSTOMER_REPLIED' : null, updatedMs: now() });
      it = { ...it, step: 'LINKED', skipReason: customerReplied ? 'CUSTOMER_REPLIED' : null };
      step = 'LINKED';
    }

    if (step === 'LINKED') {
      const c = await readOrFail(it, () => jira.listComments(it.issueKey));
      if (c === 'ok') return 'ok';
      let commentId = c.v.find((x) => hasRef(x.text, jobId))?.id ?? null;
      if (!commentId) {
        const body = withRef(job!.replyCanonical, jobId);
        try {
          assertNoForeignTokens(body, boundary(it, snap, parentKey));
        } catch (e) {
          if (e instanceof BoundaryViolation) return fail(it, `BOUNDARY: ${e.message}`);
          throw e;
        }
        const w = await attempt(it, 'COMMENT', () => jira.postPublicComment(it.issueKey, body));
        if (w === 'held' || w === 'ok') return w;
        commentId = w.v;
      }
      await store.updateItem(jobId, it.issueKey, { step: 'REPLIED', commentId, unknownOp: null, unknownAtMs: null, updatedMs: now() });
      it = { ...it, step: 'REPLIED' };
      step = 'REPLIED';
    }

    if (step === 'REPLIED') {
      const note = it.skipReason;
      if (note !== 'CUSTOMER_REPLIED' && snap.statusCategory !== 'done') {
        const ts = await readOrFail(it, () => jira.getTransitions(it.issueKey));
        if (ts === 'ok') return 'ok';
        const t = pickDone(ts.v, cfg);
        // The fix note is posted; a request that cannot be resolved is a failure to repair (Retry), never "done".
        if (!t) return fail(it, 'NO_TRANSITION: no transition into a done status is available on this request');
        else {
          const w = await attempt(it, 'TRANSITION', () => jira.transition(it.issueKey, t.id, t.fields));
          if (w === 'held' || w === 'ok') return w;
        }
      }
      await store.updateItem(jobId, it.issueKey, { step: 'TRANSITIONED', skipReason: note, unknownOp: null, unknownAtMs: null, updatedMs: now() });
      step = 'TRANSITIONED';
    }

    if (step === 'TRANSITIONED') {
      await writeMarker(it, 'cascade');
      await store.updateItem(jobId, it.issueKey, { step: 'DONE', updatedMs: now() });
    }
    return 'ok';
  }
}

/** Done-category transitions that would tell a customer their request was refused, not fixed: never a fallback. */
const NOT_A_FIX = /cancel|declin|reject|won.?t|duplicate|obsolete|withdraw/i;

export function pickDone<T extends { id: string; name: string; toStatusCategory: string }>(ts: readonly T[], cfg: Pick<ProjectConfig, 'doneTransition'>): T | undefined {
  return (cfg.doneTransition ? ts.find((t) => t.name === cfg.doneTransition && t.toStatusCategory === 'done') : undefined) ?? ts.find((t) => t.toStatusCategory === 'done' && !NOT_A_FIX.test(t.name));
}

