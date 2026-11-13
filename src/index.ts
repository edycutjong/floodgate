/**
 * Forge entry points. Every handler is thin: authorization + I/O here, all decisions in src/core (pure, tested offline).
 */
import Resolver from '@forge/resolver';
import { Queue } from '@forge/events';
import { JiraClient } from './jira/client';
import { forgeTransport } from './jira/forge-transport';
import { ensureSchema } from './sql/migrations';
import { recordArrival, velocities } from './ledger';
import { readSteps, recordStep, runSpike, SPIKE_LABEL } from './spike';
import { assertRequestInProject, isRequestKey, probeBelongsTo, spikeProbeId, triggerProbeId } from './spike-scope';
import { threshold } from './core/storm';
import { PRODUCTION_STORM } from './core/types';

const asApp = () => new JiraClient(forgeTransport('app'));
const asUser = () => new JiraClient(forgeTransport('user'));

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

/** Never trust context or inputs for authorization: ask Jira about the invoking user. */
async function requirePermission(projectKey: string, permission: 'BROWSE_PROJECTS' | 'ADMINISTER_PROJECTS'): Promise<void> {
  const perms = await asUser().myPermissions(projectKey, [permission]);
  if (!perms[permission]) throw new Error(`Missing ${permission} on ${projectKey}`);
}

// ---------------------------------------------------------------- queue page resolver
const resolver = new Resolver();

resolver.define('getState', async ({ context }) => {
  const project = projectOf(context as ResolverContext);
  await requirePermission(project.key, 'BROWSE_PROJECTS');
  await ensureSchema();
  const now = Date.now();
  const v = await velocities(project.id, now, PRODUCTION_STORM.windowMs);
  const thr = threshold(0, PRODUCTION_STORM);
  return {
    project,
    windowMin: PRODUCTION_STORM.windowMs / 60_000,
    services: Object.entries(v).map(([serviceKey, count]) => ({ serviceKey, count, threshold: thr })),
    at: now,
  };
});

resolver.define('runSpike', async ({ payload, context }) => {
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
  issue?: { id?: string; key?: string; fields?: { project?: { id?: string }; labels?: string[]; created?: string } };
  selfGenerated?: boolean;
}

/** avi:jira:created:issue — ledger feed. No ignoreSelf: app-created (seeded) requests must count. */
export async function onIssueCreated(event: IssueEvent): Promise<void> {
  const id = event.issue?.id;
  const key = event.issue?.key;
  const projectId = event.issue?.fields?.project?.id ? String(event.issue.fields.project.id) : '';
  if (!id || !key || !projectId) {
    console.warn('onIssueCreated: event without issue id/key/project, skipped');
    return;
  }
  await ensureSchema();
  const labels = event.issue?.fields?.labels ?? [];
  if (labels.includes(SPIKE_LABEL)) {
    // Spike evidence: the trigger fired for an app-created issue, and how late.
    const createdMs = Date.parse(event.issue?.fields?.created ?? '') || Date.now();
    await recordStep(triggerProbeId(projectId, key), {
      step: 'trigger-created',
      ok: true,
      ms: Date.now() - createdMs,
      detail: `key=${key} selfGenerated=${String(event.selfGenerated)}`,
    });
    return;
  }
  const req = await asApp().getRequest(key);
  if (!req) return; // not a service-desk request
  await recordArrival({
    issueId: id,
    issueKey: key,
    projectId,
    serviceKey: req.requestTypeId,
    createdMs: req.createdMs || Date.parse(event.issue?.fields?.created ?? '') || Date.now(),
    reporterId: req.reporterAccountId,
    isCustomer: true, // TODO: derive from the reporter's JSM customer status
    via: 'trigger',
  });
}

/** avi:jira:updated:issue (ignoreSelf) — cascade proposal when a Floodgate parent resolves (next). */
export async function onIssueUpdated(): Promise<void> {
  /* next: parent resolved → PROPOSED cascade; never posts to customers without a human */
}

/** avi:forge:installed:app — a hint only: schema migration runs async with retry (DDL is rate-limited). */
export async function onInstalled(): Promise<void> {
  await new Queue({ key: 'seed-queue' }).push({ body: { kind: 'migrate' } });
}

// ---------------------------------------------------------------- async consumers
const executorResolver = new Resolver();
executorResolver.define('fold-job', async ({ payload }) => {
  const body = payload as { kind?: string; probeId?: string; pushedMs?: number };
  if (body.kind === 'spike' && body.probeId) {
    await ensureSchema();
    await recordStep(body.probeId, {
      step: 'async-consume',
      ok: true,
      ms: Date.now() - Number(body.pushedMs ?? Date.now()),
      detail: 'fold-queue event consumed',
    });
  }
  // next: FOLD and CASCADE jobs (one chain per job under the storm writer lease).
});
export const executor = executorResolver.getDefinitions();

const seederResolver = new Resolver();
seederResolver.define('seed-job', async ({ payload }) => {
  const body = payload as { kind?: string };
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
  // next: demo seeding, demo removal, install backfill.
});
export const seeder = seederResolver.getDefinitions();

// ---------------------------------------------------------------- Rovo action
interface ActionPayload {
  projectKey?: string;
  context?: { jira?: { projectKey?: string } };
}

/** get-storm (GET): per-service velocity vs threshold for a project. Reads only. */
export async function getStormAction(payload: ActionPayload): Promise<string> {
  const projectKey = payload.projectKey ?? payload.context?.jira?.projectKey;
  if (!projectKey) return 'Which service project? Give me its key, for example SUP.';
  await requirePermission(projectKey, 'BROWSE_PROJECTS');
  await ensureSchema();
  const project = await asApp().getProject(projectKey);
  if (project.projectTypeKey !== 'service_desk') return `${projectKey} is not a service project.`;
  const v = await velocities(project.id, Date.now(), PRODUCTION_STORM.windowMs);
  const thr = threshold(0, PRODUCTION_STORM);
  const rows = Object.entries(v).map(([s, n]) => `request type ${s}: ${n} in the last 15 min (storm at ${thr})`);
  return rows.length ? `Floodgate, ${projectKey}:\n${rows.join('\n')}` : `Floodgate, ${projectKey}: no requests in the last 15 minutes. No storm.`;
}

// ---------------------------------------------------------------- schedules
export async function janitor(): Promise<void> {
  /* next: reconcile (JQL created >= -20m) + resume stale jobs */
}
export async function hourly(): Promise<void> {
  /* next: baselines, SUBSIDED, prune */
}
