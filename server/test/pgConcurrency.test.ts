import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf } from '../src/audit/index';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, lockWallets } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

/**
 * M6 任务 24（工程决定 23、拍板 8）：PostgreSQL 实库上的并发测试。没有 DATABASE_URL 时整组跳过。
 * 注意：会在 DATABASE_URL 指向的库里跑迁移、建角色，请用专门的测试库。
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('M6 PostgreSQL 并发（任务 24）', () => {
  let db: Db;
  let game: GameServer;
  beforeAll(async () => {
    db = await openDb({ kind: 'postgres', url: url! });
    game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(71), log: () => {} });
    await game.start();
  });
  afterAll(async () => {
    await game?.shutdown();
    await db?.close();
  });

  it('cross region trades do not deadlock', async () => {
    const a = await makePlayer(game, `并发甲${Date.now() % 1e8}`);
    const b = await makePlayer(game, `并发乙${Date.now() % 1e8}`);
    await db.tx((q) => addBalance(q, 'character', a.characterId, 1_000_000, 'F10'));
    await db.tx((q) => addBalance(q, 'character', b.characterId, 1_000_000, 'F10'));
    // 两笔方向相反的转账同时进行 50 轮：统一加锁顺序（钱包键升序）下不会死锁；偶发的序列化失败整笔重试
    const transfer = (from: number, to: number) =>
      db.tx(async (q) => {
        await lockWallets(q, [
          { ownerType: 'character', ownerId: from },
          { ownerType: 'character', ownerId: to },
        ]);
        await addBalance(q, 'character', from, -100, 'T', { type: 'test', id: from });
        await addBalance(q, 'character', to, 100, 'T', { type: 'test', id: from });
      });
    await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? transfer(a.characterId, b.characterId) : transfer(b.characterId, a.characterId))));
    expect((await balanceOf(db, 'character', a.characterId)) + (await balanceOf(db, 'character', b.characterId))).toBe(2_000_000);
  }, 60_000);

  it('late commit is audited next round', async () => {
    const c = await makePlayer(game, `晚提交${Date.now() % 1e8}`);
    // 一笔事务先写流水但迟迟不提交；这期间跑的审计只核对水位之前的流水
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let wrote!: () => void;
    const written = new Promise<void>((r) => (wrote = r));
    const slow = db.tx(async (q) => {
      await addBalance(q, 'character', c.characterId, 12_345, 'F10');
      wrote();
      await gate;
    });
    await written;
    const r1 = await auditOf(game).audit.run(Date.now());
    expect(r1.alerts).toEqual([]);
    release();
    await slow;
    const [row] = await db.query<{ id: number }>(`select max(id) as id from wallet_ledger where wallet_key like $1`, [`character:${c.characterId}%`]);
    const r2 = await auditOf(game).audit.run(Date.now());
    expect(r2.alerts).toEqual([]);
    expect(r2.checkedTo.wallet).toBeGreaterThanOrEqual(Number(row.id));
    expect(r1.checkedTo.wallet).toBeLessThan(Number(row.id));
  }, 60_000);
});
