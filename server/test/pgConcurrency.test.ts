import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf } from '../src/audit/index';
import { Effects } from '../src/contract/common';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf, lockWallets } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { marketOf } from '../src/market/index';
import { marketRegionOf } from '../src/market/regions';
import { spawnLocator } from '../src/world/worldInfo';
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

  it('settles two simultaneous purchases against a real player order', async () => {
    const seller = (await makePlayer(game, '并发卖家')).characterId;
    const buyerA = (await makePlayer(game, '并发买家甲')).characterId;
    const buyerB = (await makePlayer(game, '并发买家乙')).characterId;
    await db.tx(async (q) => {
      for (const id of [seller, buyerA, buyerB]) await addBalance(q, 'character', id, 50_000, 'F10');
    });
    const market = marketOf(game).market;
    const typeKey = 'standard_ammo_box';
    const stationId = spawnLocator(map)('xuanqiong').stationId;
    const itemId = await game.assets.grant(seller, typeKey, 2, stationId, 'GM');
    const [book] = await db.query<{ buy: number; sell: number }>(`select max(price) filter (where is_buy) as buy,
      min(price) filter (where not is_buy) as sell from market_order where region_id=$1 and type_key=$2 and state='open'`,
    [marketRegionOf(map, stationId), typeKey]);
    const price = Math.floor((book.buy + book.sell) / 2);
    expect(price).toBeGreaterThan(book.buy);
    expect(price).toBeLessThan(book.sell);
    const order = await market.place(seller, { typeKey, stationId, itemId, price, quantity: 2, durationDays: 1, isBuy: false });
    expect(order).toMatchObject({ filled: 0, restingOrderId: expect.any(Number) });
    const request = { typeKey, isBuy: true, limitPrice: price, quantity: 1 };
    const fills = await Promise.all([market.instant(buyerA, request), market.instant(buyerB, request)]);
    expect(fills).toEqual([expect.objectContaining({ filled: 1 }), expect.objectContaining({ filled: 1 })]);
    const tradeRows = await db.query('select buyer_id,qty,price from market_trade where seller_id=$1 order by buyer_id', [seller]);
    expect(tradeRows).toEqual([buyerA, buyerB].map((buyer_id) => ({ buyer_id, qty: 1, price })));
    const items = await db.query(`select owner_id,sum(quantity)::int as qty from item where owner_type='character'
      and owner_id=any($1::bigint[]) and location_type='hangar' and location_id=$2 and type_key=$3 group by owner_id order by owner_id`,
      [[buyerA, buyerB], stationId, typeKey]);
    expect(items).toEqual([buyerA, buyerB].map((owner_id) => ({ owner_id, qty: 1 })));
    expect((await auditOf(game).audit.run(Date.now())).alerts).toEqual([]);
  });

  it('retried tx collects effects once', async () => {
    // 工程决定 32：第一次尝试收集了通知后遇到序列化失败（40001）整笔重试，提交后只发一次
    const fx = new Effects();
    fx.note(1, 'normal', '事务前');
    let n = 0;
    await db.tx(async (q) => {
      await q.query('select 1');
      fx.note(1, 'normal', '事务内');
      fx.push(1, 'wallet');
      if (++n === 1) throw Object.assign(new Error('模拟序列化失败'), { code: '40001' });
    });
    expect(n).toBe(2);
    const notes: string[] = [];
    const pushes: string[][] = [];
    fx.flush({ notify: (_c: number, _l: string, t: string) => notes.push(t), push: (_c: number, k: string[]) => pushes.push(k) } as unknown as GameServer);
    expect(notes).toEqual(['事务前', '事务内']);
    expect(pushes).toEqual([['wallet']]);
  });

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
