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
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(requestKey ?? '')) throw new Error('requestKey must look like SUP-123');
  // Never trust inputs: the request must live in THIS project (as the viewer sees it), or the app would write to
  // another project's customer request.
  const issueProjectId = await asUser().getIssueProjectId(requestKey);
  if (issueProjectId !== project.id) throw new Error(`${requestKey} is not in ${project.key}`);
  const probeId = spikeProbeId(project.id);
  const steps = await runSpike(asApp(), { probeId, requestKey, projectId: project.id, doTransition: Boolean(doTransition) });
  return { probeId, steps };
});

resolver.define('getSpike', async ({ payload, context }) => {
  const project = projectOf(context as ResolverContext);
  await requirePermission(project.key, 'ADMINISTER_PROJECTS');
  const probeId = String((payload as { probeId: string }).probeId ?? '');
  if (!probeId.startsWith(spikeProbeId(project.id, ''))) throw new Error('probe belongs to another project');
  return { steps: await readSteps(probeId) };
});

export const handler = resolver.getDefinitions();

/** Probe ids carry the project id so getSpike can only read its own project's rows. */
export function spikeProbeId(projectId: string, suffix: string = String(Date.now())): string {
  return `spike-${projectId}-${suffix}`;
}

// ---------------------------------------------------------------- triggers
interface IssueEvent {
  issue?: { id?: string; key?: string; fields?: { project?: { id?: string }; labels?: string[]; created?: string } };
  selfGenerated?: boolean;
}

/** avi:jira:created:issue — ledger feed. No ignoreSelf: app-created (seeded) requests must count (V3). */
export async function onIssueCreated(event: IssueEvent): Promise<void> {
  const id = event.issue?.id;
  const key = event.issue?.key;
  if (!id || !key) return;
  await ensureSchema();
  const labels = event.issue?.fields?.labels ?? [];
  if (labels.includes(SPIKE_LABEL)) {
    // Spike evidence: the trigger fired for an app-created issue, and how late.
    const createdMs = Date.parse(event.issue?.fields?.created ?? '') || Date.now();
    await recordStep(`trigger-${key}`, {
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
    projectId: String(event.issue?.fields?.project?.id ?? ''),
    serviceKey: req.requestTypeId,
    createdMs: req.createdMs || Date.parse(event.issue?.fields?.created ?? '') || Date.now(),
    reporterId: req.reporterAccountId,
    isCustomer: true, // refined in P1b (customer vs agent reporter)
    via: 'trigger',
  });
}

/** avi:jira:updated:issue (ignoreSelf) — cascade proposal when a Floodgate parent resolves. P1b. */
export async function onIssueUpdated(): Promise<void> {
  /* P1b: parent resolved → PROPOSED cascade; never posts to customers without a human */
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
  // P1b: FOLD and CASCADE jobs (one chain per job under the storm writer lease).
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
  // P1b: demo seeding, demo removal, install backfill.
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
  /* P1b: reconcile (JQL created >= -20m) + resume stale jobs */
}
export async function hourly(): Promise<void> {
  /* P1b: baselines, SUBSIDED, prune */
}
