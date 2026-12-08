import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, type Db } from './db';

export const MIGRATIONS_DIR = join(REPO_ROOT, 'server', 'migrations');

/**
 * 按编号顺序执行迁移脚本（`NNNN_说明.sql`，《服务器架构与验收》第 5 章）。
 * 已执行的编号记在 schema_migrations；每个文件一个事务。返回本次执行的编号。
 */
export async function runMigrations(db: Db, dir: string = MIGRATIONS_DIR): Promise<number[]> {
  await db.exec(`create table if not exists schema_migrations (version int primary key, applied_at bigint not null)`);
  const done = new Set((await db.query<{ version: number }>(`select version from schema_migrations`)).map((r) => r.version));
  const files = readdirSync(dir)
    .map((f) => ({ f, m: /^(\d{4})_.+\.sql$/.exec(f) }))
    .filter((x): x is { f: string; m: RegExpExecArray } => !!x.m)
    .map((x) => ({ file: x.f, version: Number(x.m[1]) }))
    .sort((a, b) => a.version - b.version);
  const applied: number[] = [];
  for (const { file, version } of files) {
    if (done.has(version)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    await db.tx(async (q) => {
      await q.exec(sql);
      await q.query(`insert into schema_migrations (version, applied_at) values ($1, $2)`, [version, Date.now()]);
    });
    applied.push(version);
  }
  return applied;
}
