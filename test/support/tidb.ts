/** Opt-in TiDB connection for the SQL store tests: FLOODGATE_TIDB_URL=mysql://root@127.0.0.1:4000 (a pingcap/tidb container). */
import { createConnection, type Connection } from 'mysql2/promise';
import { MIGRATIONS } from '../../src/sql/migrations';
import type { SqlExec } from '../../src/store/sql';

export const TIDB_URL = process.env.FLOODGATE_TIDB_URL ?? '';

export async function freshTidb(): Promise<{ exec: SqlExec; close: () => Promise<void> }> {
  const admin: Connection = await createConnection({ uri: TIDB_URL });
  const db = `floodgate_t${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.end();
  const c = await createConnection({ uri: TIDB_URL, database: db, supportBigNumbers: true, bigNumberStrings: false });
  for (const [, ddl] of MIGRATIONS) await c.query(ddl);
  const exec: SqlExec = {
    async query<T>(q: string, params: unknown[] = []) {
      const [rows] = await c.query(q, params);
      return rows as T[];
    },
    async update(q: string, params: unknown[] = []) {
      const [r] = await c.query(q, params);
      return (r as { affectedRows: number }).affectedRows;
    },
  };
  return {
    exec,
    close: async () => {
      await c.query(`DROP DATABASE ${db}`);
      await c.end();
    },
  };
}
