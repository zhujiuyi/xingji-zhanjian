import pg from 'pg';
import type { Db, Queryable } from './db';
import { rollbackTxAttempt, runTxAttempt } from './txRetry';

const toNumber = (v: string) => Number(v);

/** 一笔事务最多尝试几次（工程决定 23） */
export const TX_MAX_ATTEMPTS = 3;
/** 可以整笔重试的错误：死锁 40P01、序列化失败 40001 */
export function isRetryableTxError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === '40P01' || code === '40001';
}
const INT8 = 20;
const NUMERIC = 1700;

/** 正式部署：node-postgres 连接池。int8 / numeric 转成 number，与 PGlite 实现保持一致。 */
export async function openPostgres(url: string): Promise<Db> {
  const typeParser = (oid: number, format?: string) => {
    if (oid === INT8 || oid === NUMERIC) return toNumber;
    return pg.types.getTypeParser(oid, format as 'text');
  };
  const pool = new pg.Pool({ connectionString: url, types: { getTypeParser: typeParser as typeof pg.types.getTypeParser } });
  // 数据库重启会断开空闲连接。连接池会移除断开的连接，后续查询重连并由健康检查报告可用性。
  pool.on('error', (error) => console.error(`PostgreSQL 空闲连接断开：${error.message}`));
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
      // M6 任务 24（工程决定 23）：死锁（40P01）或序列化失败（40001）整笔重试，最多 3 次
      // 工程决定 32：每次尝试在独立上下文里跑，重试前撤销失败那次里收集的进程内副作用（Effects 等，见 txRetry.ts）
      for (let attempt = 1; ; attempt++) {
        const client = await pool.connect();
        const resets: (() => void)[] = [];
        try {
          await client.query('begin');
          const r = await runTxAttempt(resets, () => fn(wrap(client)));
          await client.query('commit');
          return r;
        } catch (e) {
          await client.query('rollback').catch(() => {});
          if (attempt < TX_MAX_ATTEMPTS && isRetryableTxError(e)) {
            rollbackTxAttempt(resets);
            continue;
          }
          throw e;
        } finally {
          client.release();
        }
      }
    },
    close: () => pool.end(),
  };
}
