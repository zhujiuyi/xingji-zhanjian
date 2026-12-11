import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { openDb, type Db } from '../src/db/db';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate';
import { openPostgres } from '../src/db/postgres';

const opened: Db[] = [];
afterEach(async () => {
  for (const d of opened.splice(0)) await d.close().catch(() => {});
});

/** 迁移目录里的全部编号（M2 起每个任务各加一个文件）。 */
function allMigrationVersions(): number[] {
  return readdirSync(MIGRATIONS_DIR)
    .map((f) => /^(\d{4})_.+\.sql$/.exec(f))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
}

async function memDb(): Promise<Db> {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  opened.push(db);
  return db;
}

describe('db', () => {
  it('migrations run once and record versions', async () => {
    const db = await memDb();
    const all = allMigrationVersions();
    expect(all.slice(0, 2)).toEqual([1, 2]);
    expect(await runMigrations(db)).toEqual(all);
    expect(await runMigrations(db)).toEqual([]);
    const rows = await db.query<{ version: number }>('select version from schema_migrations order by version');
    expect(rows.map((r) => r.version)).toEqual(all);
  });

  it('tx rolls back on throw', async () => {
    const db = await memDb();
    await runMigrations(db);
    const now = Date.now();
    await expect(
      db.tx(async (q) => {
        await q.query(`insert into account (username, password_hash, created_at, updated_at) values ('a@b.c', 'x', $1, $1)`, [now]);
        throw new Error('故意失败');
      }),
    ).rejects.toThrow('故意失败');
    expect(await db.query('select * from account')).toHaveLength(0);
  });

  it('bigint columns come back as numbers', async () => {
    const db = await memDb();
    await runMigrations(db);
    await db.query(`insert into wallet (owner_type, owner_id, balance) values ('character', 1, 9007199254740)`);
    const [w] = await db.query<{ balance: unknown; owner_id: unknown }>('select balance, owner_id from wallet');
    expect(w.balance).toBe(9007199254740);
    expect(typeof w.owner_id).toBe('number');
  });

  it('pglite data survives reopen', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'xj-')), 'nested', 'pg');
    const a = await openDb({ kind: 'pglite', dataDir: dir });
    await runMigrations(a);
    await a.query(`insert into wallet (owner_type, owner_id, balance) values ('character', 7, 123)`);
    await a.close();
    const b = await openDb({ kind: 'pglite', dataDir: dir });
    opened.push(b);
    expect(await runMigrations(b)).toEqual([]);
    const [w] = await b.query<{ balance: number }>('select balance from wallet where owner_id = 7');
    expect(w.balance).toBe(123);
  }, 180_000); // 落盘的 PGlite 要跑两遍全部迁移（M6 后 45 个），全量并行时较慢

  it('postgres adapter works over pglite-socket', async () => {
    const pgl = new PGlite();
    const server = new PGLiteSocketServer({ db: pgl, port: 0, host: '127.0.0.1' });
    await server.start();
    const conn = server.getServerConn();
    const db = await openPostgres(`postgres://postgres:postgres@${conn}/postgres?sslmode=disable`);
    try {
      expect(await runMigrations(db)).toEqual(allMigrationVersions());
      await db.tx(async (q) => {
        await q.query(`insert into wallet (owner_type, owner_id, balance) values ('character', 2, 5)`);
      });
      const [w] = await db.query<{ balance: number }>('select balance from wallet');
      expect(w.balance).toBe(5);
    } finally {
      await db.close();
      await server.stop();
      await pgl.close();
    }
  });
});
