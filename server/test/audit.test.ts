import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigPack, ItemType } from '@xj/shared/config/types';
import type { ContractCreatePayload } from '@xj/shared/econ/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { auditOf, econReport, itemReport, runDailyIfDue, runDailyMaintenance } from '../src/audit/index';
import { lastDailyDay, openAlerts, resolveAlertsOf } from '../src/audit/auditRepo';
import { contractsOf } from '../src/contract/index';
import { openDb, type Db } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { ledger } from '../src/db/repos/itemRepo';
import { shipById, updateShip } from '../src/db/repos/shipRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { isTradeFrozen, setTradeFrozen } from '../src/economy/frozen';
import { GameServer } from '../src/game';
import { industryOf } from '../src/industry/index';
import { marketOf } from '../src/market/index';
import { miningOf } from '../src/mining/index';
import type { AsteroidEntity } from '../src/space/entity';
import { DAY_MS, dayOf } from '../src/util/scheduler';
import { makePlayer, map, tickN } from './gameHelpers';
import { pack, seededRng } from './helpers';

// 出生站砺锋（京畿疆，带市场、工业服务）
const HOME = 60_000_024;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);

// 测试物品：NPC 不经营，订单簿里只有玩家的单
const tw: ItemType = { key: 'tw', category: 'material', volume: 1, basePrice: 10, stackable: true, icon: 'tw', npcTrade: 'none', tradable: true };
const testPack: ConfigPack = { ...pack, items: { ...pack.items, tw }, names: { ...pack.names, tw: '测试件' } };

let clock = T0;
let game: GameServer | null = null;
let db: Db | null = null;
afterEach(async () => {
  if (game) await game.shutdown();
  if (db) await db.close();
  game = null;
  db = null;
});

async function setup(p: ConfigPack = pack, t0 = T0) {
  clock = t0;
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: p, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
  return { g: game, db };
}

let seq = 0;
async function player(g: GameServer, coins = 50_000_000): Promise<number> {
  const { characterId } = await makePlayer(g, `审计${++seq}`);
  if (coins) await addBalance(g.db, 'character', characterId, coins, 'F10', undefined, clock);
  return characterId;
}

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string') throw new Error(`失败：${JSON.stringify(r)}`);
  return r as T;
};

/** 新角色：组装出生送的掘蚁、装两个采矿器、换乘，放到新手星系一颗小行星旁边（同 mining.test）。 */
async function minerInSpace(g: GameServer) {
  const { characterId: charId } = await makePlayer(g, `矿工${++seq}`);
  const station = (await g.characterOf(charId)).clone_base_station_id;
  const hangar = () => g.db.query<ItemRow>(`select * from item where owner_id = $1 and location_type = 'hangar' and location_id = $2 order by id`, [charId, station]);
  const items = await hangar();
  const { shipId } = ok(await g.assets.assemble(charId, items.find((i) => i.type_key === 'mining_ant')!.id));
  ok(await g.fitting.fit(charId, shipId, items.find((i) => i.type_key === 'miner_std')!.id, { kind: 'weapon', index: 0 }));
  ok(await g.fitting.fit(charId, shipId, (await hangar()).find((i) => i.type_key === 'miner_std')!.id, { kind: 'weapon', index: 1 }));
  ok(await g.fitting.board(charId, shipId));
  const systemId = map.stations[station].systemId;
  const sys = g.universe.activate(systemId);
  const ast = [...sys.entities.values()].find((e): e is AsteroidEntity => e.kind === 'asteroid')!;
  const pos = { x: ast.pos.x - ast.radius - 2_000, y: ast.pos.y, z: ast.pos.z };
  await updateShip(g.db, shipId, { station_id: null, space_state: 'active', system_id: systemId, pos_x: pos.x, pos_y: pos.y, pos_z: pos.z });
  await g.loadModules(shipId);
  const ship = g.placeInSpace((await shipById(g.db, shipId))!, pos);
  await miningOf(g).idle();
  return { sys, ship, ast };
}

/** 在某站机库发放 product 的蓝图原件和配方材料，返回蓝图物品编号。 */
async function stock(g: GameServer, charId: number, product: string): Promise<number> {
  for (const [k, n] of Object.entries(pack.recipes[product].inputs)) await g.assets.grant(charId, k, n, HOME, 'GM');
  return g.assets.grant(charId, `${product}_bpo`, 1, HOME, 'GM');
}

const otherStation = () => Number(Object.keys(map.stations).find((k) => Number(k) !== HOME));

describe('audit and daily maintenance', () => {
  it('daily audit passes after mixed economy session', async () => {
    const { g, db } = await setup(testPack);
    const market = marketOf(g).market;
    const C = contractsOf(g).contracts;
    const B = contractsOf(g).bounties;
    const ind = industryOf(g);
    const grant = (charId: number, key: string, qty: number) => g.assets.grant(charId, key, qty, HOME, 'GM');
    const [a, b, c] = [await player(g), await player(g), await player(g)];

    // 任务 4：采矿（MINE）
    const { sys, ship, ast } = await minerInSpace(g);
    expect(sys.lock(ship.id, ast.id)).toBeNull();
    await tickN(g, 2);
    for (const m of ship.modules) expect(sys.activateModule(ship.id, m.slot, ast.id)).toBeNull();
    await tickN(g, 62);
    await miningOf(g).idle();

    // 任务 5：精炼（REFINE、S03）、制造（交付、进行中、取消）
    ok(await ind.refine.refine(a, [await grant(a, 'ore_greyrock', 250)]));
    const job1 = ok(await ind.jobs.start(a, { blueprintItemId: await stock(g, a, 'shuttle_spear'), runs: 1 }));
    const job3 = ok(await ind.jobs.start(a, { blueprintItemId: await stock(g, a, 'shuttle_spear'), runs: 1 }));
    expect(await ind.jobs.cancel(a, job3.id)).toBeNull();

    // 任务 7：向 NPC 买（S07）、卖给 NPC（F03、S01）
    ok(await market.instant(a, { typeKey: 'grey_iron', isBuy: true, quantity: 1_000, limitPrice: 300 }));
    const ore = await grant(a, 'ore_greyrock', 1_000);
    ok(await market.instant(a, { typeKey: 'ore_greyrock', isBuy: false, quantity: 1_000, limitPrice: 1, stationId: HOME, itemId: ore }));

    // 任务 6：玩家挂卖单、部分成交、挂买单、立即卖出、改价、撤单、到期
    const bt = await grant(b, 'tw', 100);
    const sell = ok(await market.place(b, { stationId: HOME, typeKey: 'tw', isBuy: false, price: 5_000, quantity: 40, durationDays: 7, itemId: bt }));
    ok(await market.instant(c, { typeKey: 'tw', isBuy: true, quantity: 10, limitPrice: 6_000 }));
    const buy = ok(await market.place(c, { stationId: HOME, typeKey: 'tw', isBuy: true, price: 1_001, quantity: 50, durationDays: 30 }));
    ok(await market.instant(b, { typeKey: 'tw', isBuy: false, quantity: 20, limitPrice: 1_000, stationId: HOME, itemId: bt }));
    clock += 4 * 60_000;
    ok(await market.modify(c, buy.restingOrderId!, 1_103));
    expect(await market.cancel(b, sell.restingOrderId!)).toBeNull();
    ok(await market.place(c, { stationId: HOME, typeKey: 'tw', isBuy: true, price: 900, quantity: 10, durationDays: 1 }));
    ok(await market.place(b, { stationId: HOME, typeKey: 'tw', isBuy: false, price: 7_000, quantity: 5, durationDays: 1, itemId: bt }));
    ok(await market.place(b, { stationId: HOME, typeKey: 'tw', isBuy: false, price: 9_000, quantity: 5, durationDays: 7, itemId: bt }));

    // 任务 8：交换（成交 + 一张进行中）、拍卖（出价被超、到期成交）、运输（完成 + 一张进行中）、悬赏
    const create = async (charId: number, p: ContractCreatePayload) => ok(await C.create(charId, p));
    await grant(b, 'red_copper', 60);
    const ex = await create(a, {
      type: 'exchange',
      stationId: HOME,
      itemIds: [await grant(a, 'grey_iron', 100)],
      giveCoins: 5_000,
      wantItems: [{ typeKey: 'red_copper', quantity: 50 }],
      wantCoins: 20_000,
      visibility: 'public',
      durationDays: 3,
    });
    ok(await C.accept(b, ex.id));
    await create(a, { type: 'exchange', stationId: HOME, itemIds: [await grant(a, 'grey_iron', 30)], giveCoins: 777, wantItems: [], wantCoins: 1_000, visibility: 'public', durationDays: 7 });
    const auc = await create(a, { type: 'auction', stationId: HOME, itemIds: [await grant(a, 'rapid_gun_s', 1)], startPrice: 1_000, durationDays: 1, visibility: 'public' });
    ok(await C.bid(b, auc.id, 1_000));
    ok(await C.bid(c, auc.id, 1_050));
    const courier = (itemId: number): ContractCreatePayload => ({
      type: 'courier',
      stationId: HOME,
      itemIds: [itemId],
      endStationId: otherStation(),
      reward: 10_000,
      collateral: 50_000,
      deadlineDays: 3,
      durationDays: 7,
      visibility: 'public',
    });
    const cr1 = await create(a, courier(await grant(a, 'ore_greyrock', 1_000)));
    ok(await C.accept(b, cr1.id));
    const [{ crate_item_id: crate }] = await db.query<{ crate_item_id: number }>(`select crate_item_id from contract where id = $1`, [cr1.id]);
    await db.query(`update item set location_id = $2 where id = $1`, [crate, otherStation()]); // 承运方把货箱运到终点站
    ok(await C.complete(b, cr1.id));
    const cr2 = await create(a, courier(await grant(a, 'ore_ochre', 500)));
    ok(await C.accept(c, cr2.id));
    ok(await B.place(a, (await g.characterOf(c)).name, 1_000_000));
    await B.onShipDestroyed({ shipId: 999_101, ownerId: c, typeKey: 'shuttle_spear', fitted: [], systemId: 1, attackers: [{ charId: b, damage: 100 }] });

    // 一天后：订单到期、拍卖成交、作业交付；再开一个进行中的作业
    clock += DAY_MS + 60_000;
    expect(await market.expireDue(clock)).toBeGreaterThanOrEqual(2);
    await C.settleDue(clock);
    expect(await ind.jobs.completeDue(clock)).toBe(1);
    expect((await db.query<{ status: string }>(`select status from industry_job where id = $1`, [job1.id]))[0].status).toBe('delivered');
    ok(await ind.jobs.start(a, { blueprintItemId: await stock(g, a, 'shuttle_spear'), runs: 1 }));

    // 流水覆盖了各模块的代码
    const wcodes = (await db.query<{ code: string }>(`select distinct code from wallet_ledger`)).map((r) => r.code);
    expect(wcodes).toEqual(expect.arrayContaining(['F03', 'F10', 'S01', 'S02', 'S03', 'S04', 'S07', 'S17', 'T']));
    const icodes = (await db.query<{ code: string }>(`select distinct code from item_ledger`)).map((r) => r.code);
    expect(icodes).toEqual(
      expect.arrayContaining(['MINE', 'REFINE', 'BUILD_IN', 'BUILD_OUT', 'JOB', 'ESCROW_IN', 'ESCROW_OUT', 'TRADE', 'NPC_SUPPLY', 'CONTRACT', 'CRATE_PACK', 'CRATE_OPEN']),
    );

    const days: number[] = [];
    g.events.on('daily', (d) => void days.push(d.day));
    const r = await runDailyMaintenance(g, dayOf(clock));
    expect(r.alerts).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.frozen).toEqual([]);
    expect(r.counts.wallets).toBeGreaterThan(0);
    expect(r.counts.items).toBeGreaterThan(0);
    expect(r.counts.transfers).toBeGreaterThan(0);
    expect(days).toEqual([dayOf(clock)]);
    expect(await lastDailyDay(db)).toBe(dayOf(clock));
    const [run] = await db.query<{ ok: boolean }>(`select ok from audit_run where id = $1`, [r.runId]);
    expect(run.ok).toBe(true);
  }, 120_000);

  it('audit flags tampered wallet and freezes trading', async () => {
    const { g, db } = await setup(testPack);
    const audit = auditOf(g).audit;
    const p = await player(g);
    const other = await player(g);
    expect((await audit.run(clock)).ok).toBe(true);

    // 直接改库让钱包多 1 币（没有流水）
    await db.query(`update wallet set balance = balance + 1 where owner_type = 'character' and owner_id = $1`, [p]);
    const r = await audit.run(clock);
    expect(r.ok).toBe(false);
    expect(r.alerts).toEqual([
      {
        kind: 'walletMismatch',
        target: `wallet:character:${p}:1`,
        details: { balance: 50_000_001, ledgerSum: null, lastBalanceAfter: 50_000_000, chars: [p] },
      },
    ]);
    expect(r.frozen).toEqual([p]);
    expect(await isTradeFrozen(db, p)).toBe(true);
    expect(await isTradeFrozen(db, other)).toBe(false);
    const alerts = await db.query<{ run_id: number; kind: string }>(`select run_id, kind from audit_alert`);
    expect(alerts).toEqual([{ run_id: r.runId, kind: 'walletMismatch' }]);

    // 冻结只挡市场、合同
    const it = await g.assets.grant(p, 'tw', 10, HOME, 'GM');
    expect(await marketOf(g).market.place(p, { stationId: HOME, typeKey: 'tw', isBuy: false, price: 100, quantity: 1, durationDays: 1, itemId: it })).toEqual({
      code: 'NO_PERMISSION',
      params: { reason: 'auditFrozen' },
    });
    expect(
      await contractsOf(g).contracts.create(p, { type: 'auction', stationId: HOME, itemIds: [it], startPrice: 1_000, durationDays: 1, visibility: 'public' }),
    ).toMatchObject({ code: 'NO_PERMISSION', params: { reason: 'auditFrozen' } });

    // 本段有流水的钱包还要核对“余额 = 流水之和”
    await addBalance(db, 'character', other, 500, 'F10', undefined, clock);
    await db.query(`update wallet_ledger set amount = amount + 7 where id = (select max(id) from wallet_ledger)`);
    const r2 = await audit.run(clock);
    expect(r2.alerts.map((a) => [a.kind, a.target])).toEqual([
      ['walletMismatch', `wallet:character:${other}:1`],
      ['walletMismatch', `wallet:character:${p}:1`],
    ]);
    expect(r2.alerts[0].details).toMatchObject({ balance: 50_000_500, ledgerSum: 50_000_507, lastBalanceAfter: 50_000_500 });

    // GM 解冻：清冻结，相关告警标为已处理
    await setTradeFrozen(db, p, null);
    expect(await resolveAlertsOf(db, p, clock)).toBe(2);
    expect((await openAlerts(db)).map((a) => a.target)).toEqual([`wallet:character:${other}:1`]);
    expect(await isTradeFrozen(db, p)).toBe(false);
  });

  it('audit flags item quantity mismatch', async () => {
    const { g, db } = await setup(testPack);
    const audit = auditOf(g).audit;
    const p = await player(g);
    const s = await player(g);
    const it = await g.assets.grant(p, 'tw', 10, HOME, 'GM');
    const st = await g.assets.grant(s, 'tw', 10, HOME, 'GM');
    const sell = ok(await marketOf(g).market.place(s, { stationId: HOME, typeKey: 'tw', isBuy: false, price: 9_000, quantity: 6, durationDays: 7, itemId: st }));
    expect((await audit.run(clock)).ok).toBe(true);

    // 某堆物品多 1 件（之后又有一笔正常流水，所以这堆在本段核对范围里）
    await db.query(`update item set quantity = quantity + 1 where id = $1`, [it]);
    await g.assets.grant(p, 'tw', 5, HOME, 'GM');
    // 卖单托管少 2 件（物品流水自洽，只有托管对不上）
    const [esc] = await db.query<ItemRow>(`select * from item where location_type = 'order' and location_id = $1`, [sell.restingOrderId]);
    await db.query(`update item set quantity = quantity - 2 where id = $1`, [esc.id]);
    await db.tx((q) => ledger(q, { itemId: esc.id, typeKey: 'tw', delta: -2, ownerId: s, from: `order:${sell.restingOrderId}`, code: 'TRASH', at: clock }));

    const r = await audit.run(clock);
    expect(r.ok).toBe(false);
    expect(r.alerts).toEqual([
      { kind: 'itemMismatch', target: `item:${it}`, details: { typeKey: 'tw', quantity: 16, ledgerSum: 15, chars: [p] } },
      { kind: 'escrowMismatch', target: `order:${sell.restingOrderId}`, details: { typeKey: 'tw', qtyLeft: 6, held: 4, chars: [s] } },
    ]);
    expect(r.frozen).toEqual([p, s].sort((x, y) => x - y));
    expect(await isTradeFrozen(db, p)).toBe(true);
    expect(await isTradeFrozen(db, s)).toBe(true);
  });

  it('audit is incremental from last run', async () => {
    const { g, db } = await setup(testPack);
    const audit = auditOf(g).audit;
    const p = await player(g);
    const r1 = await audit.run(clock);
    expect(r1.checkedFrom).toEqual({ wallet: 0, item: 0 });
    const [hw] = await db.query<{ w: number; i: number }>(`select (select max(id) from wallet_ledger) as w, (select max(id) from item_ledger) as i`);
    expect(r1.checkedTo).toEqual({ wallet: Number(hw.w), item: Number(hw.i) });
    expect(r1.counts.items).toBeGreaterThan(2);

    // 没有新流水：本段为空
    const r2 = await audit.run(clock);
    expect(r2.checkedFrom).toEqual(r1.checkedTo);
    expect(r2.checkedTo).toEqual(r1.checkedTo);
    expect(r2.counts).toEqual({ wallets: 0, items: 0, transfers: 0 });

    // 一笔游戏币、一堆新物品：只核对它们
    await addBalance(db, 'character', p, 123, 'F10', undefined, clock);
    await g.assets.grant(p, 'tw', 3, HOME, 'GM');
    const r3 = await audit.run(clock);
    expect(r3.ok).toBe(true);
    expect(r3.checkedFrom).toEqual(r1.checkedTo);
    expect(r3.checkedTo).toEqual({ wallet: r1.checkedTo.wallet + 1, item: r1.checkedTo.item + 1 });
    expect(r3.counts).toEqual({ wallets: 1, items: 1, transfers: 0 });
    const runs = await db.query<{ wallet_ledger_to: number; item_ledger_to: number }>(`select wallet_ledger_to, item_ledger_to from audit_run order by id`);
    expect(runs.map((x) => [Number(x.wallet_ledger_to), Number(x.item_ledger_to)])).toEqual([
      [r1.checkedTo.wallet, r1.checkedTo.item],
      [r1.checkedTo.wallet, r1.checkedTo.item],
      [r3.checkedTo.wallet, r3.checkedTo.item],
    ]);
  });

  it('econ report sums by code', async () => {
    db = await openDb({ kind: 'pglite', dataDir: null });
    await runMigrations(db);
    const d0 = dayOf(T0);
    const at0 = d0 * DAY_MS + HOUR;
    const at1 = (d0 + 1) * DAY_MS + 2 * HOUR;
    await db.tx(async (q) => {
      await addBalance(q, 'character', 1, 10_000, 'F10', undefined, at0);
      await addBalance(q, 'character', 1, -100, 'S03', { type: 'job', id: 1 }, at0 + 1);
      await addBalance(q, 'character', 1, -250, 'S03', { type: 'job', id: 2 }, at0 + 2);
      await addBalance(q, 'character', 1, -2_000, 'T', { type: 'order', id: 9 }, at0 + 3);
      await addBalance(q, 'order', 9, 2_000, 'T', { type: 'order', id: 9 }, at0 + 3);
      await addBalance(q, 'character', 1, 500, 'F10', undefined, at1);
      await addBalance(q, 'character', 1, 99, 'F10', undefined, (d0 + 2) * DAY_MS); // 范围之外
      await ledger(q, { itemId: 1, typeKey: 'ore_greyrock', delta: 47, ownerId: 1, code: 'MINE', at: at0 });
      await ledger(q, { itemId: 1, typeKey: 'ore_greyrock', delta: 48, ownerId: 1, code: 'MINE', at: at0 + 60_000 });
      await ledger(q, { itemId: 2, typeKey: 'ore_ochre', delta: 30, ownerId: 1, code: 'MINE', at: at1 });
    });
    expect(await econReport(db, d0, d0 + 1)).toEqual([
      { day: d0, code: 'F10', total: 10_000, count: 1 },
      { day: d0, code: 'S03', total: -350, count: 2 },
      { day: d0, code: 'T', total: 0, count: 2 },
      { day: d0 + 1, code: 'F10', total: 500, count: 1 },
    ]);
    // 只算玩家钱包（与钱包窗口口径一致）
    expect((await econReport(db, d0, d0, { ownerType: 'character' })).find((r) => r.code === 'T')).toEqual({ day: d0, code: 'T', total: -2_000, count: 1 });
    expect(await itemReport(db, d0, d0 + 1)).toEqual([
      { day: d0, code: 'MINE', typeKey: 'ore_greyrock', total: 95, count: 2 },
      { day: d0 + 1, code: 'MINE', typeKey: 'ore_ochre', total: 30, count: 1 },
    ]);
  });

  it('daily maintenance runs once per day and catches up after downtime', async () => {
    const D = dayOf(T0);
    const { g, db } = await setup(testPack, D * DAY_MS + 4 * HOUR);
    const days: number[] = [];
    g.events.on('daily', (e) => void days.push(e.day));
    // 全新的库：开服只记下基准日，不跑
    expect(await lastDailyDay(db)).toBe(D - 1);
    expect(days).toEqual([]);
    expect(g.scheduler.nextAt('dailyMaintenance')).toBe(D * DAY_MS + 5 * HOUR);

    clock = D * DAY_MS + 5 * HOUR;
    await g.scheduler.runDue(clock);
    expect(days).toEqual([D]);
    clock += 30_000;
    await g.scheduler.runDue(clock);
    expect(await runDailyIfDue(g, clock)).toBeNull();
    expect(days).toEqual([D]);
    clock = (D + 1) * DAY_MS + 5 * HOUR + 1_000;
    await g.scheduler.runDue(clock);
    expect(days).toEqual([D, D + 1]);
    expect(await lastDailyDay(db)).toBe(D + 1);
    expect(Number((await db.query<{ n: number }>(`select count(*)::int as n from audit_run`))[0].n)).toBe(2);

    // 停机两天多：开服补跑一次（最近的一天），之后当天不再跑
    await g.shutdown();
    game = null;
    clock = (D + 3) * DAY_MS + 12 * HOUR;
    const g2 = new GameServer({ port: 0, pack: testPack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
    game = g2;
    const days2: number[] = [];
    g2.events.on('daily', (e) => void days2.push(e.day));
    await g2.start();
    expect(days2).toEqual([D + 3]);
    expect(await lastDailyDay(db)).toBe(D + 3);
    clock += HOUR;
    await g2.scheduler.runDue(clock);
    expect(days2).toEqual([D + 3]);
    // 停机没跨过 05:00：不补跑
    await g2.shutdown();
    clock = (D + 4) * DAY_MS + 4 * HOUR;
    const g3 = new GameServer({ port: 0, pack: testPack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
    game = g3;
    const days3: number[] = [];
    g3.events.on('daily', (e) => void days3.push(e.day));
    await g3.start();
    expect(days3).toEqual([]);
    expect(Number((await db.query<{ n: number }>(`select count(*)::int as n from audit_run`))[0].n)).toBe(3);
  });
});

