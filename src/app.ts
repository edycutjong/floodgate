/**
 * The app layer: every resolver, trigger, consumer and schedule as a plain function over ports (Store, JiraPort,
 * queues, the viewer's permissions). `src/index.ts` only binds these to Forge; tests drive them with the in-memory
 * store and the fake Jira. Authorization is decided here, from Jira's answer about the viewer — never from inputs.
 */
import { randomUUID } from 'node:crypto';
import type { JiraPort, IssueSnapshot } from './flow/ports';
import type { JobEvent } from './flow/executor';
import { runJob, type RunResult } from './flow/executor';
import { evaluateService, stormConfigOf } from './flow/detect';
import { computePreview, foldFromSnapshot, type PreviewResult } from './flow/preview';
import { approveFold, cancelRemaining, pauseJob, resumeJob, retryFailed, type ApproveInput } from './flow/approve';
import { dismissCascade, dismissStorm, onParentUpdated, resolveIncident } from './flow/cascade';
import { draftReplyFacts, explainRefusalText, proposalFor, proposalTime, proposeFold, weakestFoldsText, type ProposalView } from './flow/agent';
import { getHistory, getReport } from './flow/report';
import { threshold } from './core/storm';
import { runSeed, retrySeed, seedView, startRemoval, startSeed, type SeedEvent as SeederEvent, type SeedPort } from './flow/seeder';
import { createLinkType, runOnboardingChecks } from './flow/onboarding';
import { defaultConfig, TERMINAL_JOB, type Job, type ProjectConfig, type Store, type Storm } from './store/types';

export const AGENT_PERMS = ['LINK_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES'] as const;
/** `ADMINISTER` is Jira's global admin permission (creating a link type changes the whole site). */
export type Permission = 'BROWSE_PROJECTS' | 'ADMINISTER_PROJECTS' | 'ADMINISTER' | (typeof AGENT_PERMS)[number];
export const RECONCILE_EVERY_MS = 15_000;
export const RECONCILE_HOLD_MS = 60_000;
export const RECONCILE_LOOKBACK_MS = 20 * 60_000;
/** A RUNNING job whose heartbeat is older than this is revived by the janitor (the lease decides who writes). */
export const STALE_JOB_MS = 2 * 60_000;
/** An approval runs inside one resolver call (25 s); a PROPOSED approval row older than this was abandoned. */
export const STALE_APPROVAL_MS = 10 * 60_000;

export type SeedEvent = { kind: 'migrate' } | { kind: 'reconcile'; projectId: string } | SeederEvent;

export interface AppDeps {
  store: Store;
  /** As the app. Customer-visible writes happen only inside an approved job. */
  jira: JiraPort;
  now: () => number;
  pushFold: (ev: JobEvent, delaySec: number) => Promise<void>;
  pushSeed: (ev: SeedEvent, delaySec: number) => Promise<void>;
  /** JSM administration as the app (seeder, onboarding). */
  jsm?: SeedPort;
  /** Wall-clock waits inside the seeder (Forge: setTimeout; tests: advance the fake clock). */
  sleep?: (ms: number) => Promise<void>;
}

export interface Viewer {
  accountId: string;
  projectId: string;
  projectKey: string;
  /** Jira's answer for THIS viewer (GET mypermissions as the user). */
  permissions: (keys: readonly Permission[]) => Promise<Record<string, boolean>>;
}

export class Forbidden extends Error {}
export class NotFound extends Error {}

async function requirePerms(v: Viewer, keys: readonly Permission[]): Promise<void> {
  if (!v.accountId) throw new Forbidden('Sign in to use Floodgate');
  const got = await v.permissions(keys);
  const missing = keys.filter((k) => !got[k]);
  if (missing.length) throw new Forbidden(`You need ${missing.join(', ')} on ${v.projectKey}`);
}
const requireAgent = (v: Viewer) => requirePerms(v, AGENT_PERMS);

export async function configFor(store: Store, projectId: string, projectKey: string, nowMs: number): Promise<ProjectConfig> {
  const c = await store.getConfig(projectId);
  if (c) return c;
  const d = defaultConfig(projectId, projectKey, nowMs);
  await store.upsertConfig(d);
  return d;
}

/** A storm id from the client must belong to the viewer's project, or the viewer could act on another project. */
async function stormIn(store: Store, v: Viewer, stormId: unknown): Promise<Storm> {
  const s = typeof stormId === 'string' ? await store.getStorm(stormId) : null;
  if (!s || s.projectId !== v.projectId) throw new NotFound('No such storm in this project');
  return s;
}
async function jobIn(store: Store, v: Viewer, jobId: unknown): Promise<Job> {
  const j = typeof jobId === 'string' ? await store.getJob(jobId) : null;
  if (!j) throw new NotFound('No such job');
  await stormIn(store, v, j.stormId);
  return j;
}

// ------------------------------------------------------------------ ledger feed

export type IngestResult = 'RECORDED' | 'DUPLICATE' | 'NOT_A_REQUEST' | 'NOT_WATCHED';

/**
 * One issue → the ledger → the detector. Only portal requests count (an internal parent has no request type, so
 * Floodgate's own parents never feed velocity). Projects are watched once Floodgate has a config row for them.
 */
export async function ingest(deps: AppDeps, snap: IssueSnapshot, via: 'trigger' | 'reconcile'): Promise<IngestResult> {
  if (snap.serviceKey === null) return 'NOT_A_REQUEST';
  const cfg = await deps.store.getConfig(snap.projectId);
  if (!cfg) return 'NOT_WATCHED';
  const now = deps.now();
  const fresh = await deps.store.recordArrival(
    {
      issueId: snap.id ?? snap.key,
      issueKey: snap.key,
      projectId: snap.projectId,
      serviceKey: snap.serviceKey,
      createdMs: snap.createdMs || now,
      reporterId: snap.reporter.accountId,
      isCustomer: snap.reporter.accountType === 'customer',
      orgIds: snap.orgs.map((o) => o.id),
      via,
    },
    now,
  );
  if (!fresh) return 'DUPLICATE';
  await evaluateService(deps.store, cfg, snap.serviceKey, now, { isDemo: cfg.demoCompression !== null });
  return 'RECORDED';
}

/** Projects already known not to be service projects, per warm function instance (saves one read per issue). */
export interface CreatedEvent {
  issue?: { id?: string; key?: string; fields?: { project?: { id?: string; projectTypeKey?: string } } };
}

export async function onIssueCreated(deps: AppDeps, ev: CreatedEvent): Promise<IngestResult | 'SKIPPED'> {
  const key = ev.issue?.key;
  const projectId = ev.issue?.fields?.project?.id ? String(ev.issue.fields.project.id) : '';
  if (!key || !projectId) return 'SKIPPED';
  const type = ev.issue?.fields?.project?.projectTypeKey;
  if (type && type !== 'service_desk') return 'SKIPPED';
  // Filter on the config row first: no REST read for issues in projects Floodgate does not watch. (No warm cache of
  // "not watched": a project onboarded later must not stay skipped in a warm instance.)
  if (!(await deps.store.getConfig(projectId))) return 'NOT_WATCHED';
  // A direct read: search is eventually consistent and can miss an issue created a moment ago.
  let snap: IssueSnapshot;
  try {
    snap = await deps.jira.getIssue(key);
  } catch (e) {
    console.warn(`onIssueCreated: ${key} not readable as the app (${String(e).slice(0, 120)}), dropped (the reconcile pass will retry)`);
    return 'SKIPPED';
  }
  return ingest(deps, { ...snap, id: snap.id ?? ev.issue?.id }, 'trigger');
}

/** Reconcile: the last 20 minutes of the project by JQL, so a missed or late trigger never loses an arrival. */
export async function reconcile(deps: AppDeps, projectId: string): Promise<{ seen: number; recorded: number }> {
  const now = deps.now();
  const cfg = await deps.store.getConfig(projectId);
  if (!cfg) return { seen: 0, recorded: 0 };
  let recorded = 0;
  const rows = await deps.jira.searchIssues(projectId, now - RECONCILE_LOOKBACK_MS);
  for (const s of rows) if ((await ingest(deps, s, 'reconcile')) === 'RECORDED') recorded++;
  // Activity also moves without arrivals (SUBSIDED): re-evaluate every service with a live storm.
  for (const s of await deps.store.listStorms(projectId, 50))
    if (s.activity === 'ACTIVE' && s.phase !== 'DISMISSED' && s.phase !== 'CLOSED')
      await evaluateService(deps.store, cfg, s.serviceKey, deps.now(), { isDemo: s.isDemo });
  await deps.store.upsertConfig({ ...cfg, lastReconcileAt: deps.now(), reconcileInflightUntil: null, updatedAt: deps.now() });
  return { seen: rows.length, recorded };
}

// ------------------------------------------------------------------ queue page

/** Request-type names per project, cached per warm instance for 10 min: the gauges, the banner and the refusal stamps
 *  show the desk's own names ("Login & SSO"), not ids. Never fails the caller: on any error the page shows the ids. */
const NAMES_TTL_MS = 10 * 60_000;
const typeNames = new Map<string, { atMs: number; names: Record<string, string> }>();
export async function serviceNames(deps: AppDeps, projectId: string): Promise<Record<string, string>> {
  const hit = typeNames.get(projectId);
  if (hit && Math.abs(deps.now() - hit.atMs) < NAMES_TTL_MS) return hit.names;
  if (!deps.jsm) return hit?.names ?? {};
  try {
    const sd = await deps.jsm.serviceDeskIdForProject(projectId);
    const names: Record<string, string> = {};
    for (const t of sd ? await deps.jsm.requestTypes(sd) : []) names[t.id] = t.name;
    typeNames.set(projectId, { atMs: deps.now(), names });
    return names;
  } catch {
    return hit?.names ?? {};
  }
}

export interface Gauge {
  serviceKey: string;
  count: number;
  threshold: number;
}

export async function getState(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  const now = deps.now();
  const cfg = await configFor(deps.store, v.projectId, v.projectKey, now);
  const sc = stormConfigOf(cfg);
  const [vel, storms] = [await deps.store.velocities(v.projectId, now - sc.windowMs, now), await deps.store.listStorms(v.projectId, 20)];
  const live = storms.filter((s) => s.phase !== 'CLOSED' && s.phase !== 'DISMISSED');
  const gauges: Gauge[] = Object.entries(vel).map(([serviceKey, count]) => {
    const s = live.find((x) => x.serviceKey === serviceKey);
    return { serviceKey, count, threshold: s?.threshold ?? threshold(0, sc) };
  });
  const active = [];
  for (const s of live) {
    const jobs = await deps.store.jobsForStorm(s.stormId);
    // A job Floodgate parked shows WHY on the card (the latest JOB_BLOCKED reason), so the lead knows what to fix.
    const parked = jobs.some((j) => j.pausedBy === 'floodgate');
    const reasons = parked ? (await deps.store.auditFor(s.stormId)).filter((a) => a.action === 'JOB_BLOCKED') : [];
    const reason = reasons.length ? reasons[reasons.length - 1]!.detail : null;
    active.push({ storm: s, jobs: jobs.map((j) => ({ ...jobView(j), blockedReason: j.pausedBy === 'floodgate' ? reason : null })) });
  }
  // Reconcile-on-open: never inside this resolver (it must return fast); one claimant pushes the event.
  let reconciling = false;
  if ((cfg.lastReconcileAt === null || now - cfg.lastReconcileAt > RECONCILE_EVERY_MS) && (await deps.store.claimReconcile(v.projectId, now, RECONCILE_HOLD_MS))) {
    await deps.pushSeed({ kind: 'reconcile', projectId: v.projectId }, 0);
    reconciling = true;
  }
  const can = await v.permissions(AGENT_PERMS);
  return {
    project: { id: v.projectId, key: v.projectKey },
    windowMin: sc.windowMs / 60_000,
    demo: cfg.demoCompression !== null,
    gauges,
    active,
    canAct: AGENT_PERMS.every((k) => can[k]),
    lastReconcileAt: cfg.lastReconcileAt,
    reconciling,
    seed: await seedView(deps.store, v.projectId),
    serviceNames: await serviceNames(deps, v.projectId),
    at: now,
  };
}

export const jobView = (j: Job) => ({
  jobId: j.jobId,
  kind: j.kind,
  status: j.status,
  /** 'floodgate' = parked on a cause Floodgate cannot fix itself (reason in the storm history). */
  pausedBy: j.pausedBy,
  proposedBy: j.proposedBy,
  approvedBy: j.approvedBy,
  total: j.nTotal,
  done: j.nDone,
  skipped: j.nSkipped,
  failed: j.nFailed,
  reply: j.replyCanonical,
  startedMs: j.startedMs,
  finishedMs: j.finishedMs,
  terminal: TERMINAL_JOB.includes(j.status),
});

export async function getPreview(deps: AppDeps, v: Viewer, input: { stormId?: unknown; serviceSet?: unknown }): Promise<PreviewResult & { proposal: ProposalView | null }> {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  const storm = await stormIn(deps.store, v, input.stormId);
  const cfg = await configFor(deps.store, v.projectId, v.projectKey, deps.now());
  const extra = Array.isArray(input.serviceSet) ? input.serviceSet.filter((x): x is string => typeof x === 'string').slice(0, 20) : [];
  const names = await serviceNames(deps, v.projectId);
  const name = (id: string) => names[id] ?? `request type ${id}`;
  return { ...(await computePreview(deps, storm, cfg, extra, name)), proposal: await proposalFor(deps.store, storm.stormId) };
}

/** The lead's call on one Rovo-suggested exclusion (the UI toggles the row's Exclude to match). */
export async function decideSuggestion(deps: AppDeps, v: Viewer, input: { jobId?: unknown; issueKey?: unknown; accept?: unknown }) {
  await requireAgent(v);
  const j = await jobIn(deps.store, v, input.jobId);
  if (j.status !== 'PROPOSED' || j.proposedBy !== 'rovo') throw new NotFound('This proposal is no longer open');
  const key = typeof input.issueKey === 'string' ? input.issueKey : '';
  return { ok: await deps.store.decideSuggestion(j.jobId, key, input.accept === true ? 'ACCEPTED' : 'KEPT', v.accountId) };
}

/**
 * Rovo actions. The invoking user's own Jira permissions decide (never the action inputs); `accountId` is only a label
 * for the audit line (resolved from Jira's /myself as the user). Reads need Browse; a proposal needs the same
 * permissions as Approve, and still writes nothing to Jira.
 */
export async function agentAction(deps: AppDeps, v: Viewer, name: 'draft-replies' | 'list-weakest-folds' | 'explain-refusal' | 'propose-fold', input: Record<string, unknown>): Promise<string> {
  const ctx = { store: deps.store, now: deps.now };
  if (name === 'propose-fold') await requirePerms(v, AGENT_PERMS);
  else await requirePerms(v, ['BROWSE_PROJECTS']);
  const cfg = await configFor(deps.store, v.projectId, v.projectKey, deps.now());
  switch (name) {
    case 'draft-replies':
      return draftReplyFacts(ctx, v.projectId, input.stormId);
    case 'list-weakest-folds':
      return weakestFoldsText(ctx, v.projectId, input.stormId);
    case 'explain-refusal':
      return explainRefusalText(ctx, v.projectId, input.issueKey);
    case 'propose-fold':
      return proposeFold(ctx, cfg, { ...input, actor: v.accountId });
  }
}

export async function approve(deps: AppDeps, v: Viewer, input: Omit<ApproveInput, 'accountId'>) {
  await requireAgent(v);
  const snap = typeof input.previewId === 'string' ? await deps.store.getPreview(input.previewId) : null;
  if (!snap) throw new NotFound('This preview is gone. Review the storm again.');
  await stormIn(deps.store, v, snap.stormId);
  const r = await approveFold({ store: deps.store, jira: deps.jira, now: deps.now, push: deps.pushFold }, { ...input, accountId: v.accountId });
  // A Rovo proposal's undecided suggestions are decided by the Approve itself: excluded = accepted, otherwise kept.
  // Suggestions for keys outside this fold were never shown to the lead, so they stay PENDING (stale), not "kept".
  const pid = r.fromProposal;
  if (pid) {
    const inFold = new Set(foldFromSnapshot(snap, input.sFold));
    for (const s of await deps.store.suggestions(pid)) {
      const excluded = (input.excludedKeys ?? []).includes(s.issueKey);
      if (s.state === 'PENDING' && (excluded || inFold.has(s.issueKey))) await deps.store.decideSuggestion(pid, s.issueKey, excluded ? 'ACCEPTED' : 'KEPT', v.accountId);
      else if (s.state === 'ACCEPTED' && !excluded && inFold.has(s.issueKey)) await deps.store.decideSuggestion(pid, s.issueKey, 'KEPT', v.accountId);
    }
  }
  return r;
}

export async function jobControl(deps: AppDeps, v: Viewer, input: { jobId?: unknown; op?: unknown }) {
  await requireAgent(v);
  const j = await jobIn(deps.store, v, input.jobId);
  const d = { store: deps.store, push: deps.pushFold };
  switch (input.op) {
    case 'pause':
      return { ok: await pauseJob(deps.store, j.jobId, v.accountId, deps.now()) };
    case 'resume':
      return { ok: await resumeJob(d, j.jobId, v.accountId, deps.now()) };
    case 'cancel':
      return { cancelled: await cancelRemaining(d, j.jobId, v.accountId, deps.now()) };
    case 'retry':
      return { retried: await retryFailed(d, j.jobId, v.accountId, deps.now()) };
    default:
      throw new Error('op must be pause, resume, cancel or retry');
  }
}

/** The keeper's log: one line per request of a job, in key order, with its step and any skip reason or error. */
export async function jobLog(deps: AppDeps, v: Viewer, input: { jobId?: unknown }) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  const j = await jobIn(deps.store, v, input.jobId);
  const items = await deps.store.items(j.jobId);
  return {
    job: jobView(j),
    items: items.map((i) => ({ key: i.issueKey, step: i.step, skipReason: i.skipReason, error: i.lastError, attempts: i.attempts, atMs: i.updatedMs })),
  };
}

export async function resolve(deps: AppDeps, v: Viewer, input: { stormId?: unknown; fixNote?: unknown }) {
  await requireAgent(v);
  const s = await stormIn(deps.store, v, input.stormId);
  return resolveIncident({ store: deps.store, now: deps.now, push: deps.pushFold }, s.stormId, String(input.fixNote ?? ''), v.accountId);
}

export async function dismiss(deps: AppDeps, v: Viewer, input: { stormId?: unknown; what?: unknown }) {
  await requireAgent(v);
  const s = await stormIn(deps.store, v, input.stormId);
  if (input.what === 'cascade') return { ok: await dismissCascade(deps.store, s.stormId, v.accountId, deps.now()) };
  if (input.what === 'storm') {
    await dismissStorm(deps.store, s.stormId, v.accountId, deps.now());
    return { ok: true };
  }
  throw new Error('what must be cascade or storm');
}

export async function report(deps: AppDeps, v: Viewer, input: { stormId?: unknown }) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  if (input.stormId === undefined) return { history: await getHistory(deps.store, v.projectId) };
  const s = await stormIn(deps.store, v, input.stormId);
  const cfg = await configFor(deps.store, v.projectId, v.projectKey, deps.now());
  return { report: await getReport(deps.store, cfg, s.stormId) };
}

export async function explainRefusal(deps: AppDeps, v: Viewer, input: { issueKey?: unknown }) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  const key = typeof input.issueKey === 'string' && /^[A-Z][A-Z0-9_]*-\d+$/.test(input.issueKey) ? input.issueKey : null;
  if (!key) throw new Error('issueKey must look like SUP-123');
  const r = await deps.store.refusal(key);
  if (!r) return { issueKey: key, refusal: null };
  await stormIn(deps.store, v, r.stormId);
  return { issueKey: key, refusal: r };
}

// ------------------------------------------------------------------ settings

export const EDITABLE = ['windowMin', 'kMult', 'nMin', 'sFold', 'minutesPerRequest', 'linkTypeName', 'pendingTransition', 'doneTransition', 'parentIssueTypeId', 'demoCompression'] as const;

export function validateSettings(cur: ProjectConfig, patch: Record<string, unknown>): ProjectConfig {
  const next = { ...cur } as ProjectConfig & Record<string, unknown>;
  for (const k of EDITABLE) if (k in patch) (next as Record<string, unknown>)[k] = patch[k];
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (!num(next.windowMin) || next.windowMin < 1 || next.windowMin > 240) throw new Error('Window must be 1–240 minutes');
  if (!num(next.kMult) || next.kMult < 2) throw new Error('k must be at least 2');
  if (!num(next.nMin) || next.nMin < 5) throw new Error('N_min must be at least 5');
  if (!num(next.sFold) || next.sFold < cur.sFoldFloor || next.sFold > 1) throw new Error(`Fold threshold must be between ${cur.sFoldFloor} and 1`);
  if (!num(next.minutesPerRequest) || next.minutesPerRequest <= 0 || next.minutesPerRequest > 240) throw new Error('Minutes per request must be 1–240');
  if (typeof next.linkTypeName !== 'string' || !next.linkTypeName.trim()) throw new Error('Pick a link type');
  if (next.demoCompression !== null && (!num(next.demoCompression) || (next.demoCompression as number) < 1 || (next.demoCompression as number) > 60)) throw new Error('Demo compression must be 1–60');
  for (const k of ['pendingTransition', 'doneTransition', 'parentIssueTypeId'] as const) if (next[k] !== null && typeof next[k] !== 'string') throw new Error(`${k} must be text or empty`);
  return next;
}

export async function getSettings(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  return configFor(deps.store, v.projectId, v.projectKey, deps.now());
}

export async function saveSettings(deps: AppDeps, v: Viewer, patch: Record<string, unknown>) {
  await requirePerms(v, ['ADMINISTER_PROJECTS']);
  const cur = await configFor(deps.store, v.projectId, v.projectKey, deps.now());
  const next = validateSettings(cur, patch ?? {});
  next.updatedAt = deps.now();
  await deps.store.upsertConfig(next);
  await deps.store.audit({ stormId: null, atMs: deps.now(), actor: v.accountId, action: 'SETTINGS', detail: JSON.stringify(Object.keys(patch ?? {})) });
  return next;
}

// ------------------------------------------------------------------ triggers, consumers, schedules

/** avi:jira:updated:issue — only a Floodgate parent matters; anything else costs one SQL read and no REST call. */
export async function onIssueUpdated(deps: AppDeps, ev: { issue?: { key?: string } }) {
  const key = ev.issue?.key;
  if (!key || !(await deps.store.stormByParent(key))) return 'NONE' as const;
  return onParentUpdated(deps, key);
}

export function runFoldJob(deps: AppDeps, jobId: string): Promise<RunResult> {
  return runJob({ store: deps.store, jira: deps.jira, now: deps.now, push: deps.pushFold, owner: randomUUID() }, jobId);
}

/** Every 5 minutes: revive approved jobs nobody is running (a lost event, a dead worker after its lease ran out). */
export async function janitor(deps: AppDeps): Promise<string[]> {
  const now = deps.now();
  const revived: string[] = [];
  // Backstop: a job that ended without approval (superseded, dismissed) never wrote anything; its claims are garbage.
  for (const id of await deps.store.orphanClaimJobs()) await deps.store.unclaimJob(id);
  // An approval killed mid-way (resolver timeout) never reached its own cleanup: retire its row, free its claims.
  // Claims first, then the status: the scan selects PROPOSED rows only, so a crash between the two must leave the row
  // PROPOSED (found again next time; unclaimJob is idempotent), never SUPERSEDED with its claims still held. Ten minutes
  // stale, the approval cannot still be running (a resolver lives 25 s).
  const retiredIn = new Set<string>();
  for (const j of await deps.store.staleApprovals(now - STALE_APPROVAL_MS)) {
    await deps.store.unclaimJob(j.jobId);
    retiredIn.add(j.stormId);
    if (await deps.store.updateJob(j.jobId, { status: 'SUPERSEDED', fingerprint: `void|${j.jobId}` }, ['PROPOSED']))
      await deps.store.audit({ atMs: now, actor: 'floodgate', action: 'APPROVAL_ABANDONED', stormId: j.stormId, detail: 'an approval that never finished was cleared; its requests can be folded again' });
  }
  // An approval killed right after it accepted a Rovo proposal left that proposal ACCEPTED with nothing behind it (the
  // attempt row does not name the proposal). In a storm where a dead approval was just cleared: a proposal no approved
  // fold has followed, and no approval is still in flight, is open again. Reopening only lets a lead approve it again.
  for (const stormId of retiredIn) {
    const jobs = await deps.store.jobsForStorm(stormId);
    if (jobs.some((j) => j.kind === 'FOLD' && j.proposedBy === 'ui' && j.status === 'PROPOSED')) continue;
    for (const p of jobs.filter((j) => j.kind === 'FOLD' && j.proposedBy === 'rovo' && j.status === 'ACCEPTED')) {
      const t = proposalTime(p.jobId) ?? 0;
      if (!jobs.some((j) => j.kind === 'FOLD' && j.approvedBy && (j.approvedMs ?? 0) >= t)) await deps.store.updateJob(p.jobId, { status: 'PROPOSED' }, ['ACCEPTED']);
    }
  }
  for (const j of await deps.store.liveJobs()) {
    // A lead's pause waits for the lead. An automatic pause (429 backoff) is revived once its resume time has passed,
    // in case its one delayed event was lost.
    if (j.pausedBy) continue;
    const waiting = j.resumeAtMs !== null && j.resumeAtMs > now;
    const stale = j.heartbeatMs === null ? (j.approvedMs ?? 0) < now - STALE_JOB_MS : j.heartbeatMs < now - STALE_JOB_MS;
    if (!waiting && stale) {
      await deps.pushFold({ jobId: j.jobId }, 0);
      revived.push(j.jobId);
    }
  }
  return revived;
}

// ------------------------------------------------------------------ S0: onboarding + the in-app demo seeder

function seedDeps(deps: AppDeps) {
  if (!deps.jsm) throw new Error('JSM port missing');
  return {
    store: deps.store,
    jira: deps.jira,
    jsm: deps.jsm,
    now: deps.now,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    push: (ev: SeederEvent, d: number) => deps.pushSeed(ev, d),
  };
}

export async function onboarding(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  const cfg = await configFor(deps.store, v.projectId, v.projectKey, deps.now());
  const got = await v.permissions([...AGENT_PERMS, 'ADMINISTER_PROJECTS', 'ADMINISTER']);
  const missing = AGENT_PERMS.filter((k) => !got[k]);
  const r = await runOnboardingChecks({ store: deps.store, jira: deps.jira, jsm: deps.jsm!, now: deps.now }, cfg, { agentOk: missing.length === 0, missing });
  return { ...r, canAdminProject: Boolean(got.ADMINISTER_PROJECTS), canAdminJira: Boolean(got.ADMINISTER), seed: await seedView(deps.store, v.projectId) };
}

export async function createLinkTypeFor(deps: AppDeps, v: Viewer, create: (name: string, inward: string, outward: string) => Promise<void>) {
  await requirePerms(v, ['ADMINISTER']);
  const r = await createLinkType(deps.jsm!, create);
  await deps.store.audit({ stormId: null, atMs: deps.now(), actor: v.accountId, action: 'LINK_TYPE', detail: r });
  return { result: r };
}

/** Seeding and removal change customer-facing data in the project: project admins only. */
export async function seedDemo(deps: AppDeps, v: Viewer, input: { compression?: unknown; portalEmail?: unknown }) {
  await requirePerms(v, ['ADMINISTER_PROJECTS']);
  await configFor(deps.store, v.projectId, v.projectKey, deps.now()); // watched from here on: seeded requests count
  const p = await startSeed(seedDeps(deps), { projectId: v.projectId, projectKey: v.projectKey, accountId: v.accountId }, input ?? {});
  await deps.store.audit({ stormId: null, atMs: deps.now(), actor: v.accountId, action: 'DEMO_SEED', detail: `seed ${p.seedJobId}` });
  return seedView(deps.store, v.projectId);
}
export async function seedStatus(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['BROWSE_PROJECTS']);
  return seedView(deps.store, v.projectId);
}
export async function seedRetry(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['ADMINISTER_PROJECTS']);
  await retrySeed(seedDeps(deps), v.projectId);
  return seedView(deps.store, v.projectId);
}
export async function removeDemo(deps: AppDeps, v: Viewer) {
  await requirePerms(v, ['ADMINISTER_PROJECTS']);
  await startRemoval(seedDeps(deps), v.projectId, v.accountId);
  return seedView(deps.store, v.projectId);
}
export function seedWork(deps: AppDeps, ev: SeederEvent) {
  return runSeed(seedDeps(deps), ev);
}

export const LEDGER_KEEP_DAYS = 30;
/**
 * Hourly: mark quiet storms SUBSIDED (activity moves without arrivals), then prune velocity buckets older than
 * `baseline_days + 1` and ledger rows older than 30 days (never younger than the baseline needs).
 */
export async function hourly(deps: AppDeps) {
  const now = deps.now();
  const configs = await deps.store.listConfigs();
  let evaluated = 0;
  for (const cfg of configs)
    for (const s of await deps.store.listStorms(cfg.projectId, 50))
      if (s.activity === 'ACTIVE' && s.phase !== 'DISMISSED' && s.phase !== 'CLOSED') {
        await evaluateService(deps.store, cfg, s.serviceKey, now, { isDemo: s.isDemo });
        evaluated++;
      }
  const days = Math.max(7, ...configs.map((c) => c.baselineDays));
  const pruned = await deps.store.prune(now - (days + 1) * 86_400_000, now - Math.max(LEDGER_KEEP_DAYS, days + 1) * 86_400_000);
  return { evaluated, ...pruned };
}
