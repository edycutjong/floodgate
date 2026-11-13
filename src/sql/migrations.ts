/**
 * Forge SQL schema, as append-only named migrations (never edit a shipped one; add a new one). Applied by
 * `ensureSchema()`: on install via the seed-queue consumer (DDL is rate-limited, so it runs async with retry) and lazily
 * by any handler that finds it missing.
 */
import { migrationRunner } from '@forge/sql';

export const MIGRATIONS: [name: string, ddl: string][] = [
  [
    'v001_project_config',
    `CREATE TABLE IF NOT EXISTS project_config (
      project_id VARCHAR(32) PRIMARY KEY,
      project_key VARCHAR(32) NOT NULL,
      window_min INT NOT NULL DEFAULT 15,
      k_mult DECIMAL(5,2) NOT NULL DEFAULT 5.00,
      n_min INT NOT NULL DEFAULT 12,
      s_fold DECIMAL(4,3) NOT NULL DEFAULT 0.220,
      s_near DECIMAL(4,3) NOT NULL DEFAULT 0.200,
      s_fold_floor DECIMAL(4,3) NOT NULL DEFAULT 0.220,
      s_text_min DECIMAL(4,3) NOT NULL DEFAULT 0.160,
      link_type_name VARCHAR(64) NOT NULL DEFAULT 'Problem/Incident',
      demo_compression INT NULL,
      last_reconcile_at BIGINT NULL,
      reconcile_inflight_until BIGINT NULL,
      updated_at BIGINT NOT NULL
    )`,
  ],
  [
    'v002_request_seen',
    `CREATE TABLE IF NOT EXISTS request_seen (
      issue_id VARCHAR(32) PRIMARY KEY,
      issue_key VARCHAR(32) NOT NULL,
      project_id VARCHAR(32) NOT NULL,
      service_key VARCHAR(64) NOT NULL,
      created_ms BIGINT NOT NULL,
      seen_ms BIGINT NOT NULL,
      reporter_id VARCHAR(128) NOT NULL,
      is_customer BOOLEAN NOT NULL,
      via VARCHAR(16) NOT NULL,
      INDEX ix_proj_created (project_id, created_ms),
      INDEX ix_proj_service_created (project_id, service_key, created_ms)
    )`,
  ],
  [
    'v003_velocity_bucket',
    `CREATE TABLE IF NOT EXISTS velocity_bucket (
      project_id VARCHAR(32) NOT NULL,
      service_key VARCHAR(64) NOT NULL,
      minute_ms BIGINT NOT NULL,
      n INT NOT NULL,
      PRIMARY KEY (project_id, service_key, minute_ms)
    )`,
  ],
  [
    'v004_spike_probe',
    `CREATE TABLE IF NOT EXISTS spike_probe (
      probe_id VARCHAR(64) NOT NULL,
      step VARCHAR(64) NOT NULL,
      ok BOOLEAN NOT NULL,
      ms INT NOT NULL,
      detail VARCHAR(1024) NOT NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (probe_id, step)
    )`,
  ],
  [
    'v005_config_columns',
    `ALTER TABLE project_config
      ADD COLUMN baseline_days INT NOT NULL DEFAULT 7,
      ADD COLUMN pending_transition VARCHAR(64) NULL,
      ADD COLUMN done_transition VARCHAR(64) NULL,
      ADD COLUMN parent_issue_type_id VARCHAR(32) NULL,
      ADD COLUMN org_field_id VARCHAR(64) NULL,
      ADD COLUMN minutes_per_request DECIMAL(5,1) NOT NULL DEFAULT 5.0`,
  ],
  ['v006_request_seen_orgs', `ALTER TABLE request_seen ADD COLUMN org_ids VARCHAR(512) NOT NULL DEFAULT ''`],
  [
    'v007_storm',
    `CREATE TABLE IF NOT EXISTS storm (
      storm_id VARCHAR(36) PRIMARY KEY,
      project_id VARCHAR(32) NOT NULL,
      service_key VARCHAR(64) NOT NULL,
      t0_ms BIGINT NOT NULL,
      detected_ms BIGINT NOT NULL,
      subsided_ms BIGINT NULL,
      peak_v INT NOT NULL,
      threshold INT NOT NULL,
      baseline DECIMAL(8,3) NOT NULL,
      activity VARCHAR(16) NOT NULL,
      phase VARCHAR(16) NOT NULL DEFAULT 'OPEN',
      active_key VARCHAR(100) NULL,
      parent_key VARCHAR(32) NULL,
      fix_note TEXT NULL,
      is_demo BOOLEAN NOT NULL DEFAULT FALSE,
      writer_job VARCHAR(36) NULL,
      writer_owner VARCHAR(64) NULL,
      writer_until_ms BIGINT NULL,
      UNIQUE KEY uq_active (active_key),
      INDEX ix_proj_detected (project_id, detected_ms),
      INDEX ix_parent (parent_key)
    )`,
  ],
  [
    'v008_fold_job',
    `CREATE TABLE IF NOT EXISTS fold_job (
      job_id VARCHAR(36) PRIMARY KEY,
      storm_id VARCHAR(36) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      fingerprint VARCHAR(80) NOT NULL,
      status VARCHAR(16) NOT NULL,
      proposed_by VARCHAR(16) NULL,
      approved_by VARCHAR(128) NULL,
      approved_ms BIGINT NULL,
      reply_canonical TEXT NOT NULL,
      heartbeat_ms BIGINT NULL,
      paused_by VARCHAR(128) NULL,
      started_ms BIGINT NULL,
      finished_ms BIGINT NULL,
      n_total INT NOT NULL,
      n_done INT NOT NULL DEFAULT 0,
      n_skipped INT NOT NULL DEFAULT 0,
      n_failed INT NOT NULL DEFAULT 0,
      resume_at_ms BIGINT NULL,
      preview_id VARCHAR(36) NULL,
      cascade_guard VARCHAR(36) NULL,
      rev INT NOT NULL DEFAULT 0,
      UNIQUE KEY uq_storm_kind_fp (storm_id, kind, fingerprint),
      UNIQUE KEY uq_cascade (cascade_guard),
      INDEX ix_status (status)
    )`,
  ],
  [
    'v009_fold_item',
    `CREATE TABLE IF NOT EXISTS fold_item (
      job_id VARCHAR(36) NOT NULL,
      issue_key VARCHAR(32) NOT NULL,
      org_ids VARCHAR(512) NOT NULL DEFAULT '',
      step VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      post_status VARCHAR(64) NULL,
      post_updated_ms BIGINT NULL,
      skip_reason VARCHAR(64) NULL,
      attempts INT NOT NULL DEFAULT 0,
      last_error VARCHAR(512) NULL,
      comment_id VARCHAR(32) NULL,
      unknown_op VARCHAR(16) NULL,
      unknown_at_ms BIGINT NULL,
      updated_ms BIGINT NOT NULL,
      PRIMARY KEY (job_id, issue_key),
      INDEX ix_job_step (job_id, step)
    )`,
  ],
  [
    'v010_preview_snapshot',
    `CREATE TABLE IF NOT EXISTS preview_snapshot (
      preview_id VARCHAR(36) PRIMARY KEY,
      storm_id VARCHAR(36) NOT NULL,
      created_ms BIGINT NOT NULL,
      service_set VARCHAR(512) NOT NULL,
      centroid_version VARCHAR(32) NOT NULL,
      t0_ms BIGINT NOT NULL,
      rows_json MEDIUMTEXT NOT NULL,
      INDEX ix_storm_created (storm_id, created_ms)
    )`,
  ],
  ['v011_folded_request', `CREATE TABLE IF NOT EXISTS folded_request (issue_key VARCHAR(32) PRIMARY KEY, job_id VARCHAR(36) NOT NULL, INDEX ix_job (job_id))`],
  ['v012_reply_variant', `CREATE TABLE IF NOT EXISTS reply_variant (job_id VARCHAR(36) NOT NULL, org_id VARCHAR(32) NOT NULL, body TEXT NOT NULL, PRIMARY KEY (job_id, org_id))`],
  [
    'v013_refusal',
    `CREATE TABLE IF NOT EXISTS refusal (
      storm_id VARCHAR(36) NOT NULL,
      issue_key VARCHAR(32) NOT NULL,
      code VARCHAR(16) NOT NULL,
      detail VARCHAR(256) NOT NULL,
      score DECIMAL(4,3) NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (storm_id, issue_key),
      INDEX ix_key_at (issue_key, at_ms)
    )`,
  ],
  [
    'v014_audit_event',
    `CREATE TABLE IF NOT EXISTS audit_event (
      id BIGINT AUTO_RANDOM PRIMARY KEY,
      at_ms BIGINT NOT NULL,
      actor VARCHAR(128) NOT NULL,
      action VARCHAR(48) NOT NULL,
      storm_id VARCHAR(36) NULL,
      detail VARCHAR(1024) NOT NULL,
      INDEX ix_storm_at (storm_id, at_ms)
    )`,
  ],
  [
    'v015_seed_progress',
    `CREATE TABLE IF NOT EXISTS seed_progress (
      project_id VARCHAR(32) PRIMARY KEY,
      seed_job_id VARCHAR(36) NOT NULL,
      step VARCHAR(16) NOT NULL,
      failed_step VARCHAR(16) NULL,
      done_count INT NOT NULL DEFAULT 0,
      total INT NOT NULL DEFAULT 0,
      last_error TEXT NULL,
      started_ms BIGINT NOT NULL,
      clock_start_ms BIGINT NULL,
      plan_json MEDIUMTEXT NULL,
      state_json MEDIUMTEXT NOT NULL,
      lease_owner VARCHAR(64) NULL,
      lease_until_ms BIGINT NOT NULL DEFAULT 0,
      updated_ms BIGINT NOT NULL
    )`,
  ],
  [
    'v016_seed_item',
    `CREATE TABLE IF NOT EXISTS seed_item (
      job_id VARCHAR(36) NOT NULL,
      row_id VARCHAR(16) NOT NULL,
      issue_key VARCHAR(32) NULL,
      state VARCHAR(8) NOT NULL,
      at_ms BIGINT NOT NULL,
      PRIMARY KEY (job_id, row_id)
    )`,
  ],
  ['v017_velocity_bucket_minute', `CREATE INDEX ix_minute ON velocity_bucket (minute_ms)`],
  ['v018_request_seen_created', `CREATE INDEX ix_created ON request_seen (created_ms)`],
  [
    'v019_suggested_exclusion',
    `CREATE TABLE IF NOT EXISTS suggested_exclusion (
      job_id VARCHAR(36) NOT NULL,
      issue_key VARCHAR(32) NOT NULL,
      reason VARCHAR(512) NOT NULL,
      state VARCHAR(8) NOT NULL DEFAULT 'PENDING',
      decided_by VARCHAR(64) NULL,
      PRIMARY KEY (job_id, issue_key)
    )`,
  ],
];

let applied = false;

export async function ensureSchema(): Promise<string[]> {
  if (applied) return [];
  let runner = migrationRunner;
  for (const [name, ddl] of MIGRATIONS) runner = runner.enqueue(name, ddl);
  const done = await runner.run();
  applied = true;
  return done;
}
