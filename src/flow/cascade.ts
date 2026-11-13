/**
 * Cascade close (D6, with D1 kept): resolving the parent in Jira only PROPOSES the close — an internal note on the
 * parent and a banner on the queue page. Customers hear nothing until a lead approves the fix note (resolveIncident).
 * Also: dismiss a proposed close, dismiss a false-alarm storm.
 */
import { foreignTokens } from '../core/replies';
import { boundaryParties } from './preview';
import type { JiraPort } from './ports';
import type { JobEvent } from './executor';
import type { Job, Store } from '../store/types';

export class CascadeError extends Error {}

export const DEFAULT_FIX_NOTE =
  'The incident behind your request is fixed. Please try again; if anything still looks wrong, reply here and we will pick it up.';

function cascadeJob(stormId: string, fixNote: string, by: Job['proposedBy']): Job {
  return {
    jobId: `cascade-${stormId}`,
    stormId,
    kind: 'CASCADE',
    fingerprint: `cascade:${stormId}`,
    status: 'PROPOSED',
    proposedBy: by,
    approvedBy: null,
    approvedMs: null,
    replyCanonical: fixNote,
    heartbeatMs: null,
    pausedBy: null,
    startedMs: null,
    finishedMs: null,
    nTotal: 0,
    nDone: 0,
    nSkipped: 0,
    nFailed: 0,
    resumeAtMs: null,
    previewId: null,
    cascadeGuard: stormId,
  };
}

/** The preview behind the storm's latest approved fold (the set customers were told about). */
async function foldPreviewId(store: Store, stormId: string): Promise<string | null> {
  const folds = (await store.jobsForStorm(stormId)).filter((j) => j.kind === 'FOLD' && j.approvedMs !== null && j.previewId);
  folds.sort((a, b) => (b.approvedMs ?? 0) - (a.approvedMs ?? 0));
  return folds[0]?.previewId ?? null;
}

/** avi:jira:updated:issue on a Floodgate parent. Writes nothing a customer can see. */
export async function onParentUpdated(deps: { store: Store; jira: JiraPort; now: () => number }, issueKey: string): Promise<'NONE' | 'PROPOSED' | 'DISMISSED' | 'EXISTS'> {
  const { store, jira, now } = deps;
  const storm = await store.stormByParent(issueKey);
  if (!storm || storm.phase === 'CLOSED' || storm.phase === 'DISMISSED') return 'NONE';
  const parent = await jira.getIssue(issueKey);
  const existing = (await store.jobsForStorm(storm.stormId)).find((j) => j.kind === 'CASCADE');
  if (parent.statusCategory !== 'done') {
    if (existing?.status === 'PROPOSED') {
      await store.updateJob(existing.jobId, { status: 'DISMISSED' }, ['PROPOSED']);
      await store.audit({ atMs: now(), actor: 'floodgate', action: 'CASCADE_AUTO_DISMISSED', stormId: storm.stormId, detail: `${issueKey} reopened` });
      return 'DISMISSED';
    }
    return 'NONE';
  }
  if (existing?.status === 'DISMISSED') {
    // Reopened and resolved again: propose the close again (still only a proposal; the lead approves it).
    if (!(await store.updateJob(existing.jobId, { status: 'PROPOSED', approvedBy: null, approvedMs: null }, ['DISMISSED']))) return 'EXISTS';
    await store.audit({ atMs: now(), actor: 'floodgate', action: 'CASCADE_PROPOSED', stormId: storm.stormId, detail: `${issueKey} resolved again in Jira` });
    await agentNote(jira, issueKey, 'Floodgate: this incident is resolved again. Review the fix note and approve the close on the Floodgate queue page; customers hear nothing until then.');
    return 'PROPOSED';
  }
  if (existing) return 'EXISTS'; // a Resolve from the queue page already wrote the APPROVED job first
  if (!(await store.insertJob({ ...cascadeJob(storm.stormId, DEFAULT_FIX_NOTE, 'trigger'), previewId: await foldPreviewId(store, storm.stormId) }))) return 'EXISTS';
  await store.audit({ atMs: now(), actor: 'floodgate', action: 'CASCADE_PROPOSED', stormId: storm.stormId, detail: `${issueKey} resolved in Jira` });
  await agentNote(jira, issueKey, 'Floodgate: this incident is resolved. Review the fix note and approve the close on the Floodgate queue page; customers hear nothing until then.');
  return 'PROPOSED';
}

/**
 * The lead approves the close: the APPROVED CASCADE row (with the fix note) is written FIRST; the executor then
 * transitions the parent if it is still open, and closes the children (crash rule 3).
 */
export async function resolveIncident(
  deps: { store: Store; now: () => number; push: (ev: JobEvent, delaySec: number) => Promise<void> },
  stormId: string,
  fixNote: string,
  accountId: string,
): Promise<{ jobId: string }> {
  const { store, now } = deps;
  if (!accountId) throw new CascadeError('Approving a close needs a signed-in person');
  const storm = await store.getStorm(stormId);
  if (!storm) throw new CascadeError('Unknown storm');
  if (!storm.parentKey) throw new CascadeError('Fold the storm first: there is no parent to resolve');
  if (storm.phase === 'CLOSED' || storm.phase === 'DISMISSED') throw new CascadeError('This storm is closed');
  const note = fixNote.trim();
  if (!note) throw new CascadeError('Write the fix note customers will see');
  // Boundary check against the preview the lead APPROVED (pinned on the cascade job too), not whatever was computed last.
  const pinned = await foldPreviewId(store, stormId);
  // Every approved fold's preview (a close spans all folds); none at all = nothing to check against = refused.
  const parties = await boundaryParties(store, stormId, [pinned]);
  if (!parties.length) throw new CascadeError('There is no approved fold preview to check the fix note against');
  const projectKey = (await store.getConfig(storm.projectId))?.projectKey;
  if (foreignTokens(note, { self: { key: '', orgIds: [] }, others: parties, internalKeys: [storm.parentKey], projectKey }).length)
    throw new CascadeError('The fix note goes to every organization: keep customer, organization and issue names out of it');

  const existing = (await store.jobsForStorm(stormId)).find((j) => j.kind === 'CASCADE');
  let jobId: string;
  if (!existing) {
    const j = { ...cascadeJob(stormId, note, 'ui'), previewId: pinned, status: 'APPROVED' as const, approvedBy: accountId, approvedMs: now() };
    if (!(await store.insertJob(j))) throw new CascadeError('A close for this storm already exists: reload');
    jobId = j.jobId;
  } else if (existing.status === 'PROPOSED' || existing.status === 'DISMISSED') {
    if (!(await store.updateJob(existing.jobId, { status: 'APPROVED', replyCanonical: note, previewId: pinned ?? existing.previewId, approvedBy: accountId, approvedMs: now() }, ['PROPOSED', 'DISMISSED'])))
      throw new CascadeError('This close was already decided: reload');
    jobId = existing.jobId;
  } else {
    return { jobId: existing.jobId }; // already approved: idempotent
  }
  await store.updateStorm(stormId, { phase: 'CLOSING', fixNote: note });
  await store.audit({ atMs: now(), actor: accountId, action: 'APPROVE_CLOSE', stormId, detail: 'fix note approved' });
  await deps.push({ jobId }, 0);
  return { jobId };
}

export async function dismissCascade(store: Store, stormId: string, accountId: string, nowMs: number): Promise<boolean> {
  const c = (await store.jobsForStorm(stormId)).find((j) => j.kind === 'CASCADE' && j.status === 'PROPOSED');
  if (!c) return false;
  const ok = await store.updateJob(c.jobId, { status: 'DISMISSED' }, ['PROPOSED']);
  if (ok) await store.audit({ atMs: nowMs, actor: accountId, action: 'DISMISS_CLOSE', stormId, detail: 'folds stay allowed' });
  return ok;
}

/** A false alarm: allowed only before anything was folded. Its window stays out of future baselines. */
export async function dismissStorm(store: Store, stormId: string, accountId: string, nowMs: number): Promise<void> {
  const jobs = await store.jobsForStorm(stormId);
  if (jobs.some((j) => j.approvedBy)) throw new CascadeError('Requests were already folded in this storm: close it instead');
  await store.updateStorm(stormId, { phase: 'DISMISSED', activeKey: null, subsidedMs: nowMs });
  // An approval still in flight holds claims from its first step: free them, or its requests read "already in
  // another fold" in every later storm.
  for (const j of jobs) if (j.status === 'PROPOSED' && (await store.updateJob(j.jobId, { status: 'DISMISSED' }, ['PROPOSED']))) await store.unclaimJob(j.jobId);
  await store.audit({ atMs: nowMs, actor: accountId, action: 'DISMISS_STORM', stormId, detail: 'false alarm' });
}

/** The proposal is the job row (already written); the agent note on the parent is a courtesy. Its failure must not
 *  throw the trigger after the row exists (a redelivery would only find EXISTS and the note would never come). */
async function agentNote(jira: Pick<JiraPort, 'postInternalComment'>, issueKey: string, text: string): Promise<void> {
  try {
    await jira.postInternalComment(issueKey, text);
  } catch (e) {
    console.warn(`cascade: agent note on ${issueKey} not posted (${String(e).slice(0, 120)}); the queue page banner still shows the proposal`);
  }
}
