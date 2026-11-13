/**
 * Arrival ledger: every service-desk request is recorded once (INSERT IGNORE on issue id), so the trigger, the
 * reconcile pass and a retried delivery can all feed it without double counting. Velocity is counted exactly from
 * request_seen.created_ms; minute buckets only feed the baseline and gauge history.
 */
import { sql } from '@forge/sql';
import type { UpdateQueryResponse } from '@forge/sql';

export interface Arrival {
  issueId: string;
  issueKey: string;
  projectId: string;
  serviceKey: string;
  createdMs: number;
  reporterId: string;
  isCustomer: boolean;
  via: 'trigger' | 'reconcile' | 'backfill';
}

/** Returns true when this call inserted the row (first sighting). */
export async function recordArrival(a: Arrival, nowMs = Date.now()): Promise<boolean> {
  const r = await sql
    .prepare<UpdateQueryResponse>(
      `INSERT IGNORE INTO request_seen (issue_id, issue_key, project_id, service_key, created_ms, seen_ms, reporter_id, is_customer, via)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bindParams(a.issueId, a.issueKey, a.projectId, a.serviceKey, a.createdMs, nowMs, a.reporterId, a.isCustomer, a.via)
    .execute();
  const inserted = r.rows.affectedRows === 1;
  if (inserted) {
    const minute = Math.floor(a.createdMs / 60_000) * 60_000;
    await sql
      .prepare<UpdateQueryResponse>(
        `INSERT INTO velocity_bucket (project_id, service_key, minute_ms, n) VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE n = n + 1`,
      )
      .bindParams(a.projectId, a.serviceKey, minute)
      .execute();
  }
  return inserted;
}

/** Exact v_W per service for a project at `atMs`. */
export async function velocities(projectId: string, atMs: number, windowMs: number): Promise<Record<string, number>> {
  const r = await sql
    .prepare<{ service_key: string; n: number }>(
      `SELECT service_key, COUNT(*) AS n FROM request_seen WHERE project_id = ? AND created_ms > ? AND created_ms <= ? GROUP BY service_key`,
    )
    .bindParams(projectId, atMs - windowMs, atMs)
    .execute();
  return Object.fromEntries(r.rows.map((x) => [x.service_key, Number(x.n)]));
}
