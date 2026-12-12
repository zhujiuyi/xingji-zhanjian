import { afterEach, describe, expect, it } from 'vitest';
import type { ConfigPack, ItemType } from '@xj/shared/config/types';
import type { TradeResult } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { brokerFee, brokerFeeRate, orderLimit, rangeCovers, relistFee, salesTax, salesTaxRate } from '@xj/shared/formulas/market';
import type { Fail } from '@xj/shared/protocol/errors';
import { openDb, type Db } from '../src/db/db';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import type { ItemRow } from '../src/db/rows';
import { economyOf } from '../src/economy/index';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { marketOf } from '../src/market/index';
import { itemSources } from '../src/market/itemSources';
import type { OrderRow } from '../src/market/orderRepo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

// 出生站：砺锋（京畿疆）。同星系另一站、1 跳（赤台）、2 跳（玄京，商行站）、4 跳（骁城）、别的星域（昭明）
const HOME = 60_000_024;
const SAME_SYS = 60_000_025;
const ONE_JUMP = 60_000_008;
const TWO_JUMPS = 60_000_020;
const FOUR_JUMPS = 60_000_012;
const OTHER_REGION = 60_000_073;
const T0 = Date.UTC(2026, 11, 8, 6, 0, 0);

// 测试物品：NPC 不经营，订单簿里只有测试挂的单
const item = (key: string, extra: Partial<ItemType> = {}): ItemType => ({
  key,
  category: 'material',
  volume: 1,
  basePrice: 10,
  stackable: true,
  icon: key,
  npcTrade: 'none',
  tradable: true,
  ...extra,
});
const testPack: ConfigPack = {
  ...pack,
  items: { ...pack.items, tw: item('tw'), tw_bpo: item('tw_bpo', { category: 'blueprint', stackable: false }) },
  names: { ...pack.names, tw: '测试件', tw_bpo: '测试蓝图' },
  npcMarket: {},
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

async function setup() {
  clock = T0;
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: testPack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  await game.start();
  const g = game;
  const m = marketOf(g).market;
  const player = async (name: string, coins = 10_000_000, standing = 0) => {
    const { characterId } = await makePlayer(g, name);
    await g.db.tx((q) => factionOf(g).service.changeStanding(q, characterId, 'xuanqiong', () => standing));
    if (coins) await addBalance(g.db, 'character', characterId, coins, 'F10');
    return characterId;
  };
  const give = (charId: number, qty: number, station = HOME, typeKey = 'tw') => g.assets.grant(charId, typeKey, qty, station, 'GM');
  const bal = (charId: number) => balanceOf(g.db, 'character', charId);
  const escrow = (orderId: number) => balanceOf(g.db, 'order', orderId);
  const order = async (id: number) => (await g.db.query<OrderRow>(`select * from market_order where id = $1`, [id]))[0];
  const hangarQty = async (charId: number, station = HOME, typeKey = 'tw') => {
    const rows = await g.db.query<ItemRow>(
      `select * from item where owner_type = 'character' and owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = $3`,
      [charId, station, typeKey],
    );
    return rows.reduce((s, r) => s + r.quantity, 0);
  };
  const sell = (charId: number, itemId: number, price: number, quantity: number, station = HOME) =>
    m.place(charId, { stationId: station, typeKey: 'tw', isBuy: false, price, quantity, durationDays: 1, itemId });
  const buy = (charId: number, price: number, quantity: number, extra: { station?: number; range?: 'station' | 'system' | 'region' | 1 | 2 | 3 | 4 | 5; minQuantity?: number } = {}) =>
    m.place(charId, { stationId: extra.station ?? HOME, typeKey: 'tw', isBuy: true, price, quantity, durationDays: 1, range: extra.range, minQuantity: extra.minQuantity });
  return { g, m, player, give, bal, escrow, order, hangarQty, sell, buy };
}

const ok = <T>(r: T | Fail): T => {
  if (r && typeof r === 'object' && 'code' in (r as object)) throw new Error(`失败：${JSON.stringify(r)}`);
  return r as T;
};
const k = testPack.economy;
const tax = (coins: number) => salesTax(coins, 3, k);

describe('market', () => {
  it('物品获取按站点显示自己的库存及其他玩家的在售报价', async () => {
    const { g, player, give, sell, buy } = await setup();
    const me = await player('采购学员');
    const seller = await player('供货商人');
    const stock = await give(me, 45);
    await give(me, 7, SAME_SYS);
    ok(await sell(me, stock, 1200, 5));
    ok(await buy(me, 600, 5));
    ok(await sell(seller, await give(seller, 50), 1600, 20));
    const view = await itemSources(g, me, map.stations[HOME].systemId, HOME, 'tw');
    expect(view.stock.map(row => [row.stationId, row.quantity])).toEqual([[HOME, 40], [SAME_SYS, 7]]);
    expect(view.offers).toHaveLength(1);
    expect(view.offers[0]).toMatchObject({ stationId: HOME, jumps: 0, price: 1600, quantity: 20, npc: false });
  });

  it('takes the NPC faction standing discount off the initial broker fee', async () => {
    const { g, player, buy } = await setup();
    const charId = await player('友好商人', 10_000_000, 5);
    const result = ok(await buy(charId, 100_000_000, 1));
    expect(result.fees.broker).toBe(9_300);
    expect(await g.db.query(`select amount from wallet_ledger where code='S02' and ref_type='order' and ref_id=$1`, [result.restingOrderId]))
      .toEqual([{ amount: -9_300 }]);
  });
  it('credits the seller for actual completed sales across separate matching transactions', async () => {
    const { g, player, give, sell, buy } = await setup();
    const seller = await player('训练卖家');
    const buyer = await player('训练买家');
    const price = 7_500_000;
    const item = await give(seller, 2);
    ok(await sell(seller, item, price, 2));
    ok(await buy(buyer, price, 1));
    ok(await buy(buyer, price, 1));
    expect(await g.db.query(`select character_id,delta,ref_type from training_ledger where source='trade'`))
      .toEqual([{ character_id: seller, delta: 20, ref_type: 'trade' }]);
  });
  it('sell order matches best buy price then time', async () => {
    const { g, player, give, sell, buy, order, hangarQty } = await setup();
    const [b1, b2, b3, s] = [await player('买一'), await player('买二'), await player('买三'), await player('卖方')];
    const o1 = ok(await buy(b1, 10_000, 10));
    clock += 1000;
    const o2 = ok(await buy(b2, 10_000, 10));
    const o3 = ok(await buy(b3, 12_000, 4));
    const o4 = ok(await buy(b3, 9_000, 10));
    const it = await give(s, 30);
    clock += 1000;
    const r = ok(await sell(s, it, 8_000, 20));
    // 价格优先（120 先成交），同价按时间（买一先于买二），成交价 = 买单价，卖到 80 以上的都吃
    expect(r.filled).toBe(20);
    expect(r.restingOrderId).toBeNull();
    const trades = await g.db.query<{ buy_order_id: number; qty: number; price: number }>(`select buy_order_id, qty, price from market_trade order by id`);
    expect(trades).toEqual([
      { buy_order_id: o3.restingOrderId, qty: 4, price: 12_000 },
      { buy_order_id: o1.restingOrderId, qty: 10, price: 10_000 },
      { buy_order_id: o2.restingOrderId, qty: 6, price: 10_000 },
    ]);
    expect((await order(o2.restingOrderId!)).qty_left).toBe(4);
    expect((await order(o4.restingOrderId!)).qty_left).toBe(10);
    expect(await hangarQty(b1)).toBe(10);
    expect(await hangarQty(b3)).toBe(4);
    expect(await hangarQty(s)).toBe(10);
    expect(r.avgPrice).toBe(Math.round((4 * 12_000 + 16 * 10_000) / 20));
  });

  it('trade price is resting order price and buyer refunded difference', async () => {
    const { player, give, sell, buy, bal, escrow } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    const it = await give(s, 10);
    const s0 = await bal(s);
    ok(await sell(s, it, 5_000, 10)); // 50.00 币
    expect(await bal(s)).toBe(s0 - 100); // 挂单费至少 100
    const b0 = await bal(b);
    // 买单出价 60，挂 20 件：10 件按 50 成交，剩 10 件按 60 托管
    const r = ok(await buy(b, 6_000, 20));
    expect(r).toMatchObject({ filled: 10, avgPrice: 5_000 });
    const rest = coinsOf(6_000, 10);
    expect(await escrow(r.restingOrderId!)).toBe(rest);
    expect(r.fees.broker).toBe(brokerFee(rest, 3, k));
    expect(await bal(b)).toBe(b0 - 500 - rest - r.fees.broker);
    expect(await bal(s)).toBe(s0 - 100 + 500 - tax(500));
    // 托管有半币（60.50 × 3 = 181.5 → 182）时多次部分成交：托管恰好够付、最后归零
    const b2 = await player('买方二');
    const o = ok(await buy(b2, 6_050, 3));
    expect(await escrow(o.restingOrderId!)).toBe(182);
    const paid: number[] = [];
    for (let i = 0; i < 3; i++) paid.push(ok(await sell(s, await give(s, 1), 6_050, 1)).filled);
    expect(paid).toEqual([1, 1, 1]);
    expect(await escrow(o.restingOrderId!)).toBe(0);
  });

  it('buy order range covers station system jumps region', async () => {
    expect(rangeCovers(map, HOME, HOME, 'station')).toBe(true);
    expect(rangeCovers(map, HOME, SAME_SYS, 'station')).toBe(false);
    expect(rangeCovers(map, HOME, SAME_SYS, 'system')).toBe(true);
    expect(rangeCovers(map, HOME, ONE_JUMP, 'system')).toBe(false);
    expect(rangeCovers(map, HOME, ONE_JUMP, 1)).toBe(true);
    expect(rangeCovers(map, HOME, TWO_JUMPS, 1)).toBe(false);
    expect(rangeCovers(map, HOME, TWO_JUMPS, 2)).toBe(true);
    expect(rangeCovers(map, HOME, FOUR_JUMPS, 3)).toBe(false);
    expect(rangeCovers(map, HOME, FOUR_JUMPS, 4)).toBe(true);
    expect(rangeCovers(map, HOME, FOUR_JUMPS, 'region')).toBe(true);
    expect(rangeCovers(map, HOME, OTHER_REGION, 'region')).toBe(false);

    const { player, give, sell, buy, order, hangarQty } = await setup();
    const [s, b1, b2] = [await player('卖方'), await player('买一'), await player('买二')];
    const near = ok(await buy(b1, 1_000, 5, { range: 1 }));
    const far = ok(await buy(b2, 900, 5, { range: 2 }));
    // 卖单挂在 2 跳外的玄京：只有范围 2 的买单覆盖（价格更低也轮到它）
    const r = ok(await sell(s, await give(s, 5, TWO_JUMPS), 800, 5, TWO_JUMPS));
    expect(r.filled).toBe(5);
    expect((await order(near.restingOrderId!)).qty_left).toBe(5);
    expect((await order(far.restingOrderId!)).state).toBe('filled');
    // 物品留在卖方空间站
    expect(await hangarQty(b2, TWO_JUMPS)).toBe(5);
    expect(await hangarQty(b2, HOME)).toBe(0);
  });

  it('fees and taxes match 5.4 at skill level 3', async () => {
    expect(salesTaxRate(3, k)).toBeCloseTo(0.021, 12);
    expect(brokerFeeRate(3, k)).toBeCloseTo(0.0123, 12);
    expect(salesTax(1_000_000, 3, k)).toBe(21_000);
    expect(brokerFee(1_000_000, 3, k)).toBe(12_300);
    expect(brokerFee(1_000, 3, k)).toBe(100);
    expect(relistFee(1_000_000, k)).toBe(3_000);
    expect(relistFee(10_000, k)).toBe(100);
    expect(orderLimit(3, k)).toBe(89);

    const { g, m, player, give, sell, bal } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    const s0 = await bal(s);
    const quote=await m.feeRates(s,HOME);
    expect(quote).toMatchObject({tax:0.021,broker:0.0123,implant:1,lord:0,tariff:0,brokerOwner:0});
    const placed = ok(await sell(s, await give(s, 1_000), 100_000, 1_000)); // 1,000 币 × 1,000 = 100 万
    expect(placed.fees.broker).toBe(12_300);
    const r = ok(await m.instant(b, { typeKey: 'tw', isBuy: true, quantity: 1_000, limitPrice: 100_000 }));
    expect(r).toMatchObject({ filled: 1_000, restingOrderId: null, fees: { broker: 0 } });
    expect(await bal(s)).toBe(s0 - 12_300 + 1_000_000 - 21_000);
    const codes = await g.db.query<{ code: string; amount: number }>(
      `select code, amount from wallet_ledger where wallet_key = $1 and code <> 'F10' order by id`,
      [`character:${s}:1`],
    );
    expect(codes).toEqual([
      { code: 'S02', amount: -12_300 },
      { code: 'T', amount: 1_000_000 },
      { code: 'S01', amount: -21_000 },
    ]);
  });

  it('modify charges fee obeys 3-minute cooldown and rematches', async () => {
    const { g, m, player, give, sell, buy, bal, escrow, order } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    ok(await sell(s, await give(s, 10), 10_000, 10));
    const o = ok(await buy(b, 8_000, 10));
    const id = o.restingOrderId!;
    const b0 = await bal(b);
    const r1 = ok(await m.modify(b, id, 9_000));
    expect(r1).toMatchObject({ filled: 0, restingOrderId: id, fees: { broker: relistFee(coinsOf(9_000, 10), k) } });
    expect(await escrow(id)).toBe(coinsOf(9_000, 10));
    expect(await bal(b)).toBe(b0 - 100 - (coinsOf(9_000, 10) - coinsOf(8_000, 10)));
    // 3 分钟内再改：冷却
    clock += 60_000;
    expect(await m.modify(b, id, 9_500)).toEqual({ code: 'ON_COOLDOWN', params: { remaining: 120 } });
    // 冷却过后改到卖价：按进场订单重新撮合，成交价 = 卖单价
    clock += 120_000;
    const r2 = ok(await m.modify(b, id, 11_000));
    expect(r2).toMatchObject({ filled: 10, avgPrice: 10_000, restingOrderId: null });
    expect((await order(id)).state).toBe('filled');
    expect(await escrow(id)).toBe(0);
    expect(await bal(b)).toBe(b0 - 100 - 100 - (coinsOf(9_000, 10) - coinsOf(8_000, 10)) - coinsOf(10_000, 10) + coinsOf(9_000, 10));
    // 改价重置时间优先
    expect((await order(id)).issued_at).toBe(clock);
    const s02 = await g.db.query(`select 1 from wallet_ledger where wallet_key = $1 and code = 'S02'`, [`character:${b}:1`]);
    expect(s02).toHaveLength(3); // 挂单费 + 两次改价费
  });

  it('cancel returns escrow keeps broker fee', async () => {
    const { m, player, give, sell, buy, bal, escrow, order, hangarQty } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    const b0 = await bal(b);
    const o = ok(await buy(b, 5_000, 10));
    expect(await escrow(o.restingOrderId!)).toBe(500);
    await expect(economyOf(game!).wallets.escrowOf(b)).resolves.toMatchObject({ orders: 500 });
    expect(await m.cancel(b, o.restingOrderId!)).toBeNull();
    expect(await escrow(o.restingOrderId!)).toBe(0);
    expect(await bal(b)).toBe(b0 - 100);
    expect((await order(o.restingOrderId!)).state).toBe('cancelled');
    expect(await m.cancel(b, o.restingOrderId!)).toMatchObject({ code: 'INVALID_INPUT' });
    // 卖单撤单：物品回机库
    const so = ok(await sell(s, await give(s, 7), 20_000, 7));
    expect(await hangarQty(s)).toBe(0);
    expect(await m.cancel(b, so.restingOrderId!)).toEqual({ code: 'NO_PERMISSION' });
    expect(await m.cancel(s, so.restingOrderId!)).toBeNull();
    expect(await hangarQty(s)).toBe(7);
  });

  it('expired orders return items and money', async () => {
    const { g, player, give, sell, buy, bal, escrow, order, hangarQty } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    const so = ok(await sell(s, await give(s, 4), 30_000, 4));
    const b0 = await bal(b);
    const bo = ok(await buy(b, 1_000, 10));
    clock += 86_400_000 - 1;
    await g.scheduler.runDue(clock);
    expect((await order(so.restingOrderId!)).state).toBe('open');
    clock += 20_000;
    await g.scheduler.runDue(clock);
    expect((await order(so.restingOrderId!)).state).toBe('expired');
    expect((await order(bo.restingOrderId!)).state).toBe('expired');
    expect(await hangarQty(s)).toBe(4);
    expect(await escrow(bo.restingOrderId!)).toBe(0);
    expect(await bal(b)).toBe(b0 - 100);
    const out = await g.db.query(`select 1 from item_ledger where code = 'ESCROW_OUT'`);
    expect(out.length).toBeGreaterThan(0);
  });

  it('instant trade leaves no resting order', async () => {
    const { g, m, player, give, sell, buy, bal, hangarQty } = await setup();
    const [s, b] = [await player('卖方'), await player('买方')];
    ok(await sell(s, await give(s, 5), 10_000, 5));
    const b0 = await bal(b);
    const r = ok(await m.instant(b, { typeKey: 'tw', isBuy: true, quantity: 10, limitPrice: 20_000 }));
    expect(r).toEqual({ filled: 5, avgPrice: 10_000, restingOrderId: null, fees: { tax: 0, broker: 0 } } satisfies TradeResult);
    expect(await bal(b)).toBe(b0 - 500);
    expect(await hangarQty(b)).toBe(5);
    // 立即卖出：只卖给出价 ≥ 限价的买单，剩下的留在机库
    ok(await buy(b, 5_000, 3));
    ok(await buy(b, 3_000, 3));
    const it = await give(s, 5);
    const r2 = ok(await m.instant(s, { typeKey: 'tw', isBuy: false, quantity: 5, limitPrice: 4_000, stationId: HOME, itemId: it }));
    expect(r2).toMatchObject({ filled: 3, avgPrice: 5_000, restingOrderId: null, fees: { tax: tax(150), broker: 0 } });
    expect(await hangarQty(s)).toBe(2);
    const open = await g.db.query(`select 1 from market_order where character_id = $1 and state = 'open'`, [s]);
    expect(open).toHaveLength(0);
  });

  it('order count limit is 89', async () => {
    const { player, buy } = await setup();
    const b = await player('大户');
    for (let i = 0; i < 89; i++) ok(await buy(b, 100 + i, 1));
    expect(await buy(b, 1, 1)).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'orderLimit', limit: 89 } });
  });

  it('bound and unpackaged items cannot be sold', async () => {
    const { g, m, player, give, sell } = await setup();
    const s = await player('卖方');
    const boundShip = await g.assets.grant(s, 'qicheng', 1, HOME, 'GM');
    expect(await m.place(s, { stationId: HOME, typeKey: 'qicheng', isBuy: false, price: 100, quantity: 1, durationDays: 1, itemId: boundShip })).toMatchObject({
      code: 'INVALID_INPUT',
    });
    const boundItem = await give(s, 3);
    await g.db.query(`update item set bound = true where id = $1`, [boundItem]);
    expect(await sell(s, boundItem, 100, 3)).toEqual({ code: 'INVALID_INPUT', params: { reason: 'notTradable' } });
    expect(await m.instant(s, { typeKey: 'tw', isBuy: false, quantity: 1, limitPrice: 1, stationId: HOME, itemId: boundItem })).toEqual({
      code: 'INVALID_INPUT',
      params: { reason: 'notTradable' },
    });
    const [raw] = await g.db.query<{ id: number }>(
      `insert into item (type_key, quantity, owner_type, owner_id, location_type, location_id, packaged, bound, created_at, updated_at)
       values ('shuttle_spear', 1, 'character', $1, 'hangar', $2, false, false, 0, 0) returning id`,
      [s, HOME],
    );
    expect(await m.place(s, { stationId: HOME, typeKey: 'shuttle_spear', isBuy: false, price: 100, quantity: 1, durationDays: 1, itemId: raw.id })).toEqual({
      code: 'INVALID_INPUT',
      params: { reason: 'notTradable' },
    });
    // 失败不留订单、物品原地不动
    expect(await g.db.query(`select 1 from market_order`)).toHaveLength(0);
  });

  it('remote placement limited to current region', async () => {
    const { g, player, give, sell, buy } = await setup();
    const s = await player('卖方');
    // 本星域其他空间站可以远程挂单（物品须在那座站）
    ok(await sell(s, await give(s, 2, FOUR_JUMPS), 100, 2, FOUR_JUMPS));
    expect(await buy(s, 100, 1, { station: OTHER_REGION })).toEqual({ code: 'OUT_OF_RANGE', params: { reason: 'remoteRegion' } });
    // 角色到了那个星域就可以
    const sys = map.stations[OTHER_REGION].systemId;
    await g.db.query(`update ship set system_id = $2, station_id = $3 where pilot_character_id = $1`, [s, sys, OTHER_REGION]);
    ok(await buy(s, 100, 1, { station: OTHER_REGION }));
    expect(await buy(s, 100, 1, { station: HOME })).toMatchObject({ code: 'OUT_OF_RANGE' });
  });

  it('concurrent instant buys never oversell', async () => {
    const { g, m, player, give, sell, bal, order } = await setup();
    const s = await player('卖方');
    const so = ok(await sell(s, await give(s, 50), 1_000, 50));
    const buyers: number[] = [];
    for (let i = 0; i < 20; i++) buyers.push(await player(`抢购${i}`, 1_000));
    const before = await Promise.all(buyers.map((b) => bal(b)));
    const rs = await Promise.all(buyers.map((b) => m.instant(b, { typeKey: 'tw', isBuy: true, quantity: 5, limitPrice: 1_000 })));
    const filled = rs.map((r) => ok(r).filled);
    expect(filled.reduce((a, b) => a + b, 0)).toBe(50);
    expect(filled.filter((f) => f === 5)).toHaveLength(10);
    expect((await order(so.restingOrderId!)).state).toBe('filled');
    const after = await Promise.all(buyers.map((b) => bal(b)));
    for (let i = 0; i < 20; i++) expect(before[i] - after[i]).toBe(filled[i] * 10);
    const [neg] = await g.db.query<{ n: number }>(`select count(*)::int as n from item where quantity <= 0`);
    expect(neg.n).toBe(0);
    const [left] = await g.db.query<{ n: number }>(`select count(*)::int as n from item where location_type = 'order'`);
    expect(left.n).toBe(0);
  });
});
