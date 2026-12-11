import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigPack, ItemType } from '@xj/shared/config/types';
import type { MarketBookView, PriceHistoryView, TradeResult } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { salesTax } from '@xj/shared/formulas/market';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { GameServer } from '../src/game';
import { marketOf, tierPrices, tradeHubOf } from '../src/market/index';
import { isCoreHubRegion } from '../src/market/regions';
import type { OrderRow } from '../src/market/orderRepo';
import { depotCell } from '../src/npcEconomy/depotRepo';
import { DAY_MS, dayOf } from '../src/util/scheduler';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

// 出生站砺锋在京畿疆（10000002），商行站 = 首府玄京编号最小的空间站 60000020
const REGION = 10_000_002;
const HUB = 60_000_020;
const HOME = 60_000_024;
const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);

const testPack: ConfigPack = {
  ...pack,
  items: {
    ...pack.items,
    tw: { key: 'tw', category: 'material', volume: 1, basePrice: 10, stackable: true, icon: 'tw', npcTrade: 'none', tradable: true } satisfies ItemType,
  },
};

let clock = T0;
let game: GameServer | null = null;
let db: Db | null = null;
afterEach(async () => {
  if (game) await game.shutdown();
  if (db) await db.close();
  game = null;
  db = null;
});

async function setup(p: ConfigPack = pack) {
  clock = T0;
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: p, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  const port = await game.start();
  const g = game;
  const mod = marketOf(g);
  const player = async (name: string, coins = 100_000_000) => {
    const r = await makePlayer(g, name);
    if (coins) await addBalance(g.db, 'character', r.characterId, coins, 'F10');
    return r;
  };
  const npcOrder = async (typeKey: string, tier: number) =>
    (await g.db.query<OrderRow>(`select * from market_order where region_id = $1 and type_key = $2 and npc_tier = $3`, [REGION, typeKey, tier]))[0];
  return { g, port, ...mod, player, npcOrder };
}

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as T;
};
const k = pack.economy;

describe('npc market', () => {
  it('npc seeds six tiers at fixed prices', async () => {
    expect(tradeHubOf(map, pack, REGION)).toBe(HUB);
    expect(tradeHubOf(map, pack, 10_000_001)).toBe(60_000_001); // 万象星域 = 万象港中枢站
    expect(tradeHubOf(map, pack, 10_000_016)).toBeNull(); // 近荒：只有独立空间站，没有 NPC 商人
    expect(tierPrices(7.5, k)).toEqual({ sell: [780, 825, 900], buy: [705, 660, 600] });

    const { g, market, npc, player } = await setup();
    const p = await player('看盘');
    const book = await market.query(p.characterId, REGION, 'grey_iron');
    const q = pack.npcMarket.grey_iron.quantity;
    expect(book.sells.map((o) => [o.price, o.quantityLeft, o.stationId, o.npc])).toEqual([
      [208, Math.ceil(q * 0.5), HUB, true],
      [220, Math.ceil(q * 0.3), HUB, true],
      [240, Math.ceil(q * 0.2), HUB, true],
    ]);
    expect(book.buys.map((o) => [o.price, o.quantityLeft, o.range])).toEqual([
      [188, Math.ceil(q * 0.5), 'region'],
      [176, Math.ceil(q * 0.3), 'region'],
      [160, Math.ceil(q * 0.2), 'region'],
    ]);
    expect(book.sells[0].jumps).toBe(2);
    // 矿石只收购；可购材料卖价 × 1.3
    const ore = await market.query(p.characterId, REGION, 'ore_greyrock');
    expect(ore.sells).toHaveLength(0);
    expect(ore.buys.map((o) => o.price)).toEqual([705, 660, 600]);
    const mat = await market.query(p.characterId, REGION, 'circuit_board');
    expect(mat.sells.map((o) => o.price)).toEqual([54_080, 57_200, 62_400]);
    expect(mat.buys.map((o) => o.price)).toEqual([37_600, 35_200, 32_000]);
    // 卖档托管的物品 = 剩余量，流水 NPC_SUPPLY
    const [held] = await g.db.query<{ s: number }>(`select sum(quantity)::bigint as s from item where location_type = 'order' and location_id = $1`, [book.sells[0].id]);
    expect(Number(held.s)).toBe(book.sells[0].quantityLeft);
    const [sup] = await g.db.query<{ s: number }>(`select sum(delta)::bigint as s from item_ledger where code = 'NPC_SUPPLY' and to_loc = $1`, [`order:${book.sells[0].id}`]);
    expect(Number(sup.s)).toBe(book.sells[0].quantityLeft);
    // 21 个星域、每个星域 317 张（M2：矿石 10 × 3 + 其余 30 × 6 + 蓝图 17 × 1；M4：材料和消耗品 15 × 6）；
    // 5 个核心商行星域（四个势力首都星域 + 万象星域）另挂 M4 蓝图原件 178 × 1；再开服不重复挂
    // M5：燃料棒、口粮、医疗包、冷却剂、化工原料 5 × 6；核心商行星域另挂 3 种行星高级品 × 6 和 7 种建筑套件蓝图 × 1
    // M6 任务 2（config/npcMarket/m6.yaml）：标准弹药箱 1 × 6（347 → 353）；核心商行星域另挂占领装置 1 × 6
    // 和 4 种蓝图原件（占领装置、标准弹药箱、势力核心套件、超级船坞套件）× 1（203 → 203 + 6 + 4 = 213）
    const [n] = await g.db.query<{ n: number; r: number }>(`select count(*)::int as n, count(distinct region_id)::int as r from market_order where character_id is null`);
    // M7：各商行星域另有 3 档走私货买单。核心商行另售运算核心、燃料棒、跳跃桥与信标塔蓝图原件各一档。
    // 每个商行还经营维修膏，各三档买卖单。
    const paste=await market.query(p.characterId,REGION,'repair_paste');
    expect([paste.sells.length,paste.buys.length]).toEqual([3,3]);
    expect(n).toEqual({ n: 21 * (353 + 3 + 6) + 5 * (213 + 4), r: 21 });
    expect(await npc.seedIfEmpty()).toBe(0);
  });

  it('replenish closes gap by rho every 15 minutes', async () => {
    const { g, market, player, npcOrder } = await setup();
    const p = await player('大买家', 1_000_000_000);
    const before = await npcOrder('grey_iron', 0);
    const r = ok(await market.instant(p.characterId, { typeKey: 'grey_iron', isBuy: true, quantity: 1_000_000, limitPrice: 208 }));
    expect(r.filled).toBe(1_000_000);
    expect((await npcOrder('grey_iron', 0)).qty_left).toBe(before.qty_left - 1_000_000);
    // 不到 15 分钟不补
    clock += 14 * 60_000;
    await g.scheduler.runDue(clock);
    expect((await npcOrder('grey_iron', 0)).qty_left).toBe(before.qty_left - 1_000_000);
    clock += 60_000;
    await g.scheduler.runDue(clock);
    const add = Math.ceil(1_000_000 * pack.npcMarket.grey_iron.rho);
    const after = await npcOrder('grey_iron', 0);
    expect(after.qty_left).toBe(before.qty_left - 1_000_000 + add);
    expect(after.qty_total).toBe(before.qty_total + add);
    expect(after.issued_at).toBe(before.issued_at);
    const [held] = await g.db.query<{ s: number }>(`select sum(quantity)::bigint as s from item where location_type = 'order' and location_id = $1`, [after.id]);
    expect(Number(held.s)).toBe(after.qty_left);
    // 下一个周期按新的缺口补
    clock += 15 * 60_000;
    const res = await marketOf(g).npc.replenish(clock);
    expect(res).toEqual({ orders: 1, created: Math.ceil((1_000_000 - add) * 0.08) });
  });

  it('player sells ore to npc buy order anywhere in region (F03)', async () => {
    const { g, market, player, npcOrder } = await setup();
    const p = await player('矿工', 0);
    // 在出生站（不是商行站）卖出：NPC 买单范围全星域
    const it = await g.assets.grant(p.characterId, 'ore_greyrock', 1_000, HOME, 'GM');
    const b0 = await balanceOf(g.db, 'character', p.characterId);
    const mineral = pack.npcEconomy.items.ore_greyrock;
    const stockBefore = (await depotCell(g.db, 'xuanqiong', REGION, mineral.category))?.stock ?? 0;
    const r = ok(await market.instant(p.characterId, { typeKey: 'ore_greyrock', isBuy: false, quantity: 1_000, limitPrice: 1, stationId: HOME, itemId: it }));
    const gross = coinsOf(705, 1_000);
    expect(r).toMatchObject({ filled: 1_000, avgPrice: 705, fees: { tax: salesTax(gross, 3, k), broker: 0 } });
    expect(await balanceOf(g.db, 'character', p.characterId)).toBe(b0 + gross - salesTax(gross, 3, k));
    const led = await g.db.query<{ code: string; amount: number }>(`select code, amount from wallet_ledger where wallet_key = $1 order by id`, [`character:${p.characterId}:1`]);
    expect(led.slice(-2)).toEqual([
      { code: 'F03', amount: gross },
      { code: 'S01', amount: -salesTax(gross, 3, k) },
    ]);
    // 物品进 NPC 物资库（本星域），NPC 买单剩余量减少
    const depot = await depotCell(g.db, 'xuanqiong', REGION, mineral.category);
    expect(depot?.stock).toBeCloseTo(stockBefore + 1_000 * mineral.factor);
    expect(await g.db.query('select delta from item_ledger where item_id = $1 and code = $2', [it, 'NPC_BUY'])).toEqual([{ delta: -1_000 }]);
    const tier = await npcOrder('ore_greyrock', 3);
    expect(tier.qty_left).toBe(tier.qty_total - 1_000);
    expect(tier.state).toBe('open');
  });

  it('player buys from npc sell order (S07, NPC_SUPPLY)', async () => {
    const { g, market, player } = await setup();
    const p = await player('买家');
    const b0 = await balanceOf(g.db, 'character', p.characterId);
    const r = ok(await market.instant(p.characterId, { typeKey: 'grey_iron', isBuy: true, quantity: 1_000, limitPrice: 300 }));
    expect(r).toEqual({ filled: 1_000, avgPrice: 208, restingOrderId: null, fees: { tax: 0, broker: 0 } } satisfies TradeResult);
    expect(await balanceOf(g.db, 'character', p.characterId)).toBe(b0 - 2_080);
    const [s07] = await g.db.query<{ amount: number; ref_type: string }>(`select amount, ref_type from wallet_ledger where code = 'S07'`);
    expect(s07).toEqual({ amount: -2_080, ref_type: 'trade' });
    // 物品在商行站（卖方站）的个人机库，来源可追溯到 NPC_SUPPLY
    const [got] = await g.db.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 and type_key = 'grey_iron'`, [p.characterId]);
    expect([got.location_type, got.location_id, got.quantity]).toEqual(['hangar', HUB, 1_000]);
    const codes = await g.db.query<{ code: string }>(`select distinct code from item_ledger where type_key = 'grey_iron' order by code`);
    expect(codes.map((c) => c.code)).toEqual(['NPC_SUPPLY', 'TRADE']);
  });

  it('blueprint sold at spec price in a single tier', async () => {
    const { g, market, player } = await setup();
    const p = await player('造船师', 10_000_000);
    const b0 = await balanceOf(g.db, 'character', p.characterId);
    const book = await market.query(p.characterId, REGION, 'long_ji_bpo');
    expect(book.buys).toHaveLength(0);
    expect(book.sells.map((o) => [o.price, o.quantityLeft])).toEqual([[807_400 * 5 * 100, pack.npcMarket.long_ji_bpo.quantity]]);
    const r = ok(await market.instant(p.characterId, { typeKey: 'long_ji_bpo', isBuy: true, quantity: 1, limitPrice: 807_400 * 5 * 100 }));
    expect(r.filled).toBe(1);
    const mine = await g.db.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 and type_key = 'long_ji_bpo'`, [p.characterId]);
    expect(mine.map((m) => [m.quantity, m.location_id])).toEqual([[1, HUB]]);
    expect(await balanceOf(g.db, 'character', p.characterId)).toBe(b0 - 4_037_000);
    expect((await market.query(p.characterId, REGION, 'long_ji_bpo')).sells[0].quantityLeft).toBe(pack.npcMarket.long_ji_bpo.quantity - 1);
  });

  it('npc sells m4 generic blueprints and recipe materials, not exclusive or improved blueprints', async () => {
    const { g, market, player } = await setup();
    const p = await player('新船长');
    expect(isCoreHubRegion(map, REGION)).toBe(true);
    // 通用舰蓝图原件（标准型战巡）：核心商行站只挂一档卖单，价格 = 规格价
    const bpPrice = Math.round(pack.items.junu_bpo.basePrice * 100);
    const bp = await market.query(p.characterId, REGION, 'junu_bpo');
    expect(bp.buys).toHaveLength(0);
    expect(bp.sells.map((o) => [o.price, o.quantityLeft, o.stationId, o.npc])).toEqual([[bpPrice, 3, HUB, true]]);
    const b0 = await balanceOf(g.db, 'character', p.characterId);
    expect(ok(await market.instant(p.characterId, { typeKey: 'junu_bpo', isBuy: true, quantity: 1, limitPrice: bpPrice })).filled).toBe(1);
    // 新增配方材料（精密仪器）：六档，卖价 × 1.3
    const pi = tierPrices(pack.items.precision_instrument.basePrice, k, { sellMult: k.npc.materialSellMult });
    const mat = await market.query(p.characterId, REGION, 'precision_instrument');
    expect(mat.sells.map((o) => o.price)).toEqual(pi.sell);
    expect(mat.buys).toHaveLength(3);
    expect(ok(await market.instant(p.characterId, { typeKey: 'precision_instrument', isBuy: true, quantity: 10, limitPrice: pi.sell[0] })).filled).toBe(10);
    expect(await balanceOf(g.db, 'character', p.characterId)).toBe(b0 - bpPrice / 100 - (pi.sell[0] * 10) / 100);
    const mine = await g.db.query<ItemRow>(`select * from item where owner_type = 'character' and owner_id = $1 and type_key in ('junu_bpo', 'precision_instrument') order by type_key`, [p.characterId]);
    expect(mine.map((m) => [m.type_key, m.quantity, m.location_id])).toEqual([
      ['junu_bpo', 1, HUB],
      ['precision_instrument', 10, HUB],
    ]);
    // 专属舰蓝图、改进型模块蓝图不由 NPC 经营
    for (const key of ['shuzu_bpo', 'rapid_gun_s_imp_bpo']) {
      expect(pack.items[key]).toMatchObject({ category: 'blueprint', npcTrade: 'none' });
      const book = await market.query(p.characterId, REGION, key);
      expect([book.sells, book.buys]).toEqual([[], []]);
    }
    const [{ n }] = await g.db.query<{ n: number }>(`select count(*)::int as n from market_order where character_id is null and type_key in ('shuzu_bpo', 'rapid_gun_s_imp_bpo')`);
    expect(n).toBe(0);
    // 非核心商行星域：有新增材料，没有新增蓝图
    const other = Object.keys(map.regions).map(Number).find((r) => tradeHubOf(map, pack, r) != null && !isCoreHubRegion(map, r))!;
    expect((await market.query(p.characterId, other, 'junu_bpo')).sells).toHaveLength(0);
    expect((await market.query(p.characterId, other, 'precision_instrument')).sells).toHaveLength(3);
  });

  it('price history daily row has OHLC vwap volume', async () => {
    const { g, port, market, history, player } = await setup(testPack);
    const s = await player('卖方');
    const b = await player('买方');
    const sellAt = async (price: number, qty: number) => {
      const it = await g.assets.grant(s.characterId, 'tw', qty, HOME, 'GM');
      ok(await market.place(s.characterId, { stationId: HOME, typeKey: 'tw', isBuy: false, price, quantity: qty, durationDays: 1, itemId: it }));
      ok(await market.instant(b.characterId, { typeKey: 'tw', isBuy: true, quantity: qty, limitPrice: price }));
    };
    await sellAt(10_000, 10);
    clock += 10 * 60_000;
    await sellAt(12_000, 5);
    clock += 10 * 60_000;
    await sellAt(9_000, 5);
    const day = dayOf(clock);
    // 5 分钟桶随成交更新
    const pts7 = await history.series(REGION, 'tw', '7d');
    expect(pts7.map((x) => [x.vwap, x.volume])).toEqual([
      [10_000, 10],
      [12_000, 5],
      [9_000, 5],
    ]);
    // 每小时聚合当天日线
    clock += 3_600_000;
    await g.scheduler.runDue(clock);
    const [row] = await g.db.query(`select * from price_history where region_id = $1 and type_key = 'tw'`, [REGION]);
    expect(row).toEqual({ region_id: REGION, type_key: 'tw', day, open: 10_000, high: 12_000, low: 9_000, close: 9_000, vwap: 10_250, volume: 20, order_count: 3 });
    // 90 天视图（日线）和客户端查询
    const c = await TestClient.connect(port, b.username, b.password, testPack.version);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    const f = await c.request(MsgType.PriceHistoryQuery, { regionId: REGION, typeKey: 'tw', span: '90d' });
    const view = f.payload as PriceHistoryView;
    expect(view.points).toEqual([{ t: day * DAY_MS, open: 10_000, high: 12_000, low: 9_000, close: 9_000, vwap: 10_250, volume: 20, orders: 3 }]);
    expect(view.referencePrice).toBe(10_250);
    const bookF = await c.request(MsgType.MarketQuery, { regionId: REGION, typeKey: 'grey_iron' });
    expect((bookF.payload as MarketBookView).sells).toHaveLength(3);
    c.close();
    // 每日维护：收盘前一天；5 分钟桶超过 7 天删除
    clock += 8 * DAY_MS;
    await g.events.emit('daily', { day: dayOf(clock) });
    expect(await history.series(REGION, 'tw', '7d')).toEqual([]);
    expect(await g.db.query(`select day from price_history`)).toEqual([{ day }]);
  });

  it('reference price falls back to npc normal price', async () => {
    const { market, history, player } = await setup();
    expect(await history.referencePrice(REGION, 'grey_iron')).toBe(200);
    expect(await history.referencePrice(REGION, 'ore_greyrock')).toBe(750);
    expect(await history.referencePrice(REGION, 'circuit_board')).toBe(40_000);
    const p = await player('买家');
    ok(await market.instant(p.characterId, { typeKey: 'grey_iron', isBuy: true, quantity: 100, limitPrice: 300 }));
    expect(await history.referencePrice(REGION, 'grey_iron')).toBe(208);
    // 别的星域没有成交，仍是常态价；超过 7 天的成交不计
    expect(await history.referencePrice(10_000_011, 'grey_iron')).toBe(200);
    clock += 7 * DAY_MS + 1;
    expect(await history.referencePrice(REGION, 'grey_iron')).toBe(200);
  });
});
