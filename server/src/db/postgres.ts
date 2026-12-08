import pg from 'pg';
import type { Db, Queryable } from './db';

const toNumber = (v: string) => Number(v);
const INT8 = 20;
const NUMERIC = 1700;

/** 正式部署：node-postgres 连接池。int8 / numeric 转成 number，与 PGlite 实现保持一致。 */
export async function openPostgres(url: string): Promise<Db> {
  const typeParser = (oid: number, format?: string) => {
    if (oid === INT8 || oid === NUMERIC) return toNumber;
    return pg.types.getTypeParser(oid, format as 'text');
  };
  const pool = new pg.Pool({ connectionString: url, types: { getTypeParser: typeParser as typeof pg.types.getTypeParser } });
  const wrap = (c: pg.Pool | pg.PoolClient): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      const r = await c.query(sql, params);
      return r.rows as T[];
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });
  return {
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const r = await fn(wrap(client));
        await client.query('commit');
        return r;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
