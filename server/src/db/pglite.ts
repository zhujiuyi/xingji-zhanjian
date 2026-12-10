import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PGlite, types } from '@electric-sql/pglite';
import type { Db, Queryable } from './db';

const toNumber = (v: string) => Number(v);

/**
 * PGlite（WASM 版 PostgreSQL）。dataDir 为 null 时是内存库（单元测试用）。
 * PGlite 只创建最后一级目录，所以先递归创建上级目录。
 * PGlite 是单连接：事务之间由它内部排队，不会交错。
 */
export async function openPglite(dataDir: string | null): Promise<Db> {
  if (dataDir) mkdirSync(dirname(dataDir), { recursive: true });
  const pg = new PGlite(dataDir ?? undefined, {
    parsers: { [types.INT8]: toNumber, [types.NUMERIC]: toNumber },
  });
  await pg.waitReady;
  const wrap = (q: { query: PGlite['query']; exec: PGlite['exec'] }): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      const r = await q.query<T>(sql, params as unknown[] | undefined);
      return r.rows;
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });
  const base = wrap(pg);
  return {
    ...base,
    tx: (fn) => pg.transaction((t) => fn(wrap(t as unknown as PGlite))),
    snapshotArchive:()=>pg.dumpDataDir('gzip'),
    close: () => pg.close(),
  };
}
