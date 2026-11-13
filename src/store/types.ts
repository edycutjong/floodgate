/**
 * Persistence contract for the core flow. Two implementations run the same contract test suite: `MemoryStore` (tests,
 * sim) and `SqlStore` (Forge SQL in production; a TiDB container in the integration test). Every method that guards a
 * race returns whether it won (affected rows = 1), so callers never assume.
 */
import type { RefusalCode } from '../core/types';

export interface ProjectConfig {
  projectId: string;
  projectKey: string;
  windowMin: number;
  kMult: number;
  nMin: number;
  baselineDays: number;
  sFold: number;
  sNear: number;
  sFoldFloor: number;
  sTextMin: number;
  linkTypeName: string;
  /** Transition name for "waiting on the parent" (onboarding maps it); null = leave the status alone. */
  pendingTransition: string | null;
  /** Transition name whose target is Done, used by the cascade; null = first transition into the Done category. */
  doneTransition: string | null;
  /** Issue type id for the internal parent (a type with no request type, so it never shows on the portal). */
  parentIssueTypeId: string | null;
  /** Organizations custom field id on this site. */
  orgFieldId: string | null;
  /** D7: the per-request minutes behind the handle-time ESTIMATE; user-editable. */
  minutesPerRequest: number;
  /** NULL = production profile; c = demo profile (W ÷ c). */
  demoCompression: number | null;
  lastReconcileAt: number | null;
  reconcileInflightUntil: number | null;
  updatedAt: number;
}

export function defaultConfig(projectId: string, projectKey: string, nowMs: number): ProjectConfig {
  return {
    projectId,
    projectKey,
    windowMin: 15,
    kMult: 5,
    nMin: 12,
    baselineDays: 7,
    sFold: 0.22,
    sNear: 0.2,
    sFoldFloor: 0.22,
    sTextMin: 0.12,
    linkTypeName: 'Problem/Incident',
    pendingTransition: null,
    doneTransition: null,
    parentIssueTypeId: null,
    orgFieldId: null,
    minutesPerRequest: 5,
    demoCompression: null,
    lastReconcileAt: null,
    reconcileInflightUntil: null,
    updatedAt: nowMs,
  };
}

export interface ArrivalRow {
  issueId: string;
  issueKey: string;
  projectId: string;
  serviceKey: string;
  createdMs: number;
  reporterId: string;
  isCustomer: boolean;
  orgIds: string[];
  via: 'trigger' | 'reconcile' | 'backfill' | 'seed';
}

export type Activity = 'ACTIVE' | 'SUBSIDED';
export type Phase = 'OPEN' | 'FOLDED' | 'CLOSING' | 'CLOSED' | 'DISMISSED';

export interface Storm {
  stormId: string;
  projectId: string;
  serviceKey: string;
  t0Ms: number;
  detectedMs: number;
  subsidedMs: number | null;
  peakV: number;
  threshold: number;
  baseline: number;
  activity: Activity;
  phase: Phase;
  /** `projectId:serviceKey` while live; UNIQUE, so two detectors racing open exactly one storm. */
  activeKey: string | null;
  parentKey: string | null;
  fixNote: string | null;
  isDemo: boolean;
  writerJob: string | null;
  writerOwner: string | null;
  writerUntilMs: number | null;
}

export type JobKind = 'FOLD' | 'CASCADE';
/** ACCEPTED = a Rovo proposal a lead approved; the fold itself runs as a separate job. */
export type JobStatus = 'PROPOSED' | 'APPROVED' | 'RUNNING' | 'PAUSED' | 'DONE' | 'PARTIAL' | 'FAILED' | 'SUPERSEDED' | 'DISMISSED' | 'ACCEPTED';
export const TERMINAL_JOB: readonly JobStatus[] = ['DONE', 'PARTIAL', 'FAILED', 'SUPERSEDED', 'DISMISSED', 'ACCEPTED'];

export interface Job {
  jobId: string;
  stormId: string;
  kind: JobKind;
  fingerprint: string;
  status: JobStatus;
  proposedBy: 'rovo' | 'ui' | 'trigger' | null;
  /** Atlassian accountId of the human who approved; null until then. Nothing customer-visible runs while null (D1). */
  approvedBy: string | null;
  approvedMs: number | null;
  /** FOLD: the canonical reply. CASCADE: the fix note. */
  replyCanonical: string;
  heartbeatMs: number | null;
  pausedBy: string | null;
  startedMs: number | null;
  finishedMs: number | null;
  nTotal: number;
  nDone: number;
  nSkipped: number;
  nFailed: number;
  resumeAtMs: number | null;
  previewId: string | null;
  /** CASCADE only: = stormId, UNIQUE, so one cascade per storm. */
  cascadeGuard: string | null;
}

export type ItemStep = 'PENDING' | 'LINKED' | 'REPLIED' | 'TRANSITIONED' | 'DONE' | 'SKIPPED' | 'FAILED' | 'HELD_UNKNOWN' | 'CANCELLED';
export const TERMINAL_ITEM: readonly ItemStep[] = ['DONE', 'SKIPPED', 'FAILED', 'CANCELLED'];
export type WriteOp = 'LINK' | 'COMMENT' | 'TRANSITION';

export interface Item {
  jobId: string;
  issueKey: string;
  orgIds: string[];
  step: ItemStep;
  /** Status id this job set, and the issue's `updated` at that write (the cascade's reopen checkpoint). */
  postStatus: string | null;
  postUpdatedMs: number | null;
  skipReason: string | null;
  attempts: number;
  lastError: string | null;
  commentId: string | null;
  /** Ambiguous write (timeout/5xx): which write, and when. No second attempt before the 180 s outbound limit. */
  unknownOp: WriteOp | null;
  unknownAtMs: number | null;
  updatedMs: number;
}

export interface SnapRow {
  key: string;
  service: string;
  createdMs: number;
  score: number;
  /** null = passed the gate and folded at the preview threshold. */
  code: RefusalCode | null;
  codeOnly: boolean;
  orgIds: string[];
  matched: string[];
  summary: string;
  /** Boundary check inputs (D5): names a reply to someone else must never contain. */
  orgNames?: string[];
  reporterName?: string;
  /** Chip text shown on the review screen (refused rows). */
  chip?: string;
}

export interface PreviewSnapshot {
  previewId: string;
  stormId: string;
  createdMs: number;
  /** Σ: the storm's service plus the request types the lead ticked. */
  serviceSet: string[];
  centroidVersion: string;
  t0Ms: number;
  rows: SnapRow[];
}

export interface RefusalRow {
  stormId: string;
  issueKey: string;
  code: RefusalCode;
  detail: string;
  score: number | null;
}

/** Rovo's subtract-only suggestion for one fold row; the lead accepts or keeps it on the review screen. */
export type SuggestionState = 'PENDING' | 'ACCEPTED' | 'KEPT';
export interface Suggestion {
  jobId: string;
  issueKey: string;
  reason: string;
  state: SuggestionState;
  decidedBy: string | null;
}

export interface AuditEvent {
  atMs: number;
  actor: string;
  action: string;
  stormId: string | null;
  detail: string;
}

export type SeedStep = 'PREFLIGHT' | 'ORGS' | 'CUSTOMERS' | 'PROBE' | 'PHASE1' | 'GAP' | 'PHASE2' | 'DONE' | 'FAILED' | 'REMOVING' | 'REMOVED';
export const SEED_RUNNING: readonly SeedStep[] = ['PREFLIGHT', 'ORGS', 'CUSTOMERS', 'PROBE', 'PHASE1', 'GAP', 'PHASE2', 'REMOVING'];

/** In-app seeder resume point: one row per project. `plan`/`state` are JSON so a resumed run recomputes nothing. */
export interface SeedProgress {
  projectId: string;
  seedJobId: string;
  step: SeedStep;
  /** Step to resume at after FAILED (Retry). */
  failedStep: SeedStep | null;
  doneCount: number;
  total: number;
  lastError: string | null;
  startedMs: number;
  /** Arrival clock: row offsets are seconds after this. Set once (after the identity probe), kept on resume. */
  clockStartMs: number | null;
  /** The plan as JSON (`SeedPlan`), null until preflight ran. */
  planJson: string | null;
  /** Ids learned on the way (`SeedState`) as JSON. */
  stateJson: string;
  leaseOwner: string | null;
  leaseUntilMs: number;
  updatedMs: number;
}

export type SeedItemState = 'UNKNOWN' | 'CREATED' | 'POSTED';
export interface SeedItem {
  jobId: string;
  rowId: string;
  issueKey: string | null;
  state: SeedItemState;
  atMs: number;
}

export interface Store {
  getConfig(projectId: string): Promise<ProjectConfig | null>;
  upsertConfig(c: ProjectConfig): Promise<void>;
  /** Claims the reconcile slot (`reconcile_inflight_until` < now). True = this caller pushes the event. */
  claimReconcile(projectId: string, nowMs: number, holdMs: number): Promise<boolean>;

  /** INSERT IGNORE on issue id. True only for the first sighting. */
  recordArrival(a: ArrivalRow, nowMs: number): Promise<boolean>;
  /** Sorted created_ms of one service's arrivals in [fromMs, toMs]. Exact (from the ledger, not buckets). */
  arrivals(projectId: string, serviceKey: string, fromMs: number, toMs: number): Promise<number[]>;
  /** Arrival count per service in (fromMs, toMs]. */
  velocities(projectId: string, fromMs: number, toMs: number): Promise<Record<string, number>>;
  ledger(projectId: string, fromMs: number): Promise<ArrivalRow[]>;
  /** Derived data repair (crash state 1): rebuild minute buckets from the ledger. */
  rebuildBuckets(projectId: string, fromMs: number): Promise<number>;

  insertStorm(s: Storm): Promise<boolean>;
  getStorm(stormId: string): Promise<Storm | null>;
  activeStorm(projectId: string, serviceKey: string): Promise<Storm | null>;
  listStorms(projectId: string, limit: number): Promise<Storm[]>;
  stormByParent(parentKey: string): Promise<Storm | null>;
  updateStorm(stormId: string, patch: Partial<Storm>): Promise<void>;
  /** Storm writer lease: one worker per storm. */
  acquireLease(stormId: string, jobId: string, owner: string, nowMs: number, ttlMs: number): Promise<boolean>;
  renewLease(stormId: string, owner: string, nowMs: number, ttlMs: number): Promise<boolean>;
  releaseLease(stormId: string, owner: string): Promise<void>;

  savePreview(p: PreviewSnapshot): Promise<void>;
  getPreview(previewId: string): Promise<PreviewSnapshot | null>;
  latestPreview(stormId: string): Promise<PreviewSnapshot | null>;

  /** False on a duplicate (storm, kind, fingerprint) or a second cascade for the storm. */
  insertJob(j: Job): Promise<boolean>;
  getJob(jobId: string): Promise<Job | null>;
  jobsForStorm(stormId: string): Promise<Job[]>;
  /** Conditional update; true if a row matched (status in `whereStatus` when given). */
  updateJob(jobId: string, patch: Partial<Job>, whereStatus?: readonly JobStatus[]): Promise<boolean>;
  /** Jobs the janitor may need to revive: APPROVED, RUNNING, PAUSED. */
  liveJobs(): Promise<Job[]>;

  insertItems(items: Item[]): Promise<void>;
  items(jobId: string): Promise<Item[]>;
  /** The next item not in a terminal step, by key (no cursor, so a crash can never skip a PENDING item). */
  nextItem(jobId: string, excludeKeys?: readonly string[]): Promise<Item | null>;
  /** FOLD jobs an approval started (PROPOSED, proposedBy ui) whose row is older than `beforeMs`: abandoned approvals. */
  staleApprovals(beforeMs: number): Promise<Job[]>;
  /** Releases every claim a job holds (its items may never have been written). */
  unclaimJob(jobId: string): Promise<void>;
  /** Jobs that ended unapproved (SUPERSEDED / DISMISSED, approved_by null) but still hold claims. */
  orphanClaimJobs(): Promise<string[]>;
  updateItem(jobId: string, issueKey: string, patch: Partial<Item>): Promise<void>;
  /** Conditional item update; true if the row matched with its step in `whereSteps`. */
  updateItemIf(jobId: string, issueKey: string, patch: Partial<Item>, whereSteps: readonly ItemStep[]): Promise<boolean>;

  /** A request belongs to one fold job only. Returns the keys this job won. */
  claim(jobId: string, keys: readonly string[]): Promise<string[]>;
  unclaim(jobId: string, keys: readonly string[]): Promise<void>;
  claimedBy(keys: readonly string[]): Promise<Record<string, string>>;

  /** Replaces every variant of the job with exactly this set. */
  saveVariants(jobId: string, variants: Record<string, string>): Promise<void>;
  variants(jobId: string): Promise<Record<string, string>>;

  /** Replaces the job's suggestions (a re-proposal starts clean). */
  saveSuggestions(jobId: string, rows: readonly { issueKey: string; reason: string }[]): Promise<void>;
  suggestions(jobId: string): Promise<Suggestion[]>;
  /** True if a PENDING-or-decided row matched; the lead may change a decision until Approve. */
  decideSuggestion(jobId: string, issueKey: string, state: 'ACCEPTED' | 'KEPT', accountId: string): Promise<boolean>;

  saveRefusals(rows: RefusalRow[]): Promise<void>;
  refusal(issueKey: string): Promise<RefusalRow | null>;
  refusals(stormId: string): Promise<RefusalRow[]>;

  audit(e: AuditEvent): Promise<void>;
  auditFor(stormId: string): Promise<AuditEvent[]>;

  getSeed(projectId: string): Promise<SeedProgress | null>;
  /** Insert or replace the project's seed row. */
  putSeed(p: SeedProgress): Promise<void>;
  /** Seed lease: one worker per project's seeding. True = this owner holds it until `nowMs + ttlMs`. */
  claimSeed(projectId: string, owner: string, nowMs: number, ttlMs: number): Promise<boolean>;
  seedItems(jobId: string): Promise<SeedItem[]>;
  putSeedItem(it: SeedItem): Promise<void>;

  /** Every watched project (one config row each). */
  listConfigs(): Promise<ProjectConfig[]>;
  /** Forget ledger rows (demo removal) and rebuild the buckets they fed. Returns rows removed. */
  forgetArrivals(projectId: string, issueKeys: readonly string[]): Promise<number>;
  /** Hourly prune: buckets older than `bucketsBeforeMs`, ledger rows older than `ledgerBeforeMs`. */
  prune(bucketsBeforeMs: number, ledgerBeforeMs: number): Promise<{ buckets: number; ledger: number }>;
}
