/**
 * In-app demo seeder (the judge path): preflight → 3 organizations → 56 demo customers → identity probe → phase 1
 * (background) → the gap → phase 2 (the storm), then demo removal. Runs in the `seed-queue` consumer as a resumable
 * step machine: every step is idempotent, progress lives in `seed_progress` / `seed_item`, one worker holds the seed
 * lease, and a timeout, 429 or crash continues from the last completed write instead of starting over.
 *
 * The seeded requests reach Floodgate the same way real ones do (trigger + reconcile); the seeder never writes velocity.
 * A create whose response is lost (timeout/5xx) is never blindly re-sent: it waits ≥ 180 s, then looks for the row's
 * `fgseed-` label and adopts the issue if it exists.
 */
import { randomUUID } from 'node:crypto';
import seedA from '../../fixtures/storm-seed-a.json';
import { JiraError } from '../jira/client';
import { DEMO_LABEL, ORG_IDS, ORGS, PlanError, customerEmail, planSeed, plusAddress, type Fixture, type OrgId, type PlanRow, type SeedPlan } from '../core/seed-plan';
import type { IssueSnapshot, JiraPort } from './ports';
import { SEED_RUNNING, defaultConfig, type SeedItem, type SeedProgress, type SeedStep, type Store } from '../store/types';

export const FIXTURE = seedA as Fixture;
export const DEFAULT_COMPRESSION = 10;
export const SEED_LEASE_MS = 120_000;
export const UNKNOWN_WAIT_MS = 180_000;
/** Work per consumer invocation (the seeder function's timeout is 900 s). */
export const SEED_BUDGET_MS = 780_000;
export const LOOKBACK_MS = 20 * 60_000;
/** A wait this long in phase 1 / the gap is a safe handover point; the next invocation starts this early. */
export const HANDOVER_MIN_WAIT_MS = 60_000;
export const HANDOVER_LEAD_MS = 30_000;
const PARENT_TYPES = ['Problem', 'Incident', 'Task'];

/** The JSM administration calls the seeder needs (JiraClient implements them). */
export interface SeedPort {
  serviceDeskIdForProject(projectId: string): Promise<string | null>;
  requestTypes(serviceDeskId: string): Promise<{ id: string; name: string }[]>;
  requestTypeFields(serviceDeskId: string, requestTypeId: string): Promise<{ fieldId: string; required: boolean; validValues: string[]; schemaType: string }[]>;
  listIssueTypes(projectId: string): Promise<{ id: string; name: string; subtask: boolean }[]>;
  listLinkTypes(): Promise<{ id: string; name: string; inward: string; outward: string }[]>;
  listOrganizations(): Promise<{ id: string; name: string }[]>;
  createOrganization(name: string): Promise<string>;
  addOrganizationToServiceDesk(serviceDeskId: string, organizationId: string): Promise<void>;
  deleteOrganization(organizationId: string): Promise<void>;
  createCustomer(email: string, displayName: string): Promise<string>;
  addUsersToOrganization(organizationId: string, accountIds: readonly string[]): Promise<void>;
  addCustomersToServiceDesk(serviceDeskId: string, accountIds: readonly string[]): Promise<void>;
  raiseRequest(input: { serviceDeskId: string; requestTypeId: string; values: Record<string, unknown>; onBehalfOf: string }): Promise<string>;
  addLabels(issueKey: string, labels: readonly string[]): Promise<void>;
  deleteIssue(issueKey: string): Promise<void>;
}

export type SeedEvent = {
  kind: 'seed' | 'unseed';
  projectId: string;
  seedJobId: string;
};

export interface SeedDeps {
  store: Store;
  jira: JiraPort;
  jsm: SeedPort;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  push: (ev: SeedEvent, delaySec: number) => Promise<void>;
}

interface TypeInfo {
  id: string;
  fill: Record<string, unknown>;
  labels: boolean;
}
export interface SeedState {
  compression: number;
  portalEmail: string | null;
  serviceDeskId?: string;
  types?: Record<string, TypeInfo>;
  skippedTypes?: string[];
  parentIssueTypeId?: string;
  orgIds?: Partial<Record<OrgId, string>>;
  orgsLinked?: OrgId[];
  customers?: Partial<Record<OrgId, string[]>>;
  customersAdded?: OrgId[];
  probeKey?: string;
  earlierKey?: string;
  removed?: number;
  /** Organizations this seeder created (only these are deleted by Remove demo data; organizations are site-wide). */
  orgsCreated?: string[];
  removal?: { keys: string[]; storms: string[]; next: number };
  requestedBy: string;
}

/** A plain-language stop: shown on the progress plate with Retry. */
export class SeedStop extends Error {}
export class SeedConflict extends Error {}
class LeaseLost extends Error {}

export const tagFor = (jobId: string, rowId: string | number) => `fgseed-${jobId.slice(0, 8)}-${rowId}`;
const parseState = (p: SeedProgress) => JSON.parse(p.stateJson) as SeedState;
const parsePlan = (p: SeedProgress) => (p.planJson ? (JSON.parse(p.planJson) as SeedPlan) : null);

// ------------------------------------------------------------------ start / retry / remove (resolvers)

export async function startSeed(
  deps: SeedDeps,
  who: { projectId: string; projectKey: string; accountId: string },
  input: { compression?: unknown; portalEmail?: unknown },
): Promise<SeedProgress> {
  const compression = input.compression === undefined || input.compression === null ? DEFAULT_COMPRESSION : Number(input.compression);
  if (!Number.isInteger(compression) || compression < 1 || compression > 60) throw new SeedStop('Compression must be a whole number from 1 to 60');
  const portalEmail = typeof input.portalEmail === 'string' && input.portalEmail.trim() ? input.portalEmail.trim() : null;
  if (portalEmail && !plusAddress(portalEmail, 'x')) throw new SeedStop('The portal-check email must look like name@company.com');
  const cur = await deps.store.getSeed(who.projectId);
  if (cur && SEED_RUNNING.includes(cur.step)) throw new SeedConflict(cur.step === 'REMOVING' ? 'Demo data is being removed' : 'A demo storm is already being seeded');
  if (cur && cur.step === 'DONE') throw new SeedConflict('This project already has a demo storm. Remove demo data first, then seed again.');
  if (cur && cur.step === 'FAILED') throw new SeedConflict('The last demo seeding stopped. Retry it, or Remove demo data first.');
  const now = deps.now();
  const state: SeedState = { compression, portalEmail, requestedBy: who.accountId };
  const row: SeedProgress = {
    projectId: who.projectId,
    seedJobId: randomUUID(),
    step: 'PREFLIGHT',
    failedStep: null,
    doneCount: 0,
    total: 0,
    lastError: null,
    startedMs: now,
    clockStartMs: null,
    planJson: null,
    stateJson: JSON.stringify(state),
    leaseOwner: null,
    leaseUntilMs: 0,
    updatedMs: now,
  };
  await deps.store.putSeed(row);
  await deps.push({ kind: 'seed', projectId: who.projectId, seedJobId: row.seedJobId }, 0);
  return row;
}

export async function retrySeed(deps: SeedDeps, projectId: string): Promise<SeedProgress> {
  const cur = await deps.store.getSeed(projectId);
  if (!cur || cur.step !== 'FAILED' || !cur.failedStep) throw new SeedConflict('Nothing to retry');
  const next: SeedProgress = { ...cur, step: cur.failedStep, failedStep: null, lastError: null, updatedMs: deps.now() };
  await deps.store.putSeed(next);
  await deps.push({ kind: next.step === 'REMOVING' ? 'unseed' : 'seed', projectId, seedJobId: cur.seedJobId }, 0);
  return next;
}

export async function startRemoval(deps: SeedDeps, projectId: string, accountId: string): Promise<SeedProgress> {
  const cur = await deps.store.getSeed(projectId);
  if (cur && SEED_RUNNING.includes(cur.step) && cur.step !== 'REMOVING')
    throw new SeedConflict('Seeding is still running. Wait for it to finish (or fail), then remove the demo data.');
  if (cur && cur.step === 'REMOVING' && cur.leaseUntilMs > deps.now()) throw new SeedConflict('Demo data is already being removed');
  for (const s of await deps.store.listStorms(projectId, 200))
    if (s.isDemo)
      for (const j of await deps.store.jobsForStorm(s.stormId))
        if (['APPROVED', 'RUNNING', 'PAUSED'].includes(j.status)) throw new SeedConflict('A fold on the demo storm is still running. Let it finish or cancel it first.');
  const now = deps.now();
  const state: SeedState = cur ? { ...parseState(cur), requestedBy: accountId } : { compression: DEFAULT_COMPRESSION, portalEmail: null, requestedBy: accountId };
  const row: SeedProgress = cur
    ? { ...cur, step: 'REMOVING', failedStep: null, lastError: null, stateJson: JSON.stringify(state), updatedMs: now }
    : {
        projectId,
        seedJobId: randomUUID(),
        step: 'REMOVING',
        failedStep: null,
        doneCount: 0,
        total: 0,
        lastError: null,
        startedMs: now,
        clockStartMs: null,
        planJson: null,
        stateJson: JSON.stringify(state),
        leaseOwner: null,
        leaseUntilMs: 0,
        updatedMs: now,
      };
  await deps.store.putSeed(row);
  await deps.push({ kind: 'unseed', projectId, seedJobId: row.seedJobId }, 0);
  return row;
}

// ------------------------------------------------------------------ the worker

export type SeedOutcome = 'DONE' | 'REMOVED' | 'CONTINUE' | 'FAILED' | 'LEASED' | 'STALE';

export async function runSeed(deps: SeedDeps, ev: SeedEvent, owner: string = randomUUID()): Promise<{ outcome: SeedOutcome; step: SeedStep | null }> {
  const first = await deps.store.getSeed(ev.projectId);
  if (!first || first.seedJobId !== ev.seedJobId || !SEED_RUNNING.includes(first.step)) return { outcome: 'STALE', step: first?.step ?? null };
  if (!(await deps.store.claimSeed(ev.projectId, owner, deps.now(), SEED_LEASE_MS))) return { outcome: 'LEASED', step: first.step };
  const deadline = deps.now() + SEED_BUDGET_MS;
  let p = (await deps.store.getSeed(ev.projectId))!;
  // Every write re-asserts the lease first: putSeed replaces the whole row, so a worker that outlived its lease must
  // stop rather than overwrite the newer holder's progress.
  const save = async (patch: Partial<SeedProgress>, state?: SeedState) => {
    const now = deps.now();
    const releasing = patch.leaseOwner === null;
    if (!(await deps.store.claimSeed(ev.projectId, owner, now, SEED_LEASE_MS))) throw new LeaseLost();
    const lease = releasing ? { leaseOwner: null, leaseUntilMs: now } : { leaseOwner: owner, leaseUntilMs: Math.max(now + SEED_LEASE_MS, p.leaseUntilMs + 1) };
    p = { ...p, ...patch, ...(state ? { stateJson: JSON.stringify(state) } : {}), ...lease, updatedMs: now };
    await deps.store.putSeed(p);
  };
  try {
    for (;;) {
      if (!(await deps.store.claimSeed(ev.projectId, owner, deps.now(), SEED_LEASE_MS))) return { outcome: 'LEASED', step: p.step };
      p = (await deps.store.getSeed(ev.projectId))!;
      if (p.seedJobId !== ev.seedJobId) return { outcome: 'STALE', step: p.step };
      const state = parseState(p);
      const r = await stepOnce(deps, p, state, save);
      if (p.step === 'DONE' || p.step === 'REMOVED') {
        await save({ leaseOwner: null, leaseUntilMs: deps.now() });
        return { outcome: p.step === 'DONE' ? 'DONE' : 'REMOVED', step: p.step };
      }
      if (r === 'next') continue;
      const waitMs = Math.max(0, r.waitUntil - deps.now());
      // Hand over in a quiet wait (phase 1 or the gap) when this invocation cannot also cover the rest of the
      // arrivals, so phase 2 never straddles two invocations (a late delayed event would bunch the storm's shape).
      const plan = parsePlan(p);
      const endMs = plan && p.clockStartMs !== null ? p.clockStartMs + plan.durationSec * 1000 : 0;
      const early = (p.step === 'PHASE1' || p.step === 'GAP') && waitMs >= HANDOVER_MIN_WAIT_MS && endMs > deadline;
      if (early || deps.now() + waitMs > deadline) {
        await save({ leaseOwner: null, leaseUntilMs: deps.now() });
        await deps.push(ev, Math.max(1, Math.floor((waitMs - HANDOVER_LEAD_MS) / 1000)));
        return { outcome: 'CONTINUE', step: p.step };
      }
      // Hold the lease through the wait, so nobody else picks the job up while this worker sleeps on it.
      if (!(await deps.store.claimSeed(ev.projectId, owner, deps.now(), waitMs + SEED_LEASE_MS))) return { outcome: 'LEASED', step: p.step };
      p = (await deps.store.getSeed(ev.projectId))!;
      await deps.sleep(waitMs);
    }
  } catch (e) {
    if (e instanceof LeaseLost) return { outcome: 'LEASED', step: p.step };
    if (e instanceof JiraError && (e.outcome === 'RETRY' || e.outcome === 'UNKNOWN')) {
      // Every non-create write here is idempotent (find-or-create, add-to-set), so a retry re-runs the step.
      await save({ leaseOwner: null, leaseUntilMs: deps.now(), lastError: `Jira was busy (${e.status}); continuing shortly` });
      await deps.push(ev, Math.max(5, e.retryAfterSec ?? 30));
      return { outcome: 'CONTINUE', step: p.step };
    }
    const msg = e instanceof SeedStop || e instanceof PlanError ? e.message : e instanceof JiraError ? jiraWords(e) : `Unexpected error: ${String((e as Error)?.message ?? e)}`;
    await save({ step: 'FAILED', failedStep: p.step, lastError: msg, leaseOwner: null, leaseUntilMs: deps.now() });
    return { outcome: 'FAILED', step: 'FAILED' };
  }
}

/** A Jira refusal in plain words for the progress plate (no response body: it can echo customer data). */
export function jiraWords(e: JiraError): string {
  if (e.status === 401 || e.status === 403)
    return `Jira refused (${e.status}) on ${e.path.split('?')[0]}. Floodgate needs permission to manage customers and organizations in this service project: add the Floodgate app to the project's roles, then Retry.`;
  if (e.status === 404) return `Jira could not find ${e.path.split('?')[0]} (404). Check that this is a company-managed service project, then Retry.`;
  return `Jira refused the request (${e.status}) on ${e.path.split('?')[0]}. Retry, or Remove demo data and start again.`;
}

type StepResult = 'next' | { waitUntil: number };
type Save = (patch: Partial<SeedProgress>, state?: SeedState) => Promise<void>;

async function stepOnce(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  switch (p.step) {
    case 'PREFLIGHT':
      return preflight(deps, p, st, save);
    case 'ORGS':
      return orgs(deps, st, save);
    case 'CUSTOMERS':
      return customers(deps, p, st, save);
    case 'PROBE':
      return probe(deps, p, st, save);
    case 'PHASE1':
    case 'GAP':
    case 'PHASE2':
      return arrivals(deps, p, st, save);
    case 'REMOVING':
      return removal(deps, p, st, save);
    default:
      throw new SeedStop(`Nothing to do in step ${p.step}`);
  }
}

/**
 * Fill a required request-type field: selects take their first allowed value; free text, numbers and dates get a
 * labelled demo default; anything else (users, cascades, attachments) cannot be filled → null, the type is skipped.
 */
export function fillValue(f: { validValues: string[]; schemaType: string }, nowMs: number): unknown {
  if (f.validValues.length) return f.schemaType === 'array' ? [{ id: f.validValues[0] }] : { id: f.validValues[0] };
  if (f.schemaType === 'string') return 'Demo data (Floodgate)';
  if (f.schemaType === 'number') return 1;
  if (f.schemaType === 'date') return new Date(nowMs).toISOString().slice(0, 10);
  if (f.schemaType === 'datetime') return new Date(nowMs).toISOString();
  return null;
}

async function preflight(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  const sd = await deps.jsm.serviceDeskIdForProject(p.projectId);
  if (!sd) throw new SeedStop('This project is not a service project, so Floodgate cannot seed customer requests here.');
  const cfg = (await deps.store.getConfig(p.projectId)) ?? defaultConfig(p.projectId, '', deps.now());
  const links = await deps.jsm.listLinkTypes();
  if (!links.some((l) => l.name === cfg.linkTypeName))
    throw new SeedStop(`The "${cfg.linkTypeName}" link type is missing on this site. Create it from the checklist above (Jira admin), then Retry.`);
  const issueTypes = await deps.jsm.listIssueTypes(p.projectId);
  const parent = cfg.parentIssueTypeId
    ? issueTypes.find((t) => t.id === cfg.parentIssueTypeId)
    : PARENT_TYPES.map((n) => issueTypes.find((t) => t.name === n && !t.subtask)).find(Boolean);
  if (!parent) throw new SeedStop('This project has no Problem, Incident or Task issue type for the internal parent. Pick one in Settings, then Retry.');
  const types: Record<string, TypeInfo> = {};
  const skipped: string[] = [];
  for (const t of await deps.jsm.requestTypes(sd)) {
    const fields = await deps.jsm.requestTypeFields(sd, t.id);
    const fill: Record<string, unknown> = {};
    let ok = true;
    for (const f of fields) {
      if (!f.required || f.fieldId === 'summary' || f.fieldId === 'description') continue;
      const v = fillValue(f, deps.now());
      if (v === null) ok = false;
      else fill[f.fieldId] = v;
    }
    if (!fields.some((f) => f.fieldId === 'summary')) ok = false;
    if (ok && !(t.name in types)) types[t.name] = { id: t.id, fill, labels: fields.some((f) => f.fieldId === 'labels') };
    else skipped.push(t.name);
  }
  const names = Object.keys(types);
  if (names.length < 2)
    throw new SeedStop(
      `Floodgate's demo needs at least two request types in this project.${skipped.length ? ` Skipped: ${skipped.join(', ')} (required fields Floodgate cannot fill in).` : ''}`,
    );
  // The false-storm cap counts what is already on the site (last 20 min), plus the identity probe at the clock start.
  const now = deps.now();
  const byId = new Map(Object.entries(types).map(([n, t]) => [t.id, n]));
  const existing: Record<string, number[]> = {};
  for (const a of await deps.store.ledger(p.projectId, now - LOOKBACK_MS)) {
    const n = byId.get(a.serviceKey);
    if (n) (existing[n] ??= []).push((a.createdMs - now) / 1000);
  }
  const draft = planSeed({ fixture: FIXTURE, typeNames: names, compression: st.compression, existing, portalEmail: st.portalEmail });
  (existing[draft.mapping.general!] ??= []).push(0);
  const plan = planSeed({ fixture: FIXTURE, typeNames: names, compression: st.compression, existing, portalEmail: st.portalEmail });
  // Demo profile from here on (W ÷ c), and the parent issue type the fold will need.
  await deps.store.upsertConfig({ ...cfg, demoCompression: st.compression, parentIssueTypeId: cfg.parentIssueTypeId ?? parent.id, updatedAt: now });
  await save(
    { step: 'ORGS', planJson: JSON.stringify(plan), total: plan.rows.length, doneCount: 0 },
    { ...st, serviceDeskId: sd, types, skippedTypes: skipped, parentIssueTypeId: parent.id },
  );
  return 'next';
}

async function orgs(deps: SeedDeps, st: SeedState, save: Save): Promise<StepResult> {
  const known = new Map((await deps.jsm.listOrganizations()).map((o) => [o.name, o.id]));
  const orgIds = { ...(st.orgIds ?? {}) };
  const linked = new Set(st.orgsLinked ?? []);
  const created = [...(st.orgsCreated ?? [])];
  for (const org of ORG_IDS) {
    if (!orgIds[org]) {
      const existing = known.get(ORGS[org].name);
      orgIds[org] = existing ?? (await deps.jsm.createOrganization(ORGS[org].name));
      if (!existing) created.push(orgIds[org]!);
      await save({}, { ...st, orgIds, orgsLinked: [...linked], orgsCreated: created });
    }
    if (!linked.has(org)) {
      await deps.jsm.addOrganizationToServiceDesk(st.serviceDeskId!, orgIds[org]!);
      linked.add(org);
      await save({}, { ...st, orgIds, orgsLinked: [...linked], orgsCreated: created });
    }
  }
  await save({ step: 'CUSTOMERS' }, { ...st, orgIds, orgsLinked: [...linked], orgsCreated: created });
  return 'next';
}

async function customers(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  const plan = parsePlan(p)!;
  const all = { ...(st.customers ?? {}) } as Partial<Record<OrgId, string[]>>;
  const added = new Set(st.customersAdded ?? []);
  for (const org of ORG_IDS) {
    const list = [...(all[org] ?? [])];
    for (let i = list.length; i < ORGS[org].customers; i++) {
      list.push(await deps.jsm.createCustomer(customerEmail(org, i, plan.portal), `${ORGS[org].name} customer ${i + 1}`));
      all[org] = list;
      if (list.length % 6 === 0 || list.length === ORGS[org].customers) await save({}, { ...st, customers: all, customersAdded: [...added] });
    }
    if (!added.has(org)) {
      await deps.jsm.addUsersToOrganization(st.orgIds![org]!, list);
      await deps.jsm.addCustomersToServiceDesk(st.serviceDeskId!, list);
      added.add(org);
      await save({}, { ...st, customers: all, customersAdded: [...added] });
    }
  }
  await save({ step: 'PROBE' }, { ...st, customers: all, customersAdded: [...added] });
  return 'next';
}

/**
 * Create once. The item row is written as UNKNOWN *before* the POST, so even a killed worker leaves a marker; it turns
 * CREATED with the key after. An UNKNOWN row waits 180 s (Jira's outbound limit), then the issue is looked up by its
 * `fgseed-` label, else by `match` (summary + reporter, for request types whose labels are added after the create),
 * and adopted — never a blind second POST. `atMs = 0` marks a create Jira rejected outright (429/4xx): retry at once.
 */
async function createOnce(
  deps: SeedDeps,
  p: SeedProgress,
  rowId: string,
  create: () => Promise<string>,
  match?: (s: IssueSnapshot) => boolean,
): Promise<string | { waitUntil: number }> {
  const all = await deps.store.seedItems(p.seedJobId);
  const it = all.find((x) => x.rowId === rowId);
  if (it?.issueKey) return it.issueKey;
  if (it?.state === 'UNKNOWN') {
    if (deps.now() - it.atMs < UNKNOWN_WAIT_MS) return { waitUntil: it.atMs + UNKNOWN_WAIT_MS };
    if (it.atMs > 0) {
      const byLabel = (await deps.jira.findByLabel(p.projectId, tagFor(p.seedJobId, rowId)))[0];
      const byMatch = byLabel || !match ? undefined : (await deps.jira.searchIssues(p.projectId, it.atMs - 60_000)).find((x) => match(x) && !all.some((o) => o.issueKey === x.key))?.key;
      const found = byLabel ?? byMatch;
      if (found) {
        await deps.store.putSeedItem({ jobId: p.seedJobId, rowId, issueKey: found, state: 'CREATED', atMs: deps.now() });
        return found;
      }
    }
  }
  await deps.store.putSeedItem({ jobId: p.seedJobId, rowId, issueKey: null, state: 'UNKNOWN', atMs: deps.now() });
  let key: string;
  try {
    key = await create();
  } catch (e) {
    if (e instanceof JiraError && e.outcome === 'UNKNOWN') return { waitUntil: deps.now() + UNKNOWN_WAIT_MS };
    await deps.store.putSeedItem({ jobId: p.seedJobId, rowId, issueKey: null, state: 'UNKNOWN', atMs: 0 });
    throw e;
  }
  await deps.store.putSeedItem({ jobId: p.seedJobId, rowId, issueKey: key, state: 'CREATED', atMs: deps.now() });
  return key;
}

async function raise(deps: SeedDeps, p: SeedProgress, st: SeedState, rowId: string, typeName: string, onBehalfOf: string, summary: string, description: string) {
  const t = st.types![typeName]!;
  const labels = [DEMO_LABEL, tagFor(p.seedJobId, rowId)];
  const r = await createOnce(
    deps,
    p,
    rowId,
    () =>
      deps.jsm.raiseRequest({
        serviceDeskId: st.serviceDeskId!,
        requestTypeId: t.id,
        values: { summary, description, ...t.fill, ...(t.labels ? { labels } : {}) },
        onBehalfOf,
      }),
    (s) => s.summary === summary && s.reporter.accountId === onBehalfOf,
  );
  // Request types that do not expose the labels field get them after the create (an idempotent add, so a resumed
  // run repeats it safely); Remove demo data finds the issue by label.
  if (typeof r === 'string' && !t.labels) await deps.jsm.addLabels(r, labels);
  return r;
}

async function probe(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  const plan = parsePlan(p)!;
  const corvid = st.customers!.corvid!;
  const acct = corvid[corvid.length - 1]!;
  let probeKey = st.probeKey;
  if (!probeKey) {
    const r = await raise(deps, p, st, 'probe', plan.mapping.general!, acct, 'Floodgate identity probe', 'Seeder check: raised for a demo customer. Safe to delete (Remove demo data deletes it).');
    if (typeof r !== 'string') return r;
    probeKey = r;
    await save({}, { ...st, probeKey });
  }
  const snap = await deps.jira.getIssue(probeKey);
  if (snap.reporter.accountId !== acct)
    throw new SeedStop(
      "Floodgate's demo needs permission to raise requests on behalf of customers on this site: the probe request was not reported by the demo customer. Add the Floodgate app to the service project's roles, then Retry.",
    );
  let earlierKey = st.earlierKey;
  if (!earlierKey) {
    const cfg = await deps.store.getConfig(p.projectId);
    const r = await createOnce(deps, p, 'earlier', () =>
      deps.jira.createIssue({
        projectId: p.projectId,
        issueTypeId: cfg?.parentIssueTypeId ?? st.parentIssueTypeId!,
        summary: 'Earlier SSO problem (demo)',
        description: 'Internal demo issue created by the Floodgate seeder. Two demo requests are already linked to it, so Floodgate must refuse them as "already linked".',
        labels: [DEMO_LABEL, tagFor(p.seedJobId, 'earlier')],
      }),
    );
    if (typeof r !== 'string') return r;
    earlierKey = r;
  }
  await save({ step: 'PHASE1', clockStartMs: p.clockStartMs ?? deps.now() + 2_000 }, { ...st, probeKey, earlierKey });
  return 'next';
}

/** Make an already-linked / already-resolved decoy what the fixture says. Idempotent (a resumed run replays it). */
async function postSteps(deps: SeedDeps, p: SeedProgress, st: SeedState, row: PlanRow, key: string): Promise<void> {
  if (!row.linked && !row.done) return;
  const cfg = await deps.store.getConfig(p.projectId);
  const snap = await deps.jira.getIssue(key);
  if (row.linked && !snap.links.some((l) => l.otherKey === st.earlierKey)) await deps.jira.createLink(cfg?.linkTypeName ?? 'Problem/Incident', st.earlierKey!, key);
  if (row.done && snap.statusCategory !== 'done') {
    const t = (await deps.jira.getTransitions(key)).find((x) => x.toStatusCategory === 'done');
    if (!t) throw new SeedStop(`${key}: no transition to Done for the already-resolved demo request. Check the request type's workflow, then Retry.`);
    await deps.jira.transition(key, t.id);
  }
}

export function phaseOf(plan: SeedPlan, offsetSec: number): 'PHASE1' | 'GAP' | 'PHASE2' {
  if (offsetSec >= plan.phase2StartSec) return 'PHASE2';
  return offsetSec < plan.phase2StartSec - plan.windowSec ? 'PHASE1' : 'GAP';
}

async function arrivals(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  const plan = parsePlan(p)!;
  const clock = p.clockStartMs!;
  const items = new Map((await deps.store.seedItems(p.seedJobId)).map((i) => [i.rowId, i]));
  let posted = 0;
  let wake = Infinity;
  let step: SeedStep = 'PHASE2';
  let pending = false;
  for (const row of plan.rows) {
    const id = String(row.rowId);
    const it: SeedItem | undefined = items.get(id);
    if (it?.state === 'POSTED') {
      posted++;
      continue;
    }
    if (!pending) step = phaseOf(plan, row.offsetSec);
    pending = true;
    if (!it) {
      const due = clock + row.offsetSec * 1000;
      if (due > deps.now()) {
        wake = Math.min(wake, due);
        break;
      }
    }
    const acct = st.customers![row.org]![row.customer]!;
    const r = await raise(deps, p, st, id, row.type, acct, row.summary, row.description);
    if (typeof r !== 'string') {
      wake = Math.min(wake, r.waitUntil);
      continue;
    }
    await postSteps(deps, p, st, row, r);
    await deps.store.putSeedItem({ jobId: p.seedJobId, rowId: id, issueKey: r, state: 'POSTED', atMs: deps.now() });
    posted++;
    if (posted % 5 === 0) await save({ doneCount: posted, step });
  }
  if (posted === plan.rows.length) {
    await save({ doneCount: posted, step: 'DONE', lastError: null });
    return 'next';
  }
  await save({ doneCount: posted, step });
  return wake === Infinity ? 'next' : { waitUntil: wake };
}

/**
 * Remove demo data. Touches only what the seeder made: issues labelled `floodgate-demo` or in this job's item ledger,
 * the parents of storms whose every member is one of those (a real storm that happened while the demo profile was on
 * is left alone, even though it is stamped demo), and the organizations this job created. The key list is fixed on the
 * first pass and deletion resumes by index, so a timeout never re-deletes or forgets what it has done.
 */
async function removal(deps: SeedDeps, p: SeedProgress, st: SeedState, save: Save): Promise<StepResult> {
  let state = st;
  if (!state.removal) {
    const demo = new Set<string>(await deps.jira.findByLabel(p.projectId, DEMO_LABEL));
    for (const it of await deps.store.seedItems(p.seedJobId)) if (it.issueKey) demo.add(it.issueKey);
    const ledger = await deps.store.ledger(p.projectId, 0);
    const storms: string[] = [];
    const parents: string[] = [];
    for (const s of await deps.store.listStorms(p.projectId, 200)) {
      if (!s.isDemo) continue;
      const end = s.subsidedMs ?? deps.now();
      const members = new Set(ledger.filter((a) => a.serviceKey === s.serviceKey && a.createdMs >= s.t0Ms && a.createdMs <= end).map((a) => a.issueKey));
      for (const j of await deps.store.jobsForStorm(s.stormId)) for (const it of await deps.store.items(j.jobId)) members.add(it.issueKey);
      if (members.size === 0 || ![...members].every((k) => demo.has(k))) continue;
      storms.push(s.stormId);
      if (s.parentKey) parents.push(s.parentKey);
    }
    state = { ...state, removal: { keys: [...demo, ...parents.filter((k) => !demo.has(k))], storms, next: 0 } };
    await save({ doneCount: 0, total: state.removal!.keys.length }, state);
  }
  const r = state.removal!;
  for (let i = r.next; i < r.keys.length; i++) {
    await deps.jsm.deleteIssue(r.keys[i]!);
    r.next = i + 1;
    if (r.next % 10 === 0) await save({ doneCount: r.next }, { ...state, removed: r.next });
  }
  await deps.store.forgetArrivals(p.projectId, r.keys);
  for (const id of r.storms) {
    const s = await deps.store.getStorm(id);
    if (s && s.phase !== 'DISMISSED' && s.phase !== 'CLOSED') await deps.store.updateStorm(id, { phase: 'DISMISSED' });
  }
  const created = new Set(state.orgsCreated ?? []);
  for (const o of await deps.jsm.listOrganizations()) if (created.has(o.id)) await deps.jsm.deleteOrganization(o.id);
  const cfg = await deps.store.getConfig(p.projectId);
  if (cfg) await deps.store.upsertConfig({ ...cfg, demoCompression: null, updatedAt: deps.now() });
  await deps.store.audit({
    atMs: deps.now(),
    actor: state.requestedBy,
    action: 'DEMO_REMOVED',
    stormId: null,
    detail: `${r.keys.length} demo issues deleted, ${r.storms.length} demo storm(s) dismissed, ${created.size} demo organization(s) removed; demo customer accounts remain (Jira has no delete API)`,
  });
  await save({ step: 'REMOVED', doneCount: r.keys.length, total: r.keys.length }, { ...state, removed: r.keys.length, removal: undefined, orgsCreated: [], orgIds: {}, orgsLinked: [] });
  return 'next';
}

// ------------------------------------------------------------------ view for the progress plate

export interface SeedView {
  seedJobId: string;
  step: SeedStep;
  failedStep: SeedStep | null;
  lastError: string | null;
  startedMs: number;
  clockStartMs: number | null;
  setup: { orgs: number; orgsTotal: number; customers: number; customersTotal: number; probe: boolean };
  arrivals: { posted: number; total: number; phase1: number; gap: number; phase2: number; durationSec: number };
  mapping: Record<string, string> | null;
  skippedTypes: string[];
  dropped: number;
  portal: { acme: string; birchwood: string } | null;
  removed: number;
  compression: number;
}

export async function seedView(store: Store, projectId: string): Promise<SeedView | null> {
  const p = await store.getSeed(projectId);
  if (!p) return null;
  const st = parseState(p);
  const plan = parsePlan(p);
  const count = (ph: string) => plan?.rows.filter((r) => phaseOf(plan, r.offsetSec) === ph).length ?? 0;
  return {
    seedJobId: p.seedJobId,
    step: p.step,
    failedStep: p.failedStep,
    lastError: p.lastError,
    startedMs: p.startedMs,
    clockStartMs: p.clockStartMs,
    setup: {
      orgs: (st.orgsLinked ?? []).length,
      orgsTotal: ORG_IDS.length,
      customers: Object.values(st.customers ?? {}).reduce((a, l) => a + (l?.length ?? 0), 0),
      customersTotal: ORG_IDS.reduce((a, o) => a + ORGS[o].customers, 0),
      probe: Boolean(st.earlierKey),
    },
    arrivals: { posted: p.step === 'REMOVING' || p.step === 'REMOVED' ? 0 : p.doneCount, total: plan?.rows.length ?? 0, phase1: count('PHASE1'), gap: count('GAP'), phase2: count('PHASE2'), durationSec: plan?.durationSec ?? 0 },
    mapping: plan?.mapping ?? null,
    skippedTypes: st.skippedTypes ?? [],
    dropped: plan?.dropped.length ?? 0,
    portal: plan?.portal ?? null,
    removed: st.removed ?? 0,
    compression: st.compression,
  };
}
