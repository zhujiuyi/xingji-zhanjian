import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { MarketBookView, OrderView, PricePoint } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { brokerFee, rangeCovers, rateOf, relistFee, salesTax } from '@xj/shared/formulas/market';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import {
  categoryTree,
  chartModel,
  expiresText,
  marketErrorText,
  marketItems,
  marketStations,
  modifyButton,
  orderRow,
  parsePrice,
  parseQuantity,
  previewModify,
  previewTrade,
  priceText,
  searchItems,
  sortOrders,
  tradeRequest,
} from './marketState';

const pack = loadConfigPack();
const map = loadStarMap();
const k = pack.economy;

// 找一个至少有两座市场空间站、分属不同星系的星域
const region = Object.values(map.regions).find((r) => new Set(marketStations(map, pack, r.id, null).map((s) => map.stations[s.id].systemId)).size >= 2)!;
const stations = marketStations(map, pack, region.id, region.capitalSystemId);
const here = stations[0].id;
const far = stations.find((s) => map.stations[s.id].systemId !== map.stations[here].systemId)!.id;

let nextId = 1;
const order = (o: Partial<OrderView> & Pick<OrderView, 'isBuy' | 'price' | 'quantityLeft'>): OrderView => ({
  id: nextId++,
  typeKey: 'grey_iron',
  quantityTotal: o.quantityLeft,
  stationId: here,
  systemId: map.stations[o.stationId ?? here].systemId,
  jumps: 0,
  range: 'station',
  minQuantity: 1,
  expiresAt: null,
  mine: false,
  npc: false,
  lastPriceChangeAt: null,
  ...o,
});

describe('market window logic', () => {
  it('fee preview equals shared formula', () => {
    const book: MarketBookView = {
      sells: [order({ isBuy: false, price: 1050, quantityLeft: 300, npc: true }), order({ isBuy: false, price: 1001, quantityLeft: 200 })],
      buys: [
        order({ isBuy: true, price: 990, quantityLeft: 150, range: 'region', npc: true }),
        order({ isBuy: true, price: 995, quantityLeft: 100, range: 'station', stationId: far }),
        order({ isBuy: true, price: 980, quantityLeft: 77, range: 'region' }),
      ],
    };

    // 立即卖出：只吃范围覆盖本站的买单（far 站的 station 范围买单跳过），按价格从高到低；交易税按笔
    const s = previewTrade({ side: 'sell', mode: 'instant', price: 900, qty: 200, stationId: here, book, map, k });
    expect(s.fills.map((f) => [f.price, f.qty])).toEqual([
      [990, 150],
      [980, 50],
    ]);
    const a1 = coinsOf(990, 150);
    const a2 = coinsOf(980, 77) - coinsOf(980, 27); // 玩家买单按托管口径
    expect(s.gross).toBe(a1 + a2);
    expect(s.tax).toBe(salesTax(a1, 3, k) + salesTax(a2, 3, k));
    expect(s.broker).toBe(0);
    expect(s.total).toBe(a1 + a2 - s.tax);

    // 挂卖单：价格交叉的部分立即成交，剩余收挂单费（至少 100），剩余部分的交易税按挂单价预估
    const p = previewTrade({ side: 'sell', mode: 'place', price: 985, qty: 1000, stationId: here, book, map, k });
    expect(p.filledNow).toBe(150);
    expect(p.rest).toBe(850);
    const rest = coinsOf(985, 850);
    expect(p.broker).toBe(brokerFee(rest, 3, k));
    expect(p.tax).toBe(salesTax(a1, 3, k) + salesTax(rest, 3, k));
    expect(p.total).toBe(a1 + rest - p.tax - p.broker);

    // 挂买单：全部挂出时，总支出 = 托管 + 挂单费；小额挂单费按最低 100 币
    const b = previewTrade({ side: 'buy', mode: 'place', price: 500, qty: 10, stationId: here, range: 'station', book, map, k });
    expect(b.filledNow).toBe(0);
    expect(b.escrow).toBe(coinsOf(500, 10));
    expect(b.broker).toBe(brokerFee(coinsOf(500, 10), 3, k));
    expect(b.broker).toBe(100);
    expect(b.total).toBe(b.escrow + b.broker);
    expect(b.needBalance).toBe(coinsOf(500, 10) + brokerFee(coinsOf(500, 10), 3, k));

    // 立即买入：从最低卖价吃起，不收税费
    const ib = previewTrade({ side: 'buy', mode: 'instant', price: 1050, qty: 250, stationId: null, book, map, k });
    expect(ib.fills.map((f) => [f.price, f.qty])).toEqual([
      [1001, 200],
      [1050, 50],
    ]);
    expect(ib.total).toBe(coinsOf(1001, 200) + coinsOf(1050, 50));
    expect(ib.tax + ib.broker).toBe(0);

    // 改价费 = relistFee(新价 × 剩余)
    const m = previewModify({ isBuy: true, price: 1000, quantityLeft: 5000 }, 1100, k);
    expect(m.fee).toBe(relistFee(coinsOf(1100, 5000), k));
    expect(m.escrowDelta).toBe(coinsOf(1100, 5000) - coinsOf(1000, 5000));
    const playerStation = previewModify({ isBuy: true, price: 1000, quantityLeft: 5000, relistSurchargeRate: 0.02 }, 1100, k);
    expect(playerStation.fee).toBe(m.fee + rateOf(coinsOf(1100, 5000), 0.02));
  });

  it('price input accepts two decimals and clamps quantity', () => {
    expect(parsePrice('12.34')).toEqual({ value: 1234, text: '12.34', note: null });
    expect(parsePrice('1,234.5').value).toBe(123450);
    const r = parsePrice('5.678');
    expect(r.value).toBe(567);
    expect(r.text).toBe('5.67');
    expect(r.note).toContain('两位小数');
    expect(parsePrice('0.01').value).toBe(1);
    expect(parsePrice('0').value).toBeNull();
    expect(parsePrice('abc').value).toBeNull();
    expect(parsePrice('7').value).toBe(700);
    expect(priceText(1234)).toBe('12.34');
    expect(priceText(700)).toBe('7');

    expect(parseQuantity('25', 100)).toMatchObject({ value: 25, note: null });
    const q = parseQuantity('5000', 1200);
    expect(q.value).toBe(1200);
    expect(q.text).toBe('1200');
    expect(q.note).toContain('上限');
    expect(parseQuantity('1.5', 100).value).toBe(15); // 小数点被去掉：只接受整数字符
    expect(parseQuantity('', 100).value).toBeNull();
  });

  it('order tables sort by price and show jumps', () => {
    const sells = [
      order({ isBuy: false, price: 1200, quantityLeft: 5, jumps: 2 }),
      order({ isBuy: false, price: 1000, quantityLeft: 5, jumps: 3 }),
      order({ isBuy: false, price: 1000, quantityLeft: 5, jumps: 1 }),
      order({ isBuy: false, price: 900, quantityLeft: 0, npc: true }), // NPC 卖完：剩余 0 不显示
    ];
    expect(sortOrders(sells, 'sell').map((o) => [o.price, o.jumps])).toEqual([
      [1000, 1],
      [1000, 3],
      [1200, 2],
    ]);
    const buys = [order({ isBuy: true, price: 800, quantityLeft: 5 }), order({ isBuy: true, price: 950, quantityLeft: 5, jumps: -1 })];
    expect(sortOrders(buys, 'buy').map((o) => o.price)).toEqual([950, 800]);
    expect(sortOrders(sells, 'sell', 'jumps').map((o) => o.jumps)).toEqual([1, 2, 3]);

    const now = Date.UTC(2026, 11, 8);
    const row = orderRow(order({ isBuy: true, price: 123456, quantityLeft: 1500, jumps: -1, range: 3, mine: true, expiresAt: now + 2 * 86_400_000 + 3 * 3_600_000 }), map, now);
    expect(row).toMatchObject({ price: '1,234.56', quantity: '1,500', jumps: '不可达', range: '3 跳', expires: '2天3时', mine: true });
    expect(row.location).toBe(map.stations[here].name);
    expect(orderRow(order({ isBuy: false, price: 100, quantityLeft: 1, jumps: 4, npc: true }), map, now)).toMatchObject({ jumps: '4', expires: '—', npc: true });
    expect(expiresText(now + 90 * 60_000, now)).toBe('1时30分');
  });

  it('modify button disabled during cooldown', () => {
    const cd = k.market.modifyCooldownS;
    expect(cd).toBe(180);
    const now = 1_000_000_000;
    // 第一次改价不受冷却限制
    expect(modifyButton({ lastPriceChangeAt: null }, now, cd)).toEqual({ disabled: false, remaining: 0, label: '改价' });
    const b = modifyButton({ lastPriceChangeAt: now - 60_000 }, now, cd);
    expect(b.disabled).toBe(true);
    expect(b.remaining).toBe(120);
    expect(b.label).toContain('120');
    expect(modifyButton({ lastPriceChangeAt: now - 179_500 }, now, cd).remaining).toBe(1);
    expect(modifyButton({ lastPriceChangeAt: now - 180_000 }, now, cd).disabled).toBe(false);
  });

  it('category tree, pinyin search and favorites', () => {
    const items = marketItems(pack);
    expect(items.some((i) => i.typeKey === 'courier_crate')).toBe(false);
    expect(searchItems(items, 'ht').map((i) => i.name)).toEqual(expect.arrayContaining(['灰铁', '辉钛']));
    // M4 任务 4 起物品变多（改装件蓝图等首字母也能匹配），只要求长戟蓝图在结果里
    expect(searchItems(items, 'cjlt').map((i) => i.typeKey)).toContain('long_ji_bpo');
    expect(searchItems(items, '灰铁').map((i) => i.typeKey)).toEqual(['grey_iron']);
    const tree = categoryTree(items, '', ['grey_iron']);
    expect(tree.map((g) => g.label)).toEqual(['收藏', '矿石', '矿物', '材料', '行星产品', '舰船', '模块', '蓝图', '技能书', '植入体', '建筑套件']);
    expect(items.length).toBe(Object.values(pack.items).filter(item=>item.tradable).length);
    expect(tree[0].items.map((i) => i.typeKey)).toEqual(['grey_iron']);
    expect(categoryTree(items, 'zz', []).length).toBe(0);
  });

  it('trade dialog builds instant and place payloads', () => {
    const base = { typeKey: 'grey_iron', price: 512, quantity: 1000, durationDays: 30, range: 'system' as const, minQuantity: 5 };
    expect(tradeRequest({ ...base, side: 'buy', mode: 'instant', stationId: null })).toEqual({
      type: MsgType.InstantTrade,
      payload: { typeKey: 'grey_iron', isBuy: true, quantity: 1000, limitPrice: 512 },
    });
    expect(tradeRequest({ ...base, side: 'sell', mode: 'place', stationId: here, itemId: 9 })).toEqual({
      type: MsgType.PlaceOrder,
      payload: { stationId: here, typeKey: 'grey_iron', isBuy: false, price: 512, quantity: 1000, durationDays: 30, itemId: 9 },
    });
    expect(tradeRequest({ ...base, side: 'buy', mode: 'place', stationId: here })).toMatchObject({ payload: { range: 'system', minQuantity: 5 } });
    expect(tradeRequest({ ...base, side: 'sell', mode: 'instant', stationId: here, itemId: null })).toEqual({ error: '请选择要卖出的物品堆' });
    expect(rangeCovers(map, here, far, 'system')).toBe(false);
  });

  it('price chart places today point and volume bars', () => {
    const day = 86_400_000;
    const now = Date.UTC(2026, 11, 8, 13);
    const today = Math.floor(now / day) * day;
    const pt = (t: number, vwap: number, volume: number): PricePoint => ({ t, open: vwap, high: vwap, low: vwap, close: vwap, vwap, volume, orders: 1 });
    const m = chartModel([pt(today - day, 500, 10), pt(today, 520, 1000)], '90d', now, 800, 300, 510);
    expect(m.line.length).toBe(2);
    expect(m.line[1].p.t).toBe(today);
    expect(m.line[1].x).toBeGreaterThan(m.line[0].x);
    expect(m.line[1].y).toBeLessThan(m.line[0].y); // 价高在上
    expect(m.bars[1].h).toBeGreaterThan(m.bars[0].h);
    expect(m.line[1].x).toBeLessThanOrEqual(m.plot.x + m.plot.w);
    expect(m.refY).not.toBeNull();
    expect(m.yTicks.length).toBeGreaterThan(0);
  });

  it('market error texts cover server reasons', () => {
    expect(marketErrorText('INVALID_INPUT', { reason: 'samePrice' })).toBe('新价格与原价格相同');
    expect(marketErrorText('OUT_OF_RANGE', { reason: 'remoteRegion' })).toContain('当前所在星域');
    expect(marketErrorText('INVALID_INPUT', { reason: 'orderLimit', limit: 89 })).toContain('89');
    expect(marketErrorText('NOT_ENOUGH_MONEY', { need: 12345 })).toContain('12,345');
    expect(marketErrorText('ON_COOLDOWN', { remaining: 42 })).toContain('42');
    expect(marketErrorText('NO_PERMISSION', { reason: 'auditFrozen' })).toContain('冻结');
  });
});
