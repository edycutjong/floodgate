/**
 * Approve (the only door to a customer-visible write) and the lead's controls on a running job: Pause, Resume,
 * Cancel remaining, Retry failed. Approve is subtract-only: it certifies the stored snapshot's fold set at sFold minus
 * the lead's exclusions, re-runs only the deterministic gate on current issue state, and never rescores.
 */
import { createHash, randomUUID } from 'node:crypto';
import { gateCheck } from '../core/gate';
import { keySetHash, subtract } from '../core/plan';
import { foreignTokens } from '../core/replies';
import { compareKeys } from '../core/scorer';
import type { JiraPort } from './ports';
import { foldFromSnapshot, toReq } from './preview';
import type { JobEvent } from './executor';
import type { Item, Job, Store } from '../store/types';

export class ApproveError extends Error {}

export interface ApproveInput {
  previewId: string;
  sFold: number;
  keySetHash: string;
  replyCanonical: string;
  variants?: Record<string, string>;
  excludedKeys?: string[];
  /** The PROPOSED job this approval came from (Rovo or a saved draft), if any. */
  proposalJobId?: string;
  accountId: string;
}

export interface ApproveDeps {
  store: Store;
  jira: JiraPort;
  now: () => number;
  push: (ev: JobEvent, delaySec: number) => Promise<void>;
}

export function fingerprint(keys: readonly string[], reply: string): string {
  return createHash('sha256')
    .update([...keys].sort(compareKeys).join('\n') + '\n--\n' + reply)
    .digest('hex');
}

export async function approveFold(deps: ApproveDeps, input: ApproveInput): Promise<{ jobId: string; total: number; dropped: { key: string; reason: string }[] }> {
  const { store, jira, now } = deps;
  if (!input.accountId) throw new ApproveError('Approve needs a signed-in person');
  const snap = await store.getPreview(input.previewId);
  if (!snap) throw new ApproveError('This preview no longer exists: open Review storm again');
  const storm = (await store.getStorm(snap.stormId))!;
  if (storm.phase === 'CLOSED' || storm.phase === 'DISMISSED') throw new ApproveError('This storm is closed: it is read-only');
  const cfg = (await store.getConfig(storm.projectId))!;
  const jobs = await store.jobsForStorm(storm.stormId);
  if (jobs.some((j) => j.kind === 'CASCADE' && j.approvedBy && j.status !== 'DISMISSED'))
    throw new ApproveError('A close is approved for this storm: requests that arrived after the fix are not folded');
  if (!(input.sFold >= cfg.sFoldFloor)) throw new ApproveError(`The threshold cannot go below the validated floor ${cfg.sFoldFloor.toFixed(2)}`);

  const fold = foldFromSnapshot(snap, input.sFold);
  const excluded = input.excludedKeys ?? [];
  const foldSet = new Set(fold);
  const notInFold = excluded.filter((k) => !foldSet.has(k));
  if (notInFold.length) throw new ApproveError(`Exclusions can only remove requests from the fold set (${notInFold.join(', ')} is not in it)`);
  const approved = subtract(fold, excluded);
  if (keySetHash(approved) !== input.keySetHash) throw new ApproveError('The fold set changed since you reviewed it: reload the preview');
  if (!approved.length) throw new ApproveError('Nothing to fold');

  const reply = input.replyCanonical.trim();
  if (!reply) throw new ApproveError('Write the reply customers will see');
  const rowBy = new Map(snap.rows.map((r) => [r.key, r]));
  const parties = snap.rows.map((r) => ({ key: r.key, orgIds: r.orgIds, orgNames: r.orgNames, reporterName: r.reporterName }));
  const leak = foreignTokens(reply, { self: { key: '', orgIds: [] }, others: parties });
  if (leak.length) throw new ApproveError('The canonical reply names a customer, organization or request: it goes to every organization, so keep it generic');
  const variants = input.variants ?? {};
  const orgIds = new Set(snap.rows.flatMap((r) => r.orgIds));
  for (const [org, body] of Object.entries(variants)) {
    if (!orgIds.has(org)) throw new ApproveError(`Unknown organization ${org} for a reply variant`);
    const own = snap.rows.find((r) => r.orgIds.includes(org));
    const name = own?.orgNames?.[own.orgIds.indexOf(org)];
    if (foreignTokens(body, { self: { key: '', orgIds: [org], orgNames: name ? [name] : [] }, others: parties }).length)
      throw new ApproveError(`The reply for organization ${name ?? org} names another customer or request`);
  }

  // Deterministic gate on CURRENT issue state (a request closed or linked since the preview drops out, never in).
  const dropped: { key: string; reason: string }[] = [];
  const live = new Map((await jira.getIssues(approved)).map((i) => [i.key, i]));
  const ledger = new Map((await store.ledger(storm.projectId, snap.t0Ms - 24 * 3600_000)).map((a) => [a.issueKey, a]));
  const claims = await store.claimedBy(approved);
  const gatePassed: string[] = [];
  for (const k of approved) {
    const i = live.get(k);
    if (!i) {
      dropped.push({ key: k, reason: 'no longer readable' });
      continue;
    }
    const code = gateCheck(toReq(i, ledger.get(k), claims[k], cfg.linkTypeName), { sigma: new Set(snap.serviceSet), t0: snap.t0Ms });
    if (code) dropped.push({ key: k, reason: code });
    else gatePassed.push(k);
  }

  const proposal = input.proposalJobId ? await store.getJob(input.proposalJobId) : null;
  if (proposal && proposal.kind !== 'FOLD') throw new ApproveError('That proposal is not a fold');
  const jobId = proposal && proposal.status === 'PROPOSED' && proposal.stormId === storm.stormId ? proposal.jobId : randomUUID();
  const won = await store.claim(jobId, gatePassed);
  for (const k of gatePassed) if (!won.includes(k)) dropped.push({ key: k, reason: 'already in another fold' });
  if (!won.length) throw new ApproveError('Every request in this set is already folded or no longer passes the gate');

  const fp = fingerprint(won, reply);
  // From here a throw (or a timeout) must not leave the claims behind: the keys would read "already in another fold"
  // on every later preview and could never be folded.
  try {
    if (proposal && jobId === proposal.jobId) {
      // Guarded: a second approver of the same proposal loses here, before it writes items, variants or refusals.
      if (!(await store.updateJob(jobId, { fingerprint: fp, replyCanonical: reply, nTotal: won.length, previewId: snap.previewId }, ['PROPOSED'])))
        throw new ApproveError('This proposal was already decided');
    } else {
      const j: Job = {
        jobId, stormId: storm.stormId, kind: 'FOLD', fingerprint: fp, status: 'PROPOSED', proposedBy: 'ui', approvedBy: null, approvedMs: null,
        replyCanonical: reply, heartbeatMs: null, pausedBy: null, startedMs: null, finishedMs: null, nTotal: won.length, nDone: 0, nSkipped: 0,
        nFailed: 0, resumeAtMs: null, previewId: snap.previewId, cascadeGuard: null,
      };
      if (!(await store.insertJob(j))) {
        // Same set + same reply already approved (a double click): return that job, write nothing new.
        const dup = jobs.find((x) => x.kind === 'FOLD' && x.fingerprint === fp);
        await store.unclaim(jobId, won);
        if (dup) return { jobId: dup.jobId, total: dup.nTotal, dropped };
        throw new ApproveError('Could not record the fold job');
      }
    }
    const items: Item[] = won.map((k) => ({
      jobId, issueKey: k, orgIds: rowBy.get(k)?.orgIds ?? [], step: 'PENDING', postStatus: null, postUpdatedMs: null, skipReason: null,
      attempts: 0, lastError: null, commentId: null, unknownOp: null, unknownAtMs: null, updatedMs: now(),
    }));
    await store.insertItems(items);
    if ((await store.items(jobId)).length !== won.length) throw new ApproveError('Fold items were not all recorded: approve again');
    // Re-read right before the variant write: once a rival's APPROVED lands, the executor may already be reading them.
    if ((await store.getJob(jobId))?.status !== 'PROPOSED') throw new ApproveError('This proposal was already decided');
    await store.saveVariants(jobId, variants);
    if (excluded.length)
      await store.saveRefusals(excluded.map((k) => ({ stormId: storm.stormId, issueKey: k, code: 'EXCLUDED' as const, detail: `Excluded by ${input.accountId}`, score: rowBy.get(k)?.score ?? null })));

    if (!(await store.updateJob(jobId, { status: 'APPROVED', approvedBy: input.accountId, approvedMs: now() }, ['PROPOSED'])))
      throw new ApproveError('This proposal was already decided');
  } catch (e) {
    // Two approvers of one proposal share its jobId (and its claims): the one that lost the APPROVED transition must
    // not release the winner's claims. Unclaim only while the job never got past PROPOSED.
    const j = await store.getJob(jobId);
    if (!j || j.status === 'PROPOSED') await store.unclaim(jobId, won);
    throw e;
  }
  for (const j of jobs)
    if (j.kind === 'FOLD' && j.status === 'PROPOSED' && j.jobId !== jobId && (await store.updateJob(j.jobId, { status: 'SUPERSEDED' }, ['PROPOSED'])))
      await store.unclaim(j.jobId, (await store.items(j.jobId)).map((i) => i.issueKey));
  await store.audit({ atMs: now(), actor: input.accountId, action: 'APPROVE_FOLD', stormId: storm.stormId, detail: `${won.length} requests, ${excluded.length} excluded, ${dropped.length} dropped by the gate` });
  await deps.push({ jobId }, 0);
  return { jobId, total: won.length, dropped };
}

export async function pauseJob(store: Store, jobId: string, accountId: string, nowMs: number): Promise<boolean> {
  const ok = await store.updateJob(jobId, { pausedBy: accountId }, ['APPROVED', 'RUNNING', 'PAUSED']);
  if (ok) await store.audit({ atMs: nowMs, actor: accountId, action: 'PAUSE', stormId: (await store.getJob(jobId))!.stormId, detail: jobId });
  return ok;
}

export async function resumeJob(deps: Pick<ApproveDeps, 'store' | 'push'>, jobId: string, accountId: string, nowMs: number): Promise<boolean> {
  const ok = await deps.store.updateJob(jobId, { pausedBy: null }, ['APPROVED', 'RUNNING', 'PAUSED']);
  if (ok) {
    await deps.store.audit({ atMs: nowMs, actor: accountId, action: 'RESUME', stormId: (await deps.store.getJob(jobId))!.stormId, detail: jobId });
    await deps.push({ jobId }, 0);
  }
  return ok;
}

/** Cancels items with nothing written yet and frees their claims; partly written items are finished, then the job ends. */
export async function cancelRemaining(deps: Pick<ApproveDeps, 'store' | 'push'>, jobId: string, accountId: string, nowMs: number): Promise<number> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || !['APPROVED', 'RUNNING', 'PAUSED'].includes(job.status)) return 0;
  const pending = (await store.items(jobId)).filter((i) => i.step === 'PENDING');
  for (const i of pending) await store.updateItem(jobId, i.issueKey, { step: 'CANCELLED', updatedMs: nowMs });
  await store.unclaim(jobId, pending.map((i) => i.issueKey));
  await store.updateJob(jobId, { pausedBy: null });
  await store.audit({ atMs: nowMs, actor: accountId, action: 'CANCEL_REMAINING', stormId: job.stormId, detail: `${pending.length} not written` });
  await deps.push({ jobId }, 0);
  return pending.length;
}

/** FAILED items go back to PENDING; every step re-checks before writing, so nothing is posted twice. */
export async function retryFailed(deps: Pick<ApproveDeps, 'store' | 'push'>, jobId: string, accountId: string, nowMs: number): Promise<number> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || !['PARTIAL', 'RUNNING', 'PAUSED', 'APPROVED'].includes(job.status)) return 0;
  const failed = (await store.items(jobId)).filter((i) => i.step === 'FAILED');
  for (const i of failed) await store.updateItem(jobId, i.issueKey, { step: 'PENDING', lastError: null, updatedMs: nowMs });
  if (job.status === 'PARTIAL') await store.updateJob(jobId, { status: 'APPROVED', finishedMs: null }, ['PARTIAL']);
  await store.audit({ atMs: nowMs, actor: accountId, action: 'RETRY_FAILED', stormId: job.stormId, detail: `${failed.length} items` });
  await deps.push({ jobId }, 0);
  return failed.length;
}
