import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { openPostgres } from '../src/db/postgres';

const opened: Db[] = [];
afterEach(async () => {
  for (const d of opened.splice(0)) await d.close().catch(() => {});
});

async function memDb(): Promise<Db> {
  const db = await openDb({ kind: 'pglite', dataDir: null });
  opened.push(db);
  return db;
}

describe('db', () => {
  it('migrations run once and record versions', async () => {
    const db = await memDb();
    expect(await runMigrations(db)).toEqual([1]);
    expect(await runMigrations(db)).toEqual([]);
    const rows = await db.query<{ version: number }>('select version from schema_migrations');
    expect(rows.map((r) => r.version)).toEqual([1]);
  });

  it('tx rolls back on throw', async () => {
    const db = await memDb();
    await runMigrations(db);
    const now = Date.now();
    await expect(
      db.tx(async (q) => {
        await q.query(`insert into account (email, password_hash, created_at, updated_at) values ('a@b.c', 'x', $1, $1)`, [now]);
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
  });

  it('postgres adapter works over pglite-socket', async () => {
    const pgl = new PGlite();
    const server = new PGLiteSocketServer({ db: pgl, port: 0, host: '127.0.0.1' });
    await server.start();
    const conn = server.getServerConn();
    const db = await openPostgres(`postgres://postgres:postgres@${conn}/postgres?sslmode=disable`);
    try {
      expect(await runMigrations(db)).toEqual([1]);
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
