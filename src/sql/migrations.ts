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
