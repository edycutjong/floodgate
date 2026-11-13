/**
 * SqlStore: the Store contract over a minimal exec interface, so the exact same SQL runs on Forge SQL (production,
 * `forgeExec`) and on a TiDB container (test/store-contract.test.ts with FLOODGATE_TIDB=1). Forge SQL is TiDB, so the
 * container is the closest offline stand-in.
 *
 * Affected-row semantics: MySQL/TiDB report CHANGED rows. Every guarded UPDATE therefore changes at least one column
 * (`rev = rev + 1` on fold_job, a strictly increasing lease expiry on storm), so "affected = 1" means "matched".
 */
import { compareKeys } from '../core/scorer';
import type { RefusalCode } from '../core/types';
import type {
  ArrivalRow,
  AuditEvent,
  Item,
  ItemStep,
  Job,
  JobStatus,
  PreviewSnapshot,
  ProjectConfig,
  RefusalRow,
  SeedItem,
  SeedProgress,
  Storm,
  Store,
  Suggestion,
} from './types';
import { TERMINAL_ITEM } from './types';

export interface SqlExec {
  query<T = Record<string, unknown>>(q: string, params?: unknown[]): Promise<T[]>;
  /** Returns affected rows. */
  update(q: string, params?: unknown[]): Promise<number>;
}

type Row = Record<string, unknown>;
const n = (x: unknown): number => Number(x);
const nn = (x: unknown): number | null => (x === null || x === undefined ? null : Number(x));
const s = (x: unknown): string => String(x);
const sn = (x: unknown): string | null => (x === null || x === undefined ? null : String(x));
const b = (x: unknown): boolean => x === true || x === 1 || x === '1';
const list = (x: unknown): string[] => (x ? String(x).split(',').filter(Boolean) : []);

// ---------------------------------------------------------------- column maps (camelCase field ↔ snake_case column)
const CONFIG_COLS: [keyof ProjectConfig, string][] = [
  ['projectId', 'project_id'],
  ['projectKey', 'project_key'],
  ['windowMin', 'window_min'],
  ['kMult', 'k_mult'],
  ['nMin', 'n_min'],
  ['baselineDays', 'baseline_days'],
  ['sFold', 's_fold'],
  ['sNear', 's_near'],
  ['sFoldFloor', 's_fold_floor'],
  ['sTextMin', 's_text_min'],
  ['linkTypeName', 'link_type_name'],
  ['pendingTransition', 'pending_transition'],
  ['doneTransition', 'done_transition'],
  ['parentIssueTypeId', 'parent_issue_type_id'],
  ['orgFieldId', 'org_field_id'],
  ['minutesPerRequest', 'minutes_per_request'],
  ['demoCompression', 'demo_compression'],
  ['lastReconcileAt', 'last_reconcile_at'],
  ['reconcileInflightUntil', 'reconcile_inflight_until'],
  ['updatedAt', 'updated_at'],
];
const STORM_COLS: [keyof Storm, string][] = [
  ['stormId', 'storm_id'],
  ['projectId', 'project_id'],
  ['serviceKey', 'service_key'],
  ['t0Ms', 't0_ms'],
  ['detectedMs', 'detected_ms'],
  ['subsidedMs', 'subsided_ms'],
  ['peakV', 'peak_v'],
  ['threshold', 'threshold'],
  ['baseline', 'baseline'],
  ['activity', 'activity'],
  ['phase', 'phase'],
  ['activeKey', 'active_key'],
  ['parentKey', 'parent_key'],
  ['fixNote', 'fix_note'],
  ['isDemo', 'is_demo'],
  ['writerJob', 'writer_job'],
  ['writerOwner', 'writer_owner'],
  ['writerUntilMs', 'writer_until_ms'],
];
const JOB_COLS: [keyof Job, string][] = [
  ['jobId', 'job_id'],
  ['stormId', 'storm_id'],
  ['kind', 'kind'],
  ['fingerprint', 'fingerprint'],
  ['status', 'status'],
  ['proposedBy', 'proposed_by'],
  ['approvedBy', 'approved_by'],
  ['approvedMs', 'approved_ms'],
  ['replyCanonical', 'reply_canonical'],
  ['heartbeatMs', 'heartbeat_ms'],
  ['pausedBy', 'paused_by'],
  ['startedMs', 'started_ms'],
  ['finishedMs', 'finished_ms'],
  ['nTotal', 'n_total'],
  ['nDone', 'n_done'],
  ['nSkipped', 'n_skipped'],
  ['nFailed', 'n_failed'],
  ['resumeAtMs', 'resume_at_ms'],
  ['previewId', 'preview_id'],
  ['cascadeGuard', 'cascade_guard'],
];
const ITEM_COLS: [keyof Item, string][] = [
  ['jobId', 'job_id'],
  ['issueKey', 'issue_key'],
  ['orgIds', 'org_ids'],
  ['step', 'step'],
  ['postStatus', 'post_status'],
  ['postUpdatedMs', 'post_updated_ms'],
  ['skipReason', 'skip_reason'],
  ['attempts', 'attempts'],
  ['lastError', 'last_error'],
  ['commentId', 'comment_id'],
  ['unknownOp', 'unknown_op'],
  ['unknownAtMs', 'unknown_at_ms'],
  ['updatedMs', 'updated_ms'],
];

const SEED_COLS: [keyof SeedProgress, string][] = [
  ['projectId', 'project_id'],
  ['seedJobId', 'seed_job_id'],
  ['step', 'step'],
  ['failedStep', 'failed_step'],
  ['doneCount', 'done_count'],
  ['total', 'total'],
  ['lastError', 'last_error'],
  ['startedMs', 'started_ms'],
  ['clockStartMs', 'clock_start_ms'],
  ['planJson', 'plan_json'],
  ['stateJson', 'state_json'],
  ['leaseOwner', 'lease_owner'],
  ['leaseUntilMs', 'lease_until_ms'],
  ['updatedMs', 'updated_ms'],
];
const SEED_ITEM_COLS: [keyof SeedItem, string][] = [
  ['jobId', 'job_id'],
  ['rowId', 'row_id'],
  ['issueKey', 'issue_key'],
  ['state', 'state'],
  ['atMs', 'at_ms'],
];

const NUMERIC = new Set([
  'window_min', 'k_mult', 'n_min', 'baseline_days', 's_fold', 's_near', 's_fold_floor', 's_text_min', 'minutes_per_request',
  'updated_at', 't0_ms', 'detected_ms', 'peak_v', 'threshold', 'baseline', 'n_total', 'n_done', 'n_skipped', 'n_failed',
  'attempts', 'updated_ms', 'done_count', 'total', 'lease_until_ms', 'at_ms',
]);
const NULLABLE_NUMERIC = new Set([
  'demo_compression', 'last_reconcile_at', 'reconcile_inflight_until', 'subsided_ms', 'writer_until_ms', 'approved_ms',
  'heartbeat_ms', 'started_ms', 'clock_start_ms', 'finished_ms', 'resume_at_ms', 'post_updated_ms', 'unknown_at_ms',
]);

function toCol(col: string, v: unknown): unknown {
  if (Array.isArray(v)) return v.join(',');
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (col === 'is_demo') return v ? 1 : 0;
  return v ?? null;
}
function fromRow<T>(r: Row, cols: [keyof T, string][]): T {
  const out = {} as Record<string, unknown>;
  for (const [f, c] of cols) {
    const v = r[c];
    if (c === 'org_ids') out[f as string] = list(v);
    else if (c === 'is_demo') out[f as string] = b(v);
    else if (NUMERIC.has(c)) out[f as string] = n(v);
    else if (NULLABLE_NUMERIC.has(c)) out[f as string] = nn(v);
    else out[f as string] = v === null || v === undefined ? null : s(v);
  }
  return out as T;
}
function setClause<T>(patch: Partial<T>, cols: [keyof T, string][]): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const [f, c] of cols) {
    if (!(f in patch)) continue;
    parts.push(`${c} = ?`);
    params.push(toCol(c, patch[f]));
  }
  return { sql: parts.join(', '), params };
}
function insertSql<T>(table: string, obj: T, cols: [keyof T, string][], verb = 'INSERT IGNORE'): { sql: string; params: unknown[] } {
  return {
    sql: `${verb} INTO ${table} (${cols.map((c) => c[1]).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    params: cols.map(([f, c]) => toCol(c, obj[f])),
  };
}
const chunks = <T>(xs: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
};
const qs = (k: number) => Array.from({ length: k }, () => '?').join(', ');

export class SqlStore implements Store {
  constructor(private readonly db: SqlExec) {}

  async getConfig(projectId: string) {
    const r = await this.db.query(`SELECT * FROM project_config WHERE project_id = ?`, [projectId]);
    return r[0] ? fromRow<ProjectConfig>(r[0], CONFIG_COLS) : null;
  }
  async upsertConfig(c: ProjectConfig) {
    const ins = insertSql('project_config', c, CONFIG_COLS, 'INSERT');
    const upd = CONFIG_COLS.filter(([f]) => f !== 'projectId').map(([, col]) => `${col} = VALUES(${col})`).join(', ');
    await this.db.update(`${ins.sql} ON DUPLICATE KEY UPDATE ${upd}`, ins.params);
  }
  async claimReconcile(projectId: string, nowMs: number, holdMs: number) {
    const a = await this.db.update(
      `UPDATE project_config SET reconcile_inflight_until = ? WHERE project_id = ? AND (reconcile_inflight_until IS NULL OR reconcile_inflight_until < ?)`,
      [nowMs + holdMs, projectId, nowMs],
    );
    return a === 1;
  }

  async recordArrival(a: ArrivalRow, nowMs: number) {
    const inserted =
      (await this.db.update(
        `INSERT IGNORE INTO request_seen (issue_id, issue_key, project_id, service_key, created_ms, seen_ms, reporter_id, is_customer, via, org_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [a.issueId, a.issueKey, a.projectId, a.serviceKey, a.createdMs, nowMs, a.reporterId, a.isCustomer ? 1 : 0, a.via, a.orgIds.join(',')],
      )) === 1;
    if (inserted)
      await this.db.update(
        `INSERT INTO velocity_bucket (project_id, service_key, minute_ms, n) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE n = n + 1`,
        [a.projectId, a.serviceKey, Math.floor(a.createdMs / 60_000) * 60_000],
      );
    return inserted;
  }
  async arrivals(projectId: string, serviceKey: string, fromMs: number, toMs: number) {
    const r = await this.db.query<{ created_ms: unknown }>(
      `SELECT created_ms FROM request_seen WHERE project_id = ? AND service_key = ? AND created_ms >= ? AND created_ms <= ? ORDER BY created_ms`,
      [projectId, serviceKey, fromMs, toMs],
    );
    return r.map((x) => n(x.created_ms));
  }
  async velocities(projectId: string, fromMs: number, toMs: number) {
    const r = await this.db.query<{ service_key: unknown; c: unknown }>(
      `SELECT service_key, COUNT(*) AS c FROM request_seen WHERE project_id = ? AND created_ms > ? AND created_ms <= ? GROUP BY service_key`,
      [projectId, fromMs, toMs],
    );
    return Object.fromEntries(r.map((x) => [s(x.service_key), n(x.c)]));
  }
  async ledger(projectId: string, fromMs: number): Promise<ArrivalRow[]> {
    const r = await this.db.query(`SELECT * FROM request_seen WHERE project_id = ? AND created_ms >= ? ORDER BY created_ms`, [projectId, fromMs]);
    return r.map((x) => ({
      issueId: s(x.issue_id),
      issueKey: s(x.issue_key),
      projectId: s(x.project_id),
      serviceKey: s(x.service_key),
      createdMs: n(x.created_ms),
      reporterId: s(x.reporter_id),
      isCustomer: b(x.is_customer),
      orgIds: list(x.org_ids),
      via: s(x.via) as ArrivalRow['via'],
    }));
  }
  async rebuildBuckets(projectId: string, fromMs: number) {
    const fromMinute = Math.floor(fromMs / 60_000) * 60_000;
    await this.db.update(`DELETE FROM velocity_bucket WHERE project_id = ? AND minute_ms >= ?`, [projectId, fromMinute]);
    return this.db.update(
      `INSERT INTO velocity_bucket (project_id, service_key, minute_ms, n)
       SELECT project_id, service_key, FLOOR(created_ms / 60000) * 60000 AS m, COUNT(*) FROM request_seen
       WHERE project_id = ? AND created_ms >= ? GROUP BY project_id, service_key, m`,
      [projectId, fromMinute],
    );
  }

  async insertStorm(st: Storm) {
    const ins = insertSql('storm', st, STORM_COLS);
    return (await this.db.update(ins.sql, ins.params)) === 1;
  }
  async getStorm(id: string) {
    const r = await this.db.query(`SELECT * FROM storm WHERE storm_id = ?`, [id]);
    return r[0] ? fromRow<Storm>(r[0], STORM_COLS) : null;
  }
  async activeStorm(projectId: string, serviceKey: string) {
    const r = await this.db.query(`SELECT * FROM storm WHERE active_key = ?`, [`${projectId}:${serviceKey}`]);
    return r[0] ? fromRow<Storm>(r[0], STORM_COLS) : null;
  }
  async listStorms(projectId: string, limit: number) {
    const r = await this.db.query(`SELECT * FROM storm WHERE project_id = ? ORDER BY detected_ms DESC LIMIT ${Math.max(1, Math.floor(limit))}`, [projectId]);
    return r.map((x) => fromRow<Storm>(x, STORM_COLS));
  }
  async stormByParent(parentKey: string) {
    const r = await this.db.query(`SELECT * FROM storm WHERE parent_key = ? LIMIT 1`, [parentKey]);
    return r[0] ? fromRow<Storm>(r[0], STORM_COLS) : null;
  }
  async updateStorm(id: string, patch: Partial<Storm>) {
    const set = setClause(patch, STORM_COLS);
    if (!set.sql) return;
    await this.db.update(`UPDATE storm SET ${set.sql} WHERE storm_id = ?`, [...set.params, id]);
  }
  async acquireLease(stormId: string, jobId: string, owner: string, nowMs: number, ttlMs: number) {
    const a = await this.db.update(
      `UPDATE storm SET writer_job = ?, writer_owner = ?, writer_until_ms = ? WHERE storm_id = ? AND (writer_owner IS NULL OR writer_until_ms < ?)`,
      [jobId, owner, nowMs + ttlMs, stormId, nowMs],
    );
    return a === 1;
  }
  async renewLease(stormId: string, owner: string, nowMs: number, ttlMs: number) {
    const a = await this.db.update(
      `UPDATE storm SET writer_until_ms = GREATEST(writer_until_ms + 1, ?) WHERE storm_id = ? AND writer_owner = ?`,
      [nowMs + ttlMs, stormId, owner],
    );
    return a === 1;
  }
  async releaseLease(stormId: string, owner: string) {
    await this.db.update(`UPDATE storm SET writer_job = NULL, writer_owner = NULL, writer_until_ms = NULL WHERE storm_id = ? AND writer_owner = ?`, [stormId, owner]);
  }

  async savePreview(p: PreviewSnapshot) {
    await this.db.update(
      `INSERT INTO preview_snapshot (preview_id, storm_id, created_ms, service_set, centroid_version, t0_ms, rows_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [p.previewId, p.stormId, p.createdMs, p.serviceSet.join(','), p.centroidVersion, p.t0Ms, JSON.stringify(p.rows)],
    );
  }
  private snap(r: Row): PreviewSnapshot {
    return {
      previewId: s(r.preview_id),
      stormId: s(r.storm_id),
      createdMs: n(r.created_ms),
      serviceSet: list(r.service_set),
      centroidVersion: s(r.centroid_version),
      t0Ms: n(r.t0_ms),
      rows: JSON.parse(s(r.rows_json)),
    };
  }
  async getPreview(id: string) {
    const r = await this.db.query(`SELECT * FROM preview_snapshot WHERE preview_id = ?`, [id]);
    return r[0] ? this.snap(r[0]) : null;
  }
  async latestPreview(stormId: string) {
    const r = await this.db.query(`SELECT * FROM preview_snapshot WHERE storm_id = ? ORDER BY created_ms DESC, preview_id DESC LIMIT 1`, [stormId]);
    return r[0] ? this.snap(r[0]) : null;
  }

  async insertJob(j: Job) {
    const ins = insertSql('fold_job', j, JOB_COLS);
    return (await this.db.update(ins.sql, ins.params)) === 1;
  }
  async getJob(id: string) {
    const r = await this.db.query(`SELECT * FROM fold_job WHERE job_id = ?`, [id]);
    return r[0] ? fromRow<Job>(r[0], JOB_COLS) : null;
  }
  async jobsForStorm(stormId: string) {
    const r = await this.db.query(`SELECT * FROM fold_job WHERE storm_id = ? ORDER BY approved_ms IS NULL, approved_ms, job_id`, [stormId]);
    return r.map((x) => fromRow<Job>(x, JOB_COLS));
  }
  async updateJob(id: string, patch: Partial<Job>, whereStatus?: readonly JobStatus[]) {
    const set = setClause(patch, JOB_COLS);
    const where = whereStatus?.length ? ` AND status IN (${qs(whereStatus.length)})` : '';
    const a = await this.db.update(`UPDATE fold_job SET ${set.sql ? `${set.sql}, ` : ''}rev = rev + 1 WHERE job_id = ?${where}`, [
      ...set.params,
      id,
      ...(whereStatus ?? []),
    ]);
    return a === 1;
  }
  async staleApprovals(beforeMs: number) {
    const r = await this.db.query(`SELECT * FROM fold_job WHERE kind = 'FOLD' AND status = 'PROPOSED' AND proposed_by = 'ui' AND heartbeat_ms IS NOT NULL AND heartbeat_ms < ?`, [beforeMs]);
    return r.map((x) => fromRow<Job>(x, JOB_COLS));
  }
  async unclaimJob(jobId: string) {
    await this.db.update(`DELETE FROM folded_request WHERE job_id = ?`, [jobId]);
  }
  async orphanClaimJobs() {
    const r = await this.db.query<Row>(
      `SELECT DISTINCT f.job_id FROM folded_request f JOIN fold_job j ON j.job_id = f.job_id
       WHERE j.approved_by IS NULL AND j.status IN ('SUPERSEDED', 'DISMISSED')`,
    );
    return r.map((x) => s(x.job_id));
  }
  async liveJobs() {
    const r = await this.db.query(`SELECT * FROM fold_job WHERE status IN ('APPROVED', 'RUNNING', 'PAUSED')`);
    return r.map((x) => fromRow<Job>(x, JOB_COLS));
  }

  async insertItems(items: Item[]) {
    for (const part of chunks(items, 100)) {
      const row = `(${qs(ITEM_COLS.length)})`;
      await this.db.update(
        `INSERT IGNORE INTO fold_item (${ITEM_COLS.map((c) => c[1]).join(', ')}) VALUES ${part.map(() => row).join(', ')}`,
        part.flatMap((i) => ITEM_COLS.map(([f, c]) => toCol(c, i[f]))),
      );
    }
  }
  async items(jobId: string) {
    const r = await this.db.query(`SELECT * FROM fold_item WHERE job_id = ? ORDER BY issue_key`, [jobId]);
    return r.map((x) => fromRow<Item>(x, ITEM_COLS));
  }
  async nextItem(jobId: string, excludeKeys: readonly string[] = []) {
    const ex = excludeKeys.length ? ` AND issue_key NOT IN (${qs(excludeKeys.length)})` : '';
    const r = await this.db.query(
      `SELECT * FROM fold_item WHERE job_id = ? AND step NOT IN (${qs(TERMINAL_ITEM.length)})${ex} ORDER BY issue_key LIMIT 1`,
      [jobId, ...TERMINAL_ITEM, ...excludeKeys],
    );
    return r[0] ? fromRow<Item>(r[0], ITEM_COLS) : null;
  }
  async updateItem(jobId: string, key: string, patch: Partial<Item>) {
    const set = setClause(patch, ITEM_COLS);
    if (!set.sql) return;
    await this.db.update(`UPDATE fold_item SET ${set.sql} WHERE job_id = ? AND issue_key = ?`, [...set.params, jobId, key]);
  }
  async updateItemIf(jobId: string, key: string, patch: Partial<Item>, whereSteps: readonly ItemStep[]) {
    const set = setClause(patch, ITEM_COLS);
    if (!set.sql || !whereSteps.length) return false;
    const a = await this.db.update(`UPDATE fold_item SET ${set.sql} WHERE job_id = ? AND issue_key = ? AND step IN (${qs(whereSteps.length)})`, [...set.params, jobId, key, ...whereSteps]);
    return a === 1;
  }

  async claim(jobId: string, keys: readonly string[]) {
    const won: string[] = [];
    for (const part of chunks(keys, 100)) {
      await this.db.update(`INSERT IGNORE INTO folded_request (issue_key, job_id) VALUES ${part.map(() => '(?, ?)').join(', ')}`, part.flatMap((k) => [k, jobId]));
      const r = await this.db.query<{ issue_key: unknown }>(`SELECT issue_key FROM folded_request WHERE job_id = ? AND issue_key IN (${qs(part.length)})`, [jobId, ...part]);
      won.push(...r.map((x) => s(x.issue_key)));
    }
    const set = new Set(won);
    return keys.filter((k) => set.has(k));
  }
  async unclaim(jobId: string, keys: readonly string[]) {
    for (const part of chunks(keys, 100))
      await this.db.update(`DELETE FROM folded_request WHERE job_id = ? AND issue_key IN (${qs(part.length)})`, [jobId, ...part]);
  }
  async claimedBy(keys: readonly string[]) {
    const out: Record<string, string> = {};
    for (const part of chunks(keys, 100)) {
      const r = await this.db.query<{ issue_key: unknown; job_id: unknown }>(`SELECT issue_key, job_id FROM folded_request WHERE issue_key IN (${qs(part.length)})`, [...part]);
      for (const x of r) out[s(x.issue_key)] = s(x.job_id);
    }
    return out;
  }

  /** REPLACES the job's variants: a variant the lead removed must not survive Approve. */
  async saveVariants(jobId: string, v: Record<string, string>) {
    // Upsert the new set first, then delete only what is not in it: a reader never sees an empty gap.
    for (const [org, body] of Object.entries(v))
      await this.db.update(`INSERT INTO reply_variant (job_id, org_id, body) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE body = VALUES(body)`, [jobId, org, body]);
    const orgs = Object.keys(v);
    await this.db.update(`DELETE FROM reply_variant WHERE job_id = ?${orgs.length ? ` AND org_id NOT IN (${orgs.map(() => '?').join(', ')})` : ''}`, [jobId, ...orgs]);
  }
  async variants(jobId: string) {
    const r = await this.db.query<{ org_id: unknown; body: unknown }>(`SELECT org_id, body FROM reply_variant WHERE job_id = ?`, [jobId]);
    return Object.fromEntries(r.map((x) => [s(x.org_id), s(x.body)]));
  }

  /**
   * REPLACES the job's suggestions without a gap (Forge SQL has no transactions): upsert the new set first (a row the
   * lead already decided keeps its state; the reason is refreshed), then delete only keys not in it.
   */
  async saveSuggestions(jobId: string, all: readonly { issueKey: string; reason: string }[]) {
    const seen = new Set<string>();
    const rows = all.filter((r) => !seen.has(r.issueKey) && seen.add(r.issueKey)); // first occurrence of a key wins
    for (const r of rows)
      await this.db.update(`INSERT INTO suggested_exclusion (job_id, issue_key, reason, state) VALUES (?, ?, ?, 'PENDING') ON DUPLICATE KEY UPDATE reason = VALUES(reason)`, [jobId, r.issueKey, r.reason.slice(0, 512)]);
    const keys = [...new Set(rows.map((r) => r.issueKey))];
    if (keys.length) await this.db.update(`DELETE FROM suggested_exclusion WHERE job_id = ? AND issue_key NOT IN (${qs(keys.length)})`, [jobId, ...keys]);
    else await this.db.update(`DELETE FROM suggested_exclusion WHERE job_id = ?`, [jobId]);
  }
  async suggestions(jobId: string) {
    const r = await this.db.query<Row>(`SELECT * FROM suggested_exclusion WHERE job_id = ?`, [jobId]);
    return r
      .map((x) => ({ jobId: s(x.job_id), issueKey: s(x.issue_key), reason: s(x.reason), state: s(x.state) as Suggestion['state'], decidedBy: x.decided_by === null ? null : s(x.decided_by) }))
      .sort((a, b) => compareKeys(a.issueKey, b.issueKey));
  }
  async decideSuggestion(jobId: string, issueKey: string, state: 'ACCEPTED' | 'KEPT', accountId: string) {
    const r = await this.db.query<Row>(`SELECT issue_key FROM suggested_exclusion WHERE job_id = ? AND issue_key = ?`, [jobId, issueKey]);
    if (!r.length) return false;
    await this.db.update(`UPDATE suggested_exclusion SET state = ?, decided_by = ? WHERE job_id = ? AND issue_key = ?`, [state, accountId, jobId, issueKey]);
    return true;
  }

  async saveRefusals(rows: RefusalRow[]) {
    for (const part of chunks(rows, 100))
      await this.db.update(
        `INSERT INTO refusal (storm_id, issue_key, code, detail, score, at_ms) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
         ON DUPLICATE KEY UPDATE code = VALUES(code), detail = VALUES(detail), score = VALUES(score), at_ms = VALUES(at_ms)`,
        part.flatMap((r, i) => [r.stormId, r.issueKey, r.code, r.detail.slice(0, 256), r.score === null || Number.isNaN(r.score) ? null : r.score, Date.now() * 1000 + i]),
      );
  }
  private refusalRow(x: Row): RefusalRow {
    return { stormId: s(x.storm_id), issueKey: s(x.issue_key), code: s(x.code) as RefusalCode, detail: s(x.detail), score: nn(x.score) };
  }
  async refusal(issueKey: string) {
    const r = await this.db.query(`SELECT * FROM refusal WHERE issue_key = ? ORDER BY at_ms DESC LIMIT 1`, [issueKey]);
    return r[0] ? this.refusalRow(r[0]) : null;
  }
  async refusals(stormId: string) {
    const r = await this.db.query(`SELECT * FROM refusal WHERE storm_id = ?`, [stormId]);
    return r.map((x) => this.refusalRow(x));
  }

  async audit(e: AuditEvent) {
    await this.db.update(`INSERT INTO audit_event (at_ms, actor, action, storm_id, detail) VALUES (?, ?, ?, ?, ?)`, [
      e.atMs,
      e.actor,
      e.action,
      e.stormId,
      e.detail.slice(0, 1024),
    ]);
  }
  async auditFor(stormId: string) {
    const r = await this.db.query(`SELECT * FROM audit_event WHERE storm_id = ? ORDER BY at_ms, id`, [stormId]);
    return r.map((x) => ({ atMs: n(x.at_ms), actor: s(x.actor), action: s(x.action), stormId: sn(x.storm_id), detail: s(x.detail) }));
  }

  async getSeed(projectId: string) {
    const r = await this.db.query(`SELECT * FROM seed_progress WHERE project_id = ?`, [projectId]);
    return r[0] ? fromRow<SeedProgress>(r[0], SEED_COLS) : null;
  }
  async putSeed(p: SeedProgress) {
    const ins = insertSql('seed_progress', p, SEED_COLS, 'REPLACE');
    await this.db.update(ins.sql, ins.params);
  }
  async claimSeed(projectId: string, owner: string, nowMs: number, ttlMs: number) {
    // GREATEST(…, lease_until_ms + 1) so a renewal always changes the row (affected = matched).
    const a = await this.db.update(
      `UPDATE seed_progress SET lease_owner = ?, lease_until_ms = GREATEST(?, lease_until_ms + 1)
       WHERE project_id = ? AND (lease_owner = ? OR lease_owner IS NULL OR lease_until_ms <= ?)`,
      [owner, nowMs + ttlMs, projectId, owner, nowMs],
    );
    return a === 1;
  }
  async seedItems(jobId: string) {
    const r = await this.db.query(`SELECT * FROM seed_item WHERE job_id = ?`, [jobId]);
    return r.map((x) => fromRow<SeedItem>(x, SEED_ITEM_COLS));
  }
  async putSeedItem(it: SeedItem) {
    const ins = insertSql('seed_item', it, SEED_ITEM_COLS, 'REPLACE');
    await this.db.update(ins.sql, ins.params);
  }
  async listConfigs() {
    const r = await this.db.query(`SELECT * FROM project_config`);
    return r.map((x) => fromRow<ProjectConfig>(x, CONFIG_COLS));
  }
  async forgetArrivals(projectId: string, issueKeys: readonly string[]) {
    let removed = 0;
    let oldest: number | null = null;
    for (const part of chunks(issueKeys, 100)) {
      const r = await this.db.query<{ m: unknown }>(`SELECT MIN(created_ms) AS m FROM request_seen WHERE project_id = ? AND issue_key IN (${qs(part.length)})`, [projectId, ...part]);
      const m = nn(r[0]?.m);
      if (m !== null) oldest = oldest === null ? m : Math.min(oldest, m);
      removed += await this.db.update(`DELETE FROM request_seen WHERE project_id = ? AND issue_key IN (${qs(part.length)})`, [projectId, ...part]);
    }
    if (removed && oldest !== null) await this.rebuildBuckets(projectId, oldest);
    return removed;
  }
  async prune(bucketsBeforeMs: number, ledgerBeforeMs: number) {
    const buckets = await this.db.update(`DELETE FROM velocity_bucket WHERE minute_ms < ?`, [bucketsBeforeMs]);
    const ledger = await this.db.update(`DELETE FROM request_seen WHERE created_ms < ?`, [ledgerBeforeMs]);
    return { buckets, ledger };
  }
}
