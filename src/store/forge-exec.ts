/** Forge SQL adapter for SqlStore. The only file that imports @forge/sql for the core flow. */
import { sql } from '@forge/sql';
import type { UpdateQueryResponse } from '@forge/sql';
import type { SqlExec } from './sql';

export const forgeExec: SqlExec = {
  async query<T>(q: string, params: unknown[] = []): Promise<T[]> {
    const r = await sql.prepare<Record<string, unknown>>(q).bindParams(...(params as never[])).execute();
    return r.rows as T[];
  },
  async update(q: string, params: unknown[] = []): Promise<number> {
    const r = await sql.prepare<UpdateQueryResponse>(q).bindParams(...(params as never[])).execute();
    return r.rows.affectedRows;
  },
};
