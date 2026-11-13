/**
 * Review-storm preview: universe (JQL since t0 − 24 h, joined with the arrival ledger) → deterministic gate → scorer,
 * stored as a preview_snapshot so Approve certifies exactly what the lead saw and never rescores.
 */
import { createHash, randomUUID } from 'node:crypto';
import { gateChip } from '../core/gate';
import { buildPreview, keySetHash, type Preview, type Refused } from '../core/plan';
import type { BoundaryParty } from '../core/replies';
import type { Req } from '../core/types';
import type { IssueSnapshot, JiraPort } from './ports';
import type { PreviewSnapshot, ProjectConfig, RefusalRow, SnapRow, Storm, Store } from '../store/types';

export const PARENT_LABEL_PREFIX = 'floodgate-storm-';
export const UNIVERSE_CAP = 500;

export interface PreviewResult {
  previewId: string;
  stormId: string;
  t0Ms: number;
  serviceSet: string[];
  sFold: number;
  sFoldFloor: number;
  rows: SnapRow[];
  counts: Preview['counts'];
  /** Hash of the fold set at sFold; Approve must echo the hash of the set it shows. */
  keySetHash: string;
  truncated: boolean;
}

export function notSimilarChip(x: Pick<Refused, 'score' | 'howTo' | 'codeOnly'>, sFold: number, sTextMin: number): string {
  if (x.codeOnly?.length) return `Shares the error code ${x.codeOnly.join(', ')} but not the symptom (text ${sTextMin.toFixed(2)} needed)`;
  if (x.howTo) return `Reads as a how-to question, not this outage (${x.score.toFixed(2)} < ${sFold.toFixed(2)})`;
  return `Not similar enough (${x.score.toFixed(2)} < ${sFold.toFixed(2)})`;
}

/** Fold set at a threshold from a stored snapshot: gate-passed rows and plain NOT_SIMILAR rows at or above it. */
export function foldFromSnapshot(snap: Pick<PreviewSnapshot, 'rows'>, sFold: number): string[] {
  return snap.rows
    .filter((r) => (r.code === null || (r.code === 'NOT_SIMILAR' && !r.codeOnly)) && r.score >= sFold)
    .map((r) => r.key);
}

export function toReq(i: IssueSnapshot, ledger: { serviceKey: string; isCustomer: boolean; orgIds: string[] } | undefined, claimedBy: string | undefined, linkType: string): Req {
  // D4 "not already linked": ANY link of the type, either direction (refusing more never folds wrongly, and it does not
  // depend on the unverified direction mapping).
  const inward = i.links.find((l) => l.typeName === linkType);
  const isFloodgate = i.labels.some((l) => l.startsWith(PARENT_LABEL_PREFIX));
  return {
    key: i.key,
    service: i.serviceKey ?? ledger?.serviceKey ?? '', // current request type first: a type changed since arrival leaves the set
    createdMs: i.createdMs,
    summary: i.summary,
    description: i.description,
    statusCategory: i.statusCategory,
    linked: Boolean(inward) || isFloodgate || claimedBy !== undefined,
    linkedTo: inward?.otherKey ?? (claimedBy ? 'another fold' : undefined),
    labels: i.labels,
    isCustomer: ledger?.isCustomer ?? i.reporter.accountType === 'customer',
    orgId: (ledger?.orgIds ?? i.orgs.map((o) => o.id))[0],
  };
}

export async function computePreview(
  deps: { store: Store; jira: JiraPort; now: () => number },
  storm: Storm,
  cfg: ProjectConfig,
  extraServices: readonly string[] = [],
  serviceName: (id: string) => string = (id) => id,
): Promise<PreviewResult> {
  const { store, jira, now } = deps;
  const since = storm.t0Ms - 24 * 3600_000;
  // D4 window, upper bound: once a storm has subsided, later arrivals are ordinary traffic (or the next storm) and never
  // enter its universe, however similar they read.
  const until = storm.subsidedMs ?? Infinity;
  const all = (await jira.searchIssues(storm.projectId, since)).filter(
    (i) => (i.serviceKey !== null || !i.labels.some((l) => l.startsWith(PARENT_LABEL_PREFIX))) && !(i.serviceKey !== null && i.createdMs > until),
  );
  // Enforced, not just reported: at most UNIVERSE_CAP are scored (the centroid is pairwise, inside a 25 s resolver).
  // Every request kept is gated and scored exactly as usual.
  // Trimming keeps the storm first: requests of the storm's services since t0, then everything else newest first.
  const truncated = all.length > UNIVERSE_CAP;
  const sig = new Set([storm.serviceKey, ...extraServices]);
  const core = (i: IssueSnapshot) => (i.serviceKey !== null && sig.has(i.serviceKey) && i.createdMs >= storm.t0Ms ? 1 : 0);
  const issues = truncated ? [...all].sort((a, b) => core(b) - core(a) || b.createdMs - a.createdMs || a.key.localeCompare(b.key)).slice(0, UNIVERSE_CAP) : all;
  const ledger = new Map((await store.ledger(storm.projectId, since)).map((a) => [a.issueKey, a]));
  const claims = await store.claimedBy(issues.map((i) => i.key));
  const parents = issues.filter((i) => i.labels.some((l) => l.startsWith(PARENT_LABEL_PREFIX))).map((i) => i.key);
  const cands = issues.filter((i) => !parents.includes(i.key)).map((i) => toReq(i, ledger.get(i.key), claims[i.key], cfg.linkTypeName));
  const byKey = new Map(issues.map((i) => [i.key, i]));
  const sigma = [...new Set([storm.serviceKey, ...extraServices])];
  const scorer = { sFold: cfg.sFold, sNear: cfg.sNear, sFoldFloor: cfg.sFoldFloor, sTextMin: cfg.sTextMin };
  // Members this storm already folded anchor the centroid (see PreviewInput.anchors): claimed by one of its jobs, or
  // linked to its parent with the configured type.
  const ownJobs = new Set((await store.jobsForStorm(storm.stormId)).map((j) => j.jobId));
  const anchors = cands
    .filter((r) => {
      const c = claims[r.key];
      if (c !== undefined && ownJobs.has(c)) return true;
      return storm.parentKey !== null && byKey.get(r.key)!.links.some((l) => l.typeName === cfg.linkTypeName && l.otherKey === storm.parentKey);
    })
    .map((r) => r.key);
  const p = buildPreview({ candidates: cands, stormService: storm.serviceKey, sigma: new Set(sigma), t0: storm.t0Ms, scorer, anchors });

  const reqBy = new Map(cands.map((r) => [r.key, r]));
  const fmt = (ms: number) => new Date(ms).toISOString().slice(11, 16) + ' UTC';
  const rows: SnapRow[] = [];
  const refusals: RefusalRow[] = [];
  const mk = (key: string, score: number, code: SnapRow['code'], matched: string[], codeOnly: boolean, chip?: string): SnapRow => {
    const i = byKey.get(key)!;
    const r = reqBy.get(key)!;
    return {
      key,
      service: r.service,
      createdMs: r.createdMs,
      // Full precision: the slider, Approve and the browser decide on this number, so it must be the scorer's own.
      // Rounding is for display only (a stored 0.220 for a raw 0.2196 would fold at a 0.22 threshold the scorer refused).
      score: Number.isFinite(score) ? score : 0,
      code,
      codeOnly,
      // Ids and names as ONE tuple from one read (the boundary pairs them by index); the arrival ledger's ids only
      // when Jira returned no organizations, and then with no names rather than names from another list.
      ...(i.orgs.length ? { orgIds: i.orgs.map((o) => o.id), orgNames: i.orgs.map((o) => o.name) } : { orgIds: ledger.get(key)?.orgIds ?? [], orgNames: [] }),
      reporterName: i.reporter.displayName,
      matched,
      summary: i.summary,
      ...(chip ? { chip } : {}),
    };
  };
  for (const f of p.fold) rows.push(mk(f.key, f.score, null, f.matched, false));
  for (const x of p.refused) {
    const chip =
      x.code === 'NOT_SIMILAR' ? notSimilarChip(x, cfg.sFold, cfg.sTextMin) : gateChip(x.code, reqBy.get(x.key)!, { serviceName, formatTime: fmt }, storm.t0Ms);
    rows.push(mk(x.key, x.score, x.code, x.matched, Boolean(x.codeOnly?.length), chip));
    refusals.push({ stormId: storm.stormId, issueKey: x.key, code: x.code, detail: chip, score: Number.isFinite(x.score) ? Math.round(x.score * 1000) / 1000 : null });
  }
  const snapshot: PreviewSnapshot = {
    previewId: randomUUID(),
    stormId: storm.stormId,
    createdMs: now(),
    serviceSet: sigma,
    centroidVersion: createHash('sha256').update(`${p.centroidKey}|${p.universe.join(',')}`).digest('hex').slice(0, 16),
    t0Ms: storm.t0Ms,
    rows,
  };
  await store.savePreview(snapshot);
  await store.saveRefusals(refusals);
  return {
    previewId: snapshot.previewId,
    stormId: storm.stormId,
    t0Ms: storm.t0Ms,
    serviceSet: sigma,
    sFold: cfg.sFold,
    sFoldFloor: cfg.sFoldFloor,
    rows,
    counts: p.counts,
    keySetHash: keySetHash(foldFromSnapshot(snapshot, cfg.sFold)),
    truncated,
  };
}

/**
 * Every party a reply must not name, for one storm: the rows of EVERY approved fold's preview (a cascade spans all
 * folds, and a member of an earlier fold may be missing from a later preview), plus any extra preview ids given.
 */
export async function boundaryParties(store: Store, stormId: string, extraPreviewIds: readonly (string | null | undefined)[] = []): Promise<BoundaryParty[]> {
  const ids = new Set<string>(extraPreviewIds.filter((x): x is string => typeof x === 'string' && x.length > 0));
  for (const j of await store.jobsForStorm(stormId)) if (j.kind === 'FOLD' && j.approvedBy && j.previewId) ids.add(j.previewId);
  const out = new Map<string, BoundaryParty>();
  for (const id of ids)
    for (const r of (await store.getPreview(id))?.rows ?? []) out.set(r.key, { key: r.key, orgIds: r.orgIds, orgNames: r.orgNames, reporterName: r.reporterName });
  return [...out.values()];
}

