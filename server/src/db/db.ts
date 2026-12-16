import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 数据库接口（《服务器架构与验收》1.1：所有模块通过仓储层读写，不直接拼 SQL）。
 * 两个实现：PGlite（本地开发和测试）、pg（正式部署，设置 DATABASE_URL 时使用）。
 * int8 / numeric 列统一转成 JS number（游戏内数值远小于 2^53）。
 */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** 在一个事务里执行；fn 抛错时回滚并把错误继续抛出。 */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  snapshotArchive?:()=>Promise<Blob>;
  close(): Promise<void>;
}

export type DbConfig = { kind: 'pglite'; dataDir: string | null } | { kind: 'postgres'; url: string };

function detectRepoRoot(): string {
  if (process.env.XJ_REPO_ROOT) return resolve(process.env.XJ_REPO_ROOT);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'server', 'migrations'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

export const REPO_ROOT = detectRepoRoot();

/** DATABASE_URL → PostgreSQL；否则 PGlite，数据目录取 DATA_DIR，默认 <仓库>/data/pglite。 */
export function dbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DbConfig {
  if (env.DATABASE_URL) return { kind: 'postgres', url: env.DATABASE_URL };
  return { kind: 'pglite', dataDir: env.DATA_DIR ?? join(REPO_ROOT, 'data', 'pglite') };
}

export async function openDb(cfg: DbConfig): Promise<Db> {
  if (cfg.kind === 'postgres') {
    const { openPostgres } = await import('./postgres');
    return openPostgres(cfg.url);
  }
  const { openPglite } = await import('./pglite');
  return openPglite(cfg.dataDir);
}
