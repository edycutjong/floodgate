/**
 * Forge entry points. Every handler is thin: authorization + I/O here, all decisions in src/core (pure, tested offline).
 */
import Resolver from '@forge/resolver';
import { Queue } from '@forge/events';
import { isConsentError, JiraClient } from './jira/client';
import { forgeTransport } from './jira/forge-transport';
import { RestJiraPort } from './jira/port';
import { ensureSchema } from './sql/migrations';
import { SqlStore } from './store/sql';
import { forgeExec } from './store/forge-exec';
import { readSteps, recordStep, runSpike, SPIKE_LABEL } from './spike';
import { assertRequestInProject, isRequestKey, probeBelongsTo, spikeProbeId, triggerProbeId } from './spike-scope';
import * as app from './app';
import type { AppDeps, Permission, SeedEvent, Viewer } from './app';
import type { JobEvent } from './flow/executor';

const asApp = () => new JiraClient(forgeTransport('app'));
const asUser = () => new JiraClient(forgeTransport('user'));

/** The Diagnostics panel posts a public test comment: off unless `forge variables set FLOODGATE_DIAGNOSTICS on`. */
const diagnosticsOn = () => process.env.FLOODGATE_DIAGNOSTICS === 'on';

function deps(): AppDeps {
  const fold = new Queue({ key: 'fold-queue' });
  const seed = new Queue({ key: 'seed-queue' });
  return {
    store: new SqlStore(forgeExec),
    jira: new RestJiraPort(asApp()),
    now: Date.now,
    pushFold: async (ev: JobEvent, delaySec: number) => void (await fold.push({ body: { kind: 'fold', jobId: ev.jobId }, ...(delaySec > 0 ? { delayInSeconds: Math.min(900, Math.ceil(delaySec)) } : {}) })),
    pushSeed: async (ev: SeedEvent, delaySec: number) => void (await seed.push({ body: ev, ...(delaySec > 0 ? { delayInSeconds: Math.min(900, Math.ceil(delaySec)) } : {}) })),
    jsm: asApp(),
  };
}

interface ResolverContext {
  extension?: { project?: { id?: string; key?: string } };
  accountId?: string;
}

function projectOf(context: ResolverContext): { id: string; key: string } {
  const id = context.extension?.project?.id;
  const key = context.extension?.project?.key;
  if (!id || !key) throw new Error('Floodgate runs inside a service project queue page');
  return { id: String(id), key };
}

/** The viewer as Jira sees them: project from the host context, permissions asked of Jira as the user. */
function viewerOf(context: unknown): Viewer {
  const c = context as ResolverContext;
  const project = projectOf(c);
  return {
    accountId: c.accountId ?? '',
    projectId: project.id,
    projectKey: project.key,
    permissions: (keys: readonly Permission[]) => asUser().myPermissions(project.key, [...keys]),
  };
}

/** Never trust context or inputs for authorization: ask Jira about the invoking user. */
async function requirePermission(projectKey: string, permission: 'BROWSE_PROJECTS' | 'ADMINISTER_PROJECTS'): Promise<void> {
  const perms = await asUser().myPermissions(projectKey, [permission]);
  if (!perms[permission]) throw new Error(`Missing ${permission} on ${projectKey}`);
}

// ---------------------------------------------------------------- queue page resolver
const resolver = new Resolver();
type P = Record<string, unknown>;

/** A {string: string} payload field, validated at the boundary: anything else (a number, an array) is refused. */
function stringRecord(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('variants must be an object of organization id to reply text');
  const out: Record<string, string> = {};
  for (const [k, body] of Object.entries(v as Record<string, unknown>)) {
    if (typeof body !== 'string') throw new Error(`The reply variant for organization ${k} is not text`);
    out[k] = body;
  }
  return out;
}

/** Resolvers past the first page load start from a migrated schema too (a no-op once this instance has run it): a cold
 *  instance that lands on one of them first gets a working answer, not a raw SQL error. */
const define = (key: string, fn: Parameters<typeof resolver.define>[1]) =>
  resolver.define(key, async (req) => {
    await ensureSchema();
    return fn(req);
  });

resolver.define('getState', async ({ context }) => {
  await ensureSchema();
  return { ...(await app.getState(deps(), viewerOf(context))), diagnostics: diagnosticsOn() };
});
resolver.define('getPreview', async ({ payload, context }) => {
  await ensureSchema();
  return app.getPreview(deps(), viewerOf(context), payload as P);
});
define('approveFold', async ({ payload, context }) => {
  const x = payload as P;
  return app.approve(deps(), viewerOf(context), {
    previewId: String(x.previewId ?? ''),
    sFold: Number(x.sFold),
    keySetHash: String(x.keySetHash ?? ''),
    replyCanonical: String(x.replyCanonical ?? ''),
    variants: stringRecord(x.variants),
    excludedKeys: Array.isArray(x.excludedKeys) ? x.excludedKeys.map(String) : undefined,
    proposalJobId: typeof x.proposalJobId === 'string' ? x.proposalJobId : undefined,
  });
});
define('decideSuggestion', async ({ payload, context }) => app.decideSuggestion(deps(), viewerOf(context), payload as P));
define('jobControl', async ({ payload, context }) => app.jobControl(deps(), viewerOf(context), payload as P));
define('jobLog', async ({ payload, context }) => app.jobLog(deps(), viewerOf(context), payload as P));
define('resolveIncident', async ({ payload, context }) => app.resolve(deps(), viewerOf(context), payload as P));
define('dismiss', async ({ payload, context }) => app.dismiss(deps(), viewerOf(context), payload as P));
define('getReport', async ({ payload, context }) => app.report(deps(), viewerOf(context), (payload ?? {}) as P));
define('explainRefusal', async ({ payload, context }) => app.explainRefusal(deps(), viewerOf(context), payload as P));
resolver.define('getOnboarding', async ({ context }) => {
  await ensureSchema();
  return app.onboarding(deps(), viewerOf(context));
});
define('createLinkType', async ({ context }) => app.createLinkTypeFor(deps(), viewerOf(context), (n, i, o) => asUser().createLinkType(n, i, o)));
define('seedDemoStorm', async ({ payload, context }) => app.seedDemo(deps(), viewerOf(context), (payload ?? {}) as P));
define('getSeed', async ({ context }) => app.seedStatus(deps(), viewerOf(context)));
define('retrySeed', async ({ context }) => app.seedRetry(deps(), viewerOf(context)));
define('removeDemoData', async ({ context }) => app.removeDemo(deps(), viewerOf(context)));
define('getSettings', async ({ context }) => app.getSettings(deps(), viewerOf(context)));
define('saveSettings', async ({ payload, context }) => app.saveSettings(deps(), viewerOf(context), (payload ?? {}) as P));

resolver.define('runSpike', async ({ payload, context }) => {
  if (!diagnosticsOn()) throw new Error('Diagnostics are off on this install');
  const project = projectOf(context as ResolverContext);
  await requirePermission(project.key, 'ADMINISTER_PROJECTS');
  await ensureSchema();
  const { requestKey, doTransition } = payload as { requestKey: string; doTransition?: boolean };
  // Never trust inputs: the request must live in THIS project (as the viewer sees it), or the app would write to
  // another project's customer request.
  if (!isRequestKey(requestKey)) throw new Error('requestKey must look like SUP-123'); // before any REST call
  assertRequestInProject(requestKey, await asUser().getIssueProjectId(requestKey), project);
  const probeId = spikeProbeId(project.id);
  const steps = await runSpike(asApp(), { probeId, requestKey, projectId: project.id, doTransition: Boolean(doTransition) });
  return { probeId, steps };
});

resolver.define('getSpike', async ({ payload, context }) => {
  if (!diagnosticsOn()) throw new Error('Diagnostics are off on this install');
  const project = projectOf(context as ResolverContext);
  await requirePermission(project.key, 'ADMINISTER_PROJECTS');
  const probeId = String((payload as { probeId: string }).probeId ?? '');
  if (!probeBelongsTo(probeId, project.id)) throw new Error('probe belongs to another project');
  const steps = await readSteps(probeId);
  // The created-issue trigger records its row under the spike parent's key; show it beside the probe's own rows.
  const parentKey = /parent=([A-Z][A-Z0-9_]*-\d+)/.exec(steps.find((s) => s.step === 'jira-create-parent')?.detail ?? '')?.[1];
  if (parentKey) steps.push(...(await readSteps(triggerProbeId(project.id, parentKey))));
  return { steps };
});

export const handler = resolver.getDefinitions();

// ---------------------------------------------------------------- triggers
interface IssueEvent {
  issue?: { id?: string; key?: string; fields?: { project?: { id?: string; projectTypeKey?: string }; labels?: string[]; created?: string } };
  selfGenerated?: boolean;
}

/** avi:jira:created:issue — ledger feed. No ignoreSelf: app-created (seeded) requests must count. */
export async function onIssueCreated(event: IssueEvent): Promise<void> {
  const key = event.issue?.key;
  const projectId = event.issue?.fields?.project?.id ? String(event.issue.fields.project.id) : '';
  if (!key || !projectId) {
    console.warn('onIssueCreated: event without issue key/project, skipped');
    return;
  }
  await ensureSchema();
  if ((event.issue?.fields?.labels ?? []).includes(SPIKE_LABEL)) {
    if (!diagnosticsOn()) return;
    // Spike evidence: the trigger fired for an app-created issue, and how late.
    const createdMs = Date.parse(event.issue?.fields?.created ?? '') || Date.now();
    await recordStep(triggerProbeId(projectId, key), { step: 'trigger-created', ok: true, ms: Date.now() - createdMs, detail: `key=${key} selfGenerated=${String(event.selfGenerated)}` });
    return;
  }
  await app.onIssueCreated(deps(), event);
}

/** avi:jira:updated:issue (ignoreSelf) — a Floodgate parent resolved or reopened → PROPOSED / dismissed cascade. */
export async function onIssueUpdated(event: { issue?: { key?: string } }): Promise<void> {
  await ensureSchema();
  await app.onIssueUpdated(deps(), event);
}

/** avi:forge:installed:app — a hint only: schema migration runs async with retry (DDL is rate-limited). */
export async function onInstalled(): Promise<void> {
  await new Queue({ key: 'seed-queue' }).push({ body: { kind: 'migrate' } });
}

// ---------------------------------------------------------------- async consumers
const executorResolver = new Resolver();
executorResolver.define('fold-job', async ({ payload }) => {
  const body = payload as { kind?: string; jobId?: string; probeId?: string; pushedMs?: number };
  await ensureSchema();
  if (body.kind === 'spike' && body.probeId) {
    await recordStep(body.probeId, { step: 'async-consume', ok: true, ms: Date.now() - Number(body.pushedMs ?? Date.now()), detail: 'fold-queue event consumed' });
    return;
  }
  if (typeof body.jobId === 'string') {
    const r = await app.runFoldJob(deps(), body.jobId);
    console.info(`fold-job ${body.jobId}: ${r.outcome} (${r.processed} items)`);
  }
});
export const executor = executorResolver.getDefinitions();

const seederResolver = new Resolver();
seederResolver.define('seed-job', async ({ payload }) => {
  const body = payload as { kind?: string; projectId?: string; seedJobId?: string };
  if (body.kind === 'migrate') {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await ensureSchema();
        return;
      } catch (e) {
        if (attempt === 3) throw e;
        await new Promise((r) => setTimeout(r, 15_000 * (attempt + 1)));
      }
    }
  }
  if (body.kind === 'reconcile' && typeof body.projectId === 'string') {
    await ensureSchema();
    const r = await app.reconcile(deps(), body.projectId);
    console.info(`reconcile ${body.projectId}: ${r.seen} seen, ${r.recorded} new`);
  }
  if ((body.kind === 'seed' || body.kind === 'unseed') && typeof body.projectId === 'string' && typeof body.seedJobId === 'string') {
    await ensureSchema();
    const r = await app.seedWork(deps(), { kind: body.kind, projectId: body.projectId, seedJobId: body.seedJobId });
    console.info(`seed ${body.kind} ${body.projectId}: ${r.outcome} at ${r.step ?? '-'}`);
  }
});
export const seeder = seederResolver.getDefinitions();

// ---------------------------------------------------------------- Rovo action
interface ActionPayload {
  projectKey?: string;
  context?: { jira?: { projectKey?: string } };
}

/** The invoking user as Jira sees them (account id from /myself, used only to label the audit line). Action inputs never decide authorization (docs: "never rely on values passed as inputs"). */
async function actionViewer(payload: ActionPayload): Promise<Viewer | string> {
  const projectKey = payload.projectKey ?? payload.context?.jira?.projectKey;
  if (!projectKey || !/^[A-Z][A-Z0-9_]*$/.test(projectKey)) return 'Which service project? Give me its key, for example SUP.';
  let canBrowse: boolean;
  try {
    canBrowse = (await asUser().myPermissions(projectKey, ['BROWSE_PROJECTS'])).BROWSE_PROJECTS === true;
  } catch (e) {
    if (isConsentError(e)) throw e; // the platform turns this into the "Allow access" prompt
    return `I could not check your permissions on ${projectKey} just now (Jira did not answer). Try again in a moment.`;
  }
  if (!canBrowse) return `You need permission to browse ${projectKey} to use Floodgate there.`;
  await ensureSchema();
  const project = await asApp().getProject(projectKey);
  if (project.projectTypeKey !== 'service_desk') return `${projectKey} is not a service project.`;
  const accountId = await asUser().myAccountId().catch(() => '');
  if (!accountId) return 'I could not tell which Jira user is asking, so I will not act. Try again in a moment.';
  return { accountId, projectId: String(project.id), projectKey, permissions: async (keys) => asUser().myPermissions(projectKey, [...keys]) };
}

/** get-storm (GET): every live storm in a project, with its id, plus per-service velocity. Reads only. */
export async function getStormAction(payload: ActionPayload): Promise<string> {
  const viewer = await actionViewer(payload);
  if (typeof viewer === 'string') return viewer;
  // The real seed queue: getState may claim the reconcile slot, and a claim without its event would stall it.
  const st = await app.getState(deps(), viewer);
  const lines = st.gauges.map((g) => `request type ${g.serviceKey}: ${g.count} in the last ${st.windowMin} min (storm at ${g.threshold})`);
  for (const a of st.active)
    lines.push(`storm ${a.storm.stormId} on request type ${a.storm.serviceKey}: ${a.storm.phase.toLowerCase()}, ${a.storm.activity.toLowerCase()}, peak ${a.storm.peakV} vs threshold ${a.storm.threshold}`);
  return lines.length ? `Floodgate, ${viewer.projectKey}:\n${lines.join('\n')}` : `Floodgate, ${viewer.projectKey}: no requests in the last ${st.windowMin} minutes. No storm.`;
}

/** The four agent actions share one path: viewer from Jira, then the tested app-layer function. */
const agentFn = (name: Parameters<typeof app.agentAction>[2]) => async (payload: ActionPayload & Record<string, unknown>): Promise<string> => {
  const viewer = await actionViewer(payload);
  if (typeof viewer === 'string') return viewer;
  try {
    return await app.agentAction({ ...deps(), pushSeed: async () => {} }, viewer, name, payload);
  } catch (e) {
    if (e instanceof app.Forbidden) return `You do not have the Jira permissions this needs on ${viewer.projectKey}: ${e.message}`;
    throw e;
  }
};
export const draftRepliesAction = agentFn('draft-replies');
export const explainRefusalAction = agentFn('explain-refusal');
export const listWeakestFoldsAction = agentFn('list-weakest-folds');
export const proposeFoldAction = agentFn('propose-fold');

// ---------------------------------------------------------------- schedules
/** Every 5 minutes: revive approved jobs nobody is running. Reconcile runs on page open (getState). */
export async function janitor(): Promise<void> {
  await ensureSchema();
  const revived = await app.janitor(deps());
  if (revived.length) console.info(`janitor revived ${revived.length} job(s)`);
}
/** Hourly: storms that went quiet → SUBSIDED; prune old velocity buckets and ledger rows. */
export async function hourly(): Promise<void> {
  await ensureSchema();
  const r = await app.hourly(deps());
  console.info(`hourly: ${r.evaluated} storm(s) re-evaluated, pruned ${r.buckets} bucket(s) and ${r.ledger} ledger row(s)`);
}
