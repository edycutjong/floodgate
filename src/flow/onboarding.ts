/**
 * S0 first-run checklist: what a fresh judge site needs before the first storm, each with a plain-language fix.
 * Reads only, except that it fills unset config defaults it can determine (parent issue type, Organizations field).
 * `createLinkType` is the one fix Floodgate can apply itself (Jira admins only).
 */
import type { JiraPort } from './ports';
import type { ProjectConfig, Store } from '../store/types';
import type { SeedPort } from './seeder';

export type CheckId = 'service' | 'linkType' | 'parentType' | 'transitions' | 'permissions' | 'replyAuthor';
export interface Check {
  id: CheckId;
  ok: boolean | null; // null = cannot tell yet
  title: string;
  detail: string;
  fix: 'createLinkType' | 'settings' | 'projectRoles' | null;
}

const PARENT_TYPES = ['Problem', 'Incident', 'Task'];
export const LINK_TYPE = { name: 'Problem/Incident', inward: 'is caused by', outward: 'causes' };

export interface OnboardingDeps {
  store: Store;
  jira: JiraPort;
  jsm: Pick<SeedPort, 'serviceDeskIdForProject' | 'requestTypes' | 'listIssueTypes' | 'listLinkTypes'>;
  now: () => number;
}

export async function runOnboardingChecks(
  deps: OnboardingDeps,
  cfg: ProjectConfig,
  viewer: { agentOk: boolean; missing: string[] },
): Promise<{ checks: Check[]; ready: boolean; demoReady: boolean }> {
  const checks: Check[] = [];
  let next = cfg;

  const sd = await deps.jsm.serviceDeskIdForProject(cfg.projectId);
  const types = sd ? await deps.jsm.requestTypes(sd) : [];
  checks.push({
    id: 'service',
    ok: types.length >= 1,
    title: 'Service = request type',
    detail: !sd
      ? 'This is not a service project. Open Floodgate from a Jira Service Management project.'
      : types.length
        ? `Storms are watched per request type: ${types.map((t) => t.name).join(', ')}.${types.length < 2 ? ' The demo storm needs at least two request types.' : ''}`
        : 'This project has no portal request types yet.',
    fix: null,
  });

  const links = await deps.jsm.listLinkTypes();
  const hasLink = links.some((l) => l.name === cfg.linkTypeName);
  checks.push({
    id: 'linkType',
    ok: hasLink,
    title: `Link type "${cfg.linkTypeName}"`,
    detail: hasLink
      ? `Folded requests are linked to the parent with "${links.find((l) => l.name === cfg.linkTypeName)!.inward}".`
      : `Missing on this site. A Jira admin can create it here (inward "${LINK_TYPE.inward}", outward "${LINK_TYPE.outward}"), or pick another link type in Settings.`,
    fix: hasLink ? null : cfg.linkTypeName === LINK_TYPE.name ? 'createLinkType' : 'settings',
  });

  const issueTypes = await deps.jsm.listIssueTypes(cfg.projectId);
  const mapped = cfg.parentIssueTypeId ? issueTypes.find((t) => t.id === cfg.parentIssueTypeId) : undefined;
  const auto = mapped ?? PARENT_TYPES.map((n) => issueTypes.find((t) => t.name === n && !t.subtask)).find(Boolean);
  if (auto && !cfg.parentIssueTypeId) next = { ...next, parentIssueTypeId: auto.id };
  checks.push({
    id: 'parentType',
    ok: Boolean(auto),
    title: 'Internal parent issue type',
    detail: auto ? `The internal parent is a "${auto.name}" (agents only; never shown on the portal).` : 'No Problem, Incident or Task issue type in this project. Pick one in Settings.',
    fix: auto ? null : 'settings',
  });

  // Transitions: read from one open request; the workflow is per request type, so this is a sample, not a proof.
  const recent = (await deps.jira.searchIssues(cfg.projectId, deps.now() - 30 * 86_400_000)).find((i) => i.serviceKey !== null && i.statusCategory !== 'done');
  if (!recent)
    checks.push({ id: 'transitions', ok: null, title: 'Pending and done transitions', detail: 'Checked after the first open request arrives (the demo storm creates some).', fix: null });
  else {
    const ts = await deps.jira.getTransitions(recent.key);
    const done = cfg.doneTransition ? ts.find((t) => t.name === cfg.doneTransition) : ts.find((t) => t.toStatusCategory === 'done');
    const pending = cfg.pendingTransition ? ts.find((t) => t.name === cfg.pendingTransition) : undefined;
    const ok = Boolean(done) && (cfg.pendingTransition === null || Boolean(pending));
    checks.push({
      id: 'transitions',
      ok,
      title: 'Pending and done transitions',
      detail: `Checked on ${recent.key}. Done: ${done ? `"${done.name}"` : 'none found'}. Pending: ${cfg.pendingTransition === null ? 'status left as is (optional)' : pending ? `"${pending.name}"` : `"${cfg.pendingTransition}" not offered`}.`,
      fix: ok ? null : 'settings',
    });
  }

  checks.push({
    id: 'permissions',
    ok: viewer.agentOk,
    title: 'Your permissions',
    detail: viewer.agentOk ? 'You can link, comment and transition in this project, so you can approve folds.' : `You can review storms but not approve them: missing ${viewer.missing.join(', ')}.`,
    fix: viewer.agentOk ? null : 'projectRoles',
  });
  checks.push({
    id: 'replyAuthor',
    ok: true,
    title: 'Reply author',
    detail: 'Replies are posted by the Floodgate app on each customer’s own request, after a lead approves them; the audit log names the approver.',
    fix: null,
  });

  if (next !== cfg) await deps.store.upsertConfig({ ...next, updatedAt: deps.now() });
  const ready = checks.every((c) => c.ok !== false);
  return { checks, ready, demoReady: ready && types.length >= 2 };
}

/** Jira admins only (`manage:jira-configuration`); idempotent: an existing type with that name is left alone. */
export async function createLinkType(jsm: Pick<SeedPort, 'listLinkTypes'>, create: (name: string, inward: string, outward: string) => Promise<void>): Promise<'CREATED' | 'EXISTS'> {
  if ((await jsm.listLinkTypes()).some((l) => l.name === LINK_TYPE.name)) return 'EXISTS';
  await create(LINK_TYPE.name, LINK_TYPE.inward, LINK_TYPE.outward);
  return 'CREATED';
}
