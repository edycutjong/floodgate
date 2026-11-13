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
  /** The PROPOSED job this approval came from (a Rovo proposal), if any. It is marked ACCEPTED; the fold is a new job. */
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

export async function approveFold(deps: ApproveDeps, input: ApproveInput): Promise<{ jobId: string; total: number; dropped: { key: string; reason: string }[]; fromProposal: string | null }> {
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
  if (!cfg.parentIssueTypeId) throw new ApproveError('Finish the onboarding checks first: no issue type is chosen for the internal incident, so nothing could be linked');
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
  const leak = foreignTokens(reply, { self: { key: '', orgIds: [] }, others: parties, projectKey: cfg.projectKey });
  if (leak.length) throw new ApproveError('The canonical reply names a customer, organization or request: it goes to every organization, so keep it generic');
  const variants = input.variants ?? {};
  const orgIds = new Set(snap.rows.flatMap((r) => r.orgIds));
  for (const [org, body] of Object.entries(variants)) {
    if (!orgIds.has(org)) throw new ApproveError(`Unknown organization ${org} for a reply variant`);
    const own = snap.rows.find((r) => r.orgIds.includes(org));
    const name = own?.orgNames?.[own.orgIds.indexOf(org)];
    if (foreignTokens(body, { self: { key: '', orgIds: [org], orgNames: name ? [name] : [] }, others: parties, projectKey: cfg.projectKey }).length)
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
  if (proposal && (proposal.kind !== 'FOLD' || proposal.proposedBy !== 'rovo')) throw new ApproveError('That is not a Floodgate agent proposal');
  if (proposal && proposal.stormId !== storm.stormId) throw new ApproveError('That proposal belongs to another storm');
  // A proposal is a decision, never a running job: the first approver flips it PROPOSED -> ACCEPTED (compare-and-set)
  // before claiming anything, so a second approver of the same proposal loses here having written nothing. Every
  // approval then runs as its OWN job with its own claims, so no approver can release, or add items to, another's.
  const accepted = proposal ? proposal.jobId : null;
  // The job row is written BEFORE the proposal decision and before any claim, stamped with heartbeatMs = now: an
  // approval killed mid-way (a timeout never reaches the catch below) leaves a PROPOSED row the janitor finds and
  // clears, releasing its claims; a failed insert has decided nothing.
  const jobId = randomUUID();
  const j: Job = {
    jobId, stormId: storm.stormId, kind: 'FOLD', fingerprint: fingerprint([jobId], reply), status: 'PROPOSED', proposedBy: 'ui', approvedBy: null,
    approvedMs: null, replyCanonical: reply, heartbeatMs: now(), pausedBy: null, startedMs: null, finishedMs: null, nTotal: gatePassed.length, nDone: 0,
    nSkipped: 0, nFailed: 0, resumeAtMs: null, previewId: snap.previewId, cascadeGuard: null,
  };
  if (!(await store.insertJob(j))) throw new ApproveError('Could not record the fold job: approve again');
  if (accepted) {
    let decided = false;
    let threw = false;
    try {
      decided = await store.updateJob(accepted, { status: 'ACCEPTED' }, ['PROPOSED']);
    } catch (e) {
      threw = true;
      throw e;
    } finally {
      if (!decided) await store.updateJob(jobId, { status: 'SUPERSEDED', fingerprint: `void|${jobId}` }, ['PROPOSED']);
      // A CAS that threw may still have applied: give the proposal back. (A CAS that returned false means another
      // approver decided it; that decision is left alone.)
      if (threw) await store.updateJob(accepted, { status: 'PROPOSED' }, ['ACCEPTED']);
    }
    if (!decided) throw new ApproveError('This proposal was already decided or replaced: review the storm again');
  }
  let won: string[];
  try {
    // Exclusivity is the claim: a request belongs to one fold job (a double click's second claim wins nothing).
    won = await store.claim(jobId, gatePassed);
    for (const k of gatePassed) if (!won.includes(k)) dropped.push({ key: k, reason: 'already in another fold' });
    if (!won.length) throw new ApproveError('Every request in this set is already folded or no longer passes the gate');
    await store.updateJob(jobId, { fingerprint: fingerprint(won, `${jobId}|${reply}`), nTotal: won.length }, ['PROPOSED']);
    const items: Item[] = won.map((k) => ({
      jobId, issueKey: k, orgIds: rowBy.get(k)?.orgIds ?? [], step: 'PENDING', postStatus: null, postUpdatedMs: null, skipReason: null,
      attempts: 0, lastError: null, commentId: null, unknownOp: null, unknownAtMs: null, updatedMs: now(),
    }));
    await store.insertItems(items);
    if ((await store.items(jobId)).length !== won.length) throw new ApproveError('Fold items were not all recorded: approve again');
    await store.saveVariants(jobId, variants);
    if (excluded.length)
      await store.saveRefusals(excluded.map((k) => ({ stormId: storm.stormId, issueKey: k, code: 'EXCLUDED' as const, detail: `Excluded by ${input.accountId}`, score: rowBy.get(k)?.score ?? null })));

    // Guarded: a fold another lead approved meanwhile supersedes this one (below), and then this approval loses.
    if (!(await store.updateJob(jobId, { status: 'APPROVED', approvedBy: input.accountId, approvedMs: now() }, ['PROPOSED'])))
      throw new ApproveError('Another fold was approved for this storm meanwhile: review the storm again');
  } catch (e) {
    // A throw (or a caught timeout) must not leave this attempt behind: its claims would read "already in another
    // fold" on every later preview, and its fingerprint would block the same set. Only this job's own rows are touched.
    const j = await store.getJob(jobId);
    if (!j || !j.approvedBy) {
      await store.unclaim(jobId, gatePassed);
      if (j) await store.updateJob(jobId, { status: 'SUPERSEDED', fingerprint: `void|${jobId}` }, [j.status]);
      // The proposal is open again unless another fold was approved meanwhile (then it is stale, not open).
      if (accepted) await store.updateJob(accepted, { status: !j || j.status === 'PROPOSED' ? 'PROPOSED' : 'SUPERSEDED' }, ['ACCEPTED']);
    }
    throw e;
  }
  // Write, then read: a close approved while this approval waited on Jira has already passed the executor's "a cascade
  // waits for every live fold" check, so this fold would link requests nobody closes. Back out; the lead sees why.
  // (If the close is approved after this read, its executor sees this fold APPROVED and waits for it.)
  if ((await store.jobsForStorm(storm.stormId)).some((j) => j.kind === 'CASCADE' && j.approvedBy && j.status !== 'DISMISSED')) {
    if (await store.updateJob(jobId, { status: 'SUPERSEDED', fingerprint: `void|${jobId}` }, ['APPROVED'])) await store.unclaim(jobId, gatePassed);
    if (accepted) await store.updateJob(accepted, { status: 'SUPERSEDED' }, ['ACCEPTED']);
    throw new ApproveError('A close was approved for this storm meanwhile: requests that arrived after the fix are not folded');
  }
  // Older open Rovo proposals are stale now. Another lead's approval still in flight (proposedBy 'ui') is its own
  // decision: it is never superseded here (its claims decide the overlap; the janitor clears it if it was killed).
  for (const j of jobs)
    if (j.kind === 'FOLD' && j.status === 'PROPOSED' && j.proposedBy !== 'ui' && j.jobId !== jobId && (await store.updateJob(j.jobId, { status: 'SUPERSEDED' }, ['PROPOSED'])))
      await store.unclaimJob(j.jobId);
  await store.audit({ atMs: now(), actor: input.accountId, action: 'APPROVE_FOLD', stormId: storm.stormId, detail: `${won.length} requests, ${excluded.length} excluded, ${dropped.length} dropped by the gate${accepted ? `, from proposal ${accepted}` : ''}` });
  await deps.push({ jobId }, 0);
  return { jobId, total: won.length, dropped, fromProposal: accepted };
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

/** Cancels items with nothing written yet; partly written items are finished, then the job ends and frees the claims. */
export async function cancelRemaining(deps: Pick<ApproveDeps, 'store' | 'push'>, jobId: string, accountId: string, nowMs: number): Promise<number> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || !['APPROVED', 'RUNNING', 'PAUSED'].includes(job.status)) return 0;
  if (job.pausedBy === 'floodgate') {
    // Parked in its prelude (no parent yet, no Done transition, parent reopened or gone): no worker is running and
    // re-running the prelude would only park it again. End it here. A fold parks only before its parent exists, so none
    // of its rows was written; a close goes back to FOLDED so the lead can resolve again later.
    if (!(await store.updateJob(jobId, { status: 'DISMISSED', pausedBy: null, finishedMs: nowMs }, ['PAUSED']))) return 0;
    const rows = (await store.items(jobId)).filter((x) => x.step === 'PENDING' || x.step === 'HELD_UNKNOWN');
    for (const i of rows) await store.updateItemIf(jobId, i.issueKey, { step: 'CANCELLED', updatedMs: nowMs }, ['PENDING', 'HELD_UNKNOWN']);
    if (job.kind === 'FOLD') await store.unclaim(jobId, (await store.items(jobId)).filter((x) => ['PENDING', 'CANCELLED', 'SKIPPED'].includes(x.step)).map((x) => x.issueKey));
    else {
      const st = await store.getStorm(job.stormId);
      if (st?.phase === 'CLOSING') await store.updateStorm(job.stormId, { phase: 'FOLDED' });
    }
    await store.audit({ atMs: nowMs, actor: accountId, action: 'CANCEL_REMAINING', stormId: job.stormId, detail: `stopped job ended, ${rows.length} not written` });
    return rows.length;
  }
  // Only rows still PENDING flip (a row the worker just advanced is partly written and finishes). Claims are NOT
  // released here: a worker may be mid-write on a row it read as PENDING. The lease-holding worker releases the
  // CANCELLED rows itself when the job finalizes, so no other fold can claim a request this one is still writing.
  let n = 0;
  for (const i of (await store.items(jobId)).filter((x) => x.step === 'PENDING'))
    if (await store.updateItemIf(jobId, i.issueKey, { step: 'CANCELLED', updatedMs: nowMs }, ['PENDING'])) n++;
  await store.updateJob(jobId, { pausedBy: null });
  await store.audit({ atMs: nowMs, actor: accountId, action: 'CANCEL_REMAINING', stormId: job.stormId, detail: `${n} not written` });
  await deps.push({ jobId }, 0);
  return n;
}

/** FAILED items go back to PENDING; every step re-checks before writing, so nothing is posted twice. */
export async function retryFailed(deps: Pick<ApproveDeps, 'store' | 'push'>, jobId: string, accountId: string, nowMs: number): Promise<number> {
  const { store } = deps;
  const job = await store.getJob(jobId);
  if (!job || !['PARTIAL', 'RUNNING', 'PAUSED', 'APPROVED'].includes(job.status)) return 0;
  // After a close is approved, a fold reply would arrive after the fix note: the cascade already owns those requests.
  if (job.kind === 'FOLD' && (await store.jobsForStorm(job.stormId)).some((j) => j.kind === 'CASCADE' && j.approvedBy && j.status !== 'DISMISSED')) return 0;
  const failed = (await store.items(jobId)).filter((i) => i.step === 'FAILED');
  // A real retry: the transient-read budget and any ambiguous-write state start over.
  for (const i of failed) await store.updateItem(jobId, i.issueKey, { step: 'PENDING', lastError: null, attempts: 0, unknownOp: null, unknownAtMs: null, updatedMs: nowMs });
  if (job.status === 'PARTIAL') await store.updateJob(jobId, { status: 'APPROVED', finishedMs: null }, ['PARTIAL']);
  await store.audit({ atMs: nowMs, actor: accountId, action: 'RETRY_FAILED', stormId: job.stormId, detail: `${failed.length} items` });
  await deps.push({ jobId }, 0);
  return failed.length;
}
