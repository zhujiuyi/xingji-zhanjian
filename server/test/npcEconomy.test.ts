import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/db';
import { GameServer } from '../src/game';
import { marketOf } from '../src/market/index';
import { npcOrders } from '../src/market/orderRepo';
import { tradeHubs } from '../src/market/regions';
import { depotCell, saveDepot, contractsIn } from '../src/npcEconomy/depotRepo';
import { npcEconomyOf } from '../src/npcEconomy/index';
import { territoryOf } from '../src/territory/index';
import { DAY_MS } from '../src/util/scheduler';
import { worldEventOf } from '../src/worldEvent/index';
import { map } from './gameHelpers';
import { pack, seededRng } from './helpers';

const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
let game: GameServer;
let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(47), log: () => {}, now: () => clock });
  await game.start();
  await territoryOf(game).ensureInitialized();
  await npcEconomyOf(game).ensureInitialized();
});
afterAll(async () => {
  await game.shutdown();
  await db.close();
});

const E = () => npcEconomyOf(game);
/** 玄穹控制、有商行站的星域 */
const hubRegion = () => [...tradeHubs(map, pack)].map(([r]) => r).find((r) => E().ownerOf(r) === 'xuanqiong')!;

describe('M6 NPC 经济（任务 17）', () => {
  it('hourly settle per 8.4', async () => {
    const r = hubRegion();
    const full = (await depotCell(db, 'xuanqiong', r, 'probe'))!;
    expect(full.target).toBeCloseTo(pack.npcEconomy.consumption.civilPerRegion.probe * pack.npcEconomy.targetDays, 6);
    // 库存低于目标：产能 = 需求 × 1.1，消耗 = 需求 → 每小时净增 需求 × 0.1 ÷ 24
    await saveDepot(db, [{ ...full, stock: full.target - 10 }], clock);
    clock += HOUR;
    expect(await E().settle(clock)).toBe(1);
    const after = (await depotCell(db, 'xuanqiong', r, 'probe'))!;
    expect(after.stock - (full.target - 10)).toBeCloseTo((pack.npcEconomy.consumption.civilPerRegion.probe * 0.1) / 24, 6);
    // 库存满了不再多产（产量 = 消耗）
    await saveDepot(db, [{ ...after, stock: after.target }], clock);
    clock += HOUR;
    await E().settle(clock);
    expect((await depotCell(db, 'xuanqiong', r, 'probe'))!.stock).toBeCloseTo(after.target, 6);
    // 同一个整点不重复结算
    expect(await E().settle(clock)).toBe(0);
  });

  it('NPC stations and turrets burn fuel rods by size', async () => {
    const capital = Object.values(map.systems).find((s) => s.faction === 'xuanqiong' && s.isCapital)!;
    const sizes = await E().structureCounts(db, 'xuanqiong', capital.regionId, []);
    expect(sizes.L).toBeGreaterThan(0);
    const demand = await E().demandOf(db, 'xuanqiong', capital.regionId);
    const { L } = pack.npcEconomy.consumption.structure;
    expect(demand.peace.fuel_rod).toBeGreaterThanOrEqual(sizes.L * L.fuel_rod! + pack.npcEconomy.consumption.civilPerRegion.fuel_rod);
  });

  it('shortage bounds -0.5 to 0.8', () => {
    expect(E().s({ stock: 0, target: 100 })).toBe(0.8);
    expect(E().s({ stock: 1000, target: 100 })).toBe(-0.5);
    expect(E().s({ stock: 50, target: 100 })).toBe(0.5);
    expect(E().s({ stock: 5, target: 0 })).toBe(0);
  });

  it('procurement contract at 1.15 and npc trader price follows shortage', async () => {
    const r = hubRegion();
    const cell = (await depotCell(db, 'xuanqiong', r, 'fuel_rod'))!;
    await saveDepot(db, [{ ...cell, stock: 0 }], clock);
    clock += HOUR;
    await E().settle(clock);
    expect(E().shortageOf(r, 'fuel_rod')).toBe(0.8);
    const c = (await contractsIn(db, r)).find((x) => x.category === 'fuel_rod')!;
    expect(c).toBeDefined();
    expect(c.unit_price).toBe(Math.round(pack.npcEconomy.categories.fuel_rod.basePrice * 1.15));
    // NPC 商人：燃料棒的订单价 = 档位计划价 × (1 + 0.6 × 0.8)
    await marketOf(game).npc.reprice((rid, key) => E().priceMultOf(rid, key));
    const plan = marketOf(game).npc.planOf('fuel_rod');
    const orders = await db.query<{ price: number; npc_tier: number }>(`select price, npc_tier from market_order where character_id is null and region_id = $1 and type_key = 'fuel_rod' and state = 'open'`, [r]);
    expect(orders.length).toBeGreaterThan(0);
    for (const o of orders) expect(Number(o.price)).toBe(Math.max(1, Math.round(plan.find((t) => t.tier === Number(o.npc_tier))!.price * 1.48)));
  });

  it('war consumption raises shortage and price index recovers after war', async () => {
    const r = hubRegion();
    // 把物资库补回目标，记下战前的物价指数
    const svc = E() as unknown as { frontline: (o: string, rid: number) => boolean };
    const orig = svc.frontline.bind(E());
    for (const cat of ['fuel_rod', 'ammo_m']) {
      const cell = (await depotCell(db, 'xuanqiong', r, cat))!;
      await saveDepot(db, [{ ...cell, stock: cell.target }], clock);
    }
    clock += HOUR;
    await E().settle(clock);
    const s0 = E().shortageOf(r, 'standard_ammo_box');
    const idx0 = E().priceIndexOf('xuanqiong', r);
    // 前线交战 24 小时：驻军按交战档消耗（燃料棒 6、弹药 200 发 / 兵力点 / 天），短缺率上升、物价指数上涨
    svc.frontline = (o, rid) => o === 'xuanqiong' && rid === r;
    clock += 24 * HOUR;
    await E().settle(clock);
    const s1 = E().shortageOf(r, 'standard_ammo_box');
    const idx1 = E().priceIndexOf('xuanqiong', r);
    expect(s1).toBeGreaterThan(s0);
    expect(idx1).toBeGreaterThan(idx0);
    // 停战后按平时档：产能 1.1 倍慢慢补回，物价指数回落
    svc.frontline = orig;
    clock += 48 * HOUR;
    await E().settle(clock);
    expect(E().shortageOf(r, 'standard_ammo_box')).toBeLessThan(s1);
    expect(E().priceIndexOf('xuanqiong', r)).toBeLessThan(idx1);
    const pts = await E().priceIndex(r, 7);
    expect(pts.points.length).toBeGreaterThan(2);
  }, 180_000);

  it('failed raid changes local NPC prices and stock until expiry', async () => {
    const region = tradeHubs(map, pack).find(([id]) => map.regions[id].zone === 'fief')![0];
    const other = tradeHubs(map, pack).find(([id]) => id !== region)![0];
    const npc = marketOf(game).npc;
    const type = 'fuel_rod';
    const sell = npc.planOf(type).find((t) => !t.isBuy)!;
    const buy = npc.planOf(type).find((t) => t.isBuy)!;
    const order = async (regionId: number, tier: number) => (await npcOrders(db, regionId)).find((o) => o.type_key === type && o.npc_tier === tier)!;
    await npc.reprice((id, key) => E().priceMultOf(id, key));
    const before = await order(region, sell.tier);
    const unaffected = await order(other, sell.tier);
    const cfg = pack.worldEvent.raidFailure;
    const expiry = clock + cfg.days * DAY_MS;
    await db.query('update world_pirate_region set penalties_until = $2 where region_id = $1', [region, expiry]);
    await worldEventOf(game).tick();

    const after = await order(region, sell.tier);
    const shortage = E().priceMultOf(region, type);
    const buyOrder = await order(region, buy.tier);
    expect(after.price).toBe(Math.round(sell.price * shortage * cfg.priceMultiplier));
    expect(after.qty_left).toBe(Math.floor(sell.target * cfg.stockMultiplier + 1e-9));
    expect(buyOrder.price).toBe(Math.round(buy.price * shortage * cfg.priceMultiplier));
    expect(buyOrder.qty_left).toBe(Math.floor(buy.target * cfg.stockMultiplier + 1e-9));
    expect(await order(other, sell.tier)).toEqual(unaffected);
    const [item] = await db.query<{ qty: number }>(`select sum(quantity)::bigint as qty from item where location_type = 'order' and location_id = $1`, [after.id]);
    expect(item.qty).toBe(after.qty_left);
    const [withdrawn] = await db.query<{ qty: number }>(
      `select -sum(delta)::bigint as qty from item_ledger where code = 'ESCROW_OUT' and ref_type = 'order' and ref_id = $1 and delta < 0`,
      [after.id],
    );
    expect(withdrawn.qty).toBe(before.qty_left - after.qty_left);
    await npc.replenish(clock);
    expect(await order(region, sell.tier)).toEqual(after);

    clock = expiry;
    await worldEventOf(game).tick();
    expect((await order(region, sell.tier)).price).toBe(Math.round(sell.price * shortage));
    await npc.replenish(clock);
    const add = Math.max(1, Math.ceil((sell.target - after.qty_left) * pack.npcMarket[type].rho - 1e-9));
    expect((await order(region, sell.tier)).qty_left).toBe(after.qty_left + add);
  });
});
