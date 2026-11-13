/**
 * Live spike: proves each core Forge/JSM call end-to-end on a real request, writing one spike_probe row per step
 * (ids and timings only, no customer text). Run from the queue page's Diagnostics panel by a project admin.
 * Steps that need a later delivery (async consumer, created-issue trigger) write their own rows when they fire.
 */
import { Queue } from '@forge/events';
import { sql } from '@forge/sql';
import type { UpdateQueryResponse } from '@forge/sql';
import { JiraClient, JiraError } from './jira/client';

export const SPIKE_LABEL = 'floodgate-spike';
const PARENT_TYPE_PREFERENCE = ['Problem', 'Incident', 'Task'];

export interface StepResult {
  step: string;
  ok: boolean;
  ms: number;
  detail: string;
}

export async function recordStep(probeId: string, s: StepResult): Promise<void> {
  await sql
    .prepare<UpdateQueryResponse>(
      `INSERT INTO spike_probe (probe_id, step, ok, ms, detail, at_ms) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE ok = VALUES(ok), ms = VALUES(ms), detail = VALUES(detail), at_ms = VALUES(at_ms)`,
    )
    .bindParams(probeId, s.step, s.ok, Math.round(s.ms), s.detail.slice(0, 1000), Date.now())
    .execute();
}

export async function readSteps(probeId: string): Promise<StepResult[]> {
  const r = await sql
    .prepare<{ step: string; ok: number | boolean; ms: number; detail: string }>(
      'SELECT step, ok, ms, detail FROM spike_probe WHERE probe_id = ? ORDER BY at_ms',
    )
    .bindParams(probeId)
    .execute();
  return r.rows.map((x) => ({ step: x.step, ok: Boolean(x.ok), ms: Number(x.ms), detail: x.detail }));
}

async function timed(steps: StepResult[], step: string, fn: () => Promise<string>): Promise<boolean> {
  const t = Date.now();
  try {
    const detail = await fn();
    steps.push({ step, ok: true, ms: Date.now() - t, detail });
    return true;
  } catch (e) {
    // Status and Jira's error keys only: an error body can echo field values (customer text).
    const keys = e instanceof JiraError && e.body && typeof e.body === 'object' ? Object.keys((e.body as { errors?: object }).errors ?? {}).join(',') : '';
    const detail = e instanceof JiraError ? `${e.outcome} ${e.status} ${e.path}${keys ? ` errors:${keys}` : ''}` : String(e).slice(0, 200);
    steps.push({ step, ok: false, ms: Date.now() - t, detail });
    return false;
  }
}

export async function runSpike(
  jira: JiraClient,
  input: { probeId: string; requestKey: string; projectId: string; doTransition: boolean },
): Promise<StepResult[]> {
  const steps: StepResult[] = [];
  const { probeId, requestKey, projectId } = input;
  let parentKey = '';
  let linkTypeName = 'Problem/Incident';

  await timed(steps, 'sql-write-read', async () => {
    await recordStep(probeId, { step: 'sql-write-read', ok: true, ms: 0, detail: 'write' });
    const back = await readSteps(probeId);
    return `rows read back: ${back.length}`;
  });
  await timed(steps, 'jsm-get-request', async () => {
    const r = await jira.getRequest(requestKey);
    if (!r) throw new Error('not a service-desk request');
    return `requestTypeId=${r.requestTypeId} serviceDeskId=${r.serviceDeskId} reporter=${r.reporterAccountId ? 'present' : 'missing'}`;
  });
  await timed(steps, 'jsm-participants', async () => `participants=${(await jira.getParticipants(requestKey)).length}`);
  await timed(steps, 'jira-organizations', async () => {
    const f = await jira.findFieldId('Organizations');
    if (!f) return 'Organizations field not found';
    return `field=${f} orgs=${(await jira.getOrganizationIds(requestKey, f)).length}`;
  });
  await timed(steps, 'jira-link-types', async () => {
    const types = await jira.listLinkTypes();
    const t = types.find((x) => x.name === 'Problem/Incident');
    if (!t) {
      linkTypeName = types.find((x) => /relat/i.test(x.name))?.name ?? types[0]?.name ?? '';
      return `Problem/Incident link type missing → fallback "${linkTypeName}" for the spike`;
    }
    return `Problem/Incident inward="${t.inward}" outward="${t.outward}"`;
  });
  await timed(steps, 'jira-create-parent', async () => {
    const types = await jira.listIssueTypes(projectId);
    const t = PARENT_TYPE_PREFERENCE.map((n) => types.find((x) => x.name === n && !x.subtask)).find(Boolean) ?? types.find((x) => !x.subtask);
    if (!t) throw new Error('no internal issue type (Problem, Incident or Task) for the parent');
    const r = await jira.createIssue({
      projectId,
      issueTypeId: t.id,
      summary: `Floodgate spike parent (${probeId})`,
      descriptionText: 'Internal test issue created by the Floodgate spike. Safe to delete.',
      labels: [SPIKE_LABEL],
    });
    parentKey = r.key;
    return `parent=${r.key} type=${t.name}`;
  });
  if (parentKey) {
    await timed(steps, 'jira-create-link', async () => {
      await jira.createIssueLink(linkTypeName, parentKey, requestKey);
      const links = await jira.getIssueLinks(requestKey);
      const l = links.find((x) => x.inwardIssue?.key === parentKey || x.outwardIssue?.key === parentKey);
      if (!l) throw new Error('link not found on read-back');
      // Item zero: freeze how the link reads from the REQUEST's side.
      const fromRequest = l.outwardIssue?.key === parentKey ? `request ${l.type.outward} parent` : `request ${l.type.inward} parent`;
      return `link id=${l.id}; reads: ${fromRequest}`;
    });
  }
  await timed(steps, 'jsm-public-comment', async () => {
    const c = await jira.addPublicComment(requestKey, `Floodgate spike test reply (${probeId}). Please ignore.`);
    return `comment id=${c.id} public=${c.public}`;
  });
  await timed(steps, 'jira-property', async () => {
    await jira.setProperty(requestKey, 'floodgate', { probeId, role: 'spike' });
    const v = await jira.getProperty<{ probeId: string }>(requestKey, 'floodgate');
    return `property read back=${v?.probeId === probeId}`;
  });
  await timed(steps, 'jira-transitions', async () => {
    const ts = await jira.getTransitions(requestKey);
    const list = ts.map((t) => `${t.name}→${t.toStatusCategory}${t.requiredFields.length ? `[req:${t.requiredFields.join('|')}]` : ''}`).join(', ');
    if (!input.doTransition) return `available: ${list} (not executed)`;
    const pending = ts.find((t) => t.toStatusCategory === 'indeterminate' && t.requiredFields.length === 0);
    if (!pending) return `available: ${list}; no in-progress transition without required fields`;
    await jira.transition(requestKey, pending.id);
    return `executed "${pending.name}"; available: ${list}`;
  });
  await timed(steps, 'async-push', async () => {
    const q = new Queue({ key: 'fold-queue' });
    const r = await q.push({ body: { kind: 'spike', probeId, pushedMs: Date.now() } });
    return `jobId=${r.jobId}`;
  });
  for (const s of steps) await recordStep(probeId, s);
  return steps;
}
