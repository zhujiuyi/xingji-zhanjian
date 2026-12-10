import type { EconomyConstants } from '../config/types';
import type { OrderRange } from '../econ/types';
import type { StarMap } from '../world/starMap';

/**
 * 市场公式（M2 任务 6；《经济与产业设计》5.2～5.4）。服务器撮合和客户端费用预览共用，只写一份。
 * 金额口径（“已拍板的问题”2）：单价以 0.01 币存整数；这里的 totalCoins、返回的税费都是整币（四舍五入）。
 * 技能等级 M2 统一按 3 级（工程决定 1）。
 */

export type { OrderRange } from '../econ/types';

type MarketK = Pick<EconomyConstants, 'market'>;

/** 订单数上限的默认常数（配置缺失时兜底，5.2）。 */
const DEFAULT_LIMIT = { orderLimitBase: 5, orderLimitPerLevel: { trade: 4, wholesale: 8, tycoon: 16 } };

/** 比例按百万分之一取整后再算，避免 0.015 − 0.0027 这类浮点尾差。 */
const ppm = (rate: number): number => Math.round(rate * 1_000_000);

/** totalCoins × rate，四舍五入到整币（整数运算）。 */
export function rateOf(totalCoins: number, rate: number): number {
  if (totalCoins <= 0) return 0;
  const r = totalCoins * ppm(rate);
  const q = Math.floor(r / 1_000_000);
  const rem = r - q * 1_000_000;
  return q + (rem * 2 >= 1_000_000 ? 1 : 0);
}

/** 交易税率：3% −「税务学」每级 0.3%，最低 1.5%（3 级 = 2.1%）。 */
export function salesTaxRate(lvl: number, k: MarketK): number {
  const m = k.market;
  return ppm(Math.max(m.salesTaxMin, m.salesTaxBase - m.salesTaxPerLevel * lvl)) / 1_000_000;
}

/** 交易税（卖方付，整币）= 成交额 × 交易税率，四舍五入。 */
export function salesTax(totalCoins: number, lvl: number, k: MarketK): number {
  return rateOf(totalCoins, salesTaxRate(lvl, k));
}

/** 挂单费率：1.5% −「经纪学」每级 0.09%，最低 0.5%（3 级 = 1.23%）。 */
export function brokerFeeRate(lvl: number, k: MarketK): number {
  const m = k.market;
  return ppm(Math.max(m.brokerFeeMinRate, m.brokerFeeBase - m.brokerFeePerLevel * lvl)) / 1_000_000;
}

/** 挂单费（整币）= 挂单总额 × 挂单费率，四舍五入，至少 100 币。立即成交的部分不收。 */
export function brokerFee(totalCoins: number, lvl: number, k: MarketK, standingDiscount = 0): number {
  return Math.max(k.market.brokerFeeMinCoins, rateOf(totalCoins, Math.max(0, brokerFeeRate(lvl, k) - standingDiscount)));
}

/** 改价费（整币）= 改价后剩余总额 × 0.3%，四舍五入，至少 100 币。 */
export function relistFee(totalCoins: number, k: MarketK): number {
  return Math.max(k.market.relistFeeMinCoins, rateOf(totalCoins, k.market.relistFeeRate));
}

/** 订单数上限 = 5 + 交易学 × 4 + 批发 × 8 + 巨贾 × 16（三项技能同为 lvl；3 级 = 89）。 */
/** 订单上限（M4：三个交易技能各自的等级）= 基础 + 交易学 × 4 + 批发 × 8 + 巨贾 × 16（每级值取配置）。 */
export function orderLimitOf(lv: { trade: number; wholesale: number; tycoon: number }, k?: MarketK): number {
  const m = k?.market ?? DEFAULT_LIMIT;
  const p = m.orderLimitPerLevel;
  return m.orderLimitBase + lv.trade * p.trade + lv.wholesale * p.wholesale + lv.tycoon * p.tycoon;
}

export function orderLimit(lvl: number, k?: MarketK): number {
  const m = k?.market ?? DEFAULT_LIMIT;
  const p = m.orderLimitPerLevel;
  return m.orderLimitBase + lvl * (p.trade + p.wholesale + p.tycoon);
}

// —— 范围与跳数 ——

const RANGES: readonly OrderRange[] = ['station', 'system', 1, 2, 3, 4, 5, 'region'];

/** 是否合法的买单范围。 */
export function isOrderRange(v: unknown): v is OrderRange {
  return RANGES.includes(v as OrderRange);
}

/** 范围 → 库里的文本（'station' / 'system' / '1'～'5' / 'region'）。 */
export const rangeToText = (r: OrderRange): string => String(r);

/** 库里的文本 → 范围（不认识的按 station）。 */
export function rangeFromText(s: string): OrderRange {
  if (s === 'system' || s === 'region' || s === 'station') return s;
  const n = Number(s);
  return n >= 1 && n <= 5 && Number.isInteger(n) ? (n as OrderRange) : 'station';
}

const bfsCache = new WeakMap<StarMap, Map<number, Map<number, number>>>();

/** 两个星系之间的最少跳数（广度优先，按起点缓存；不可达为 Infinity）。 */
export function systemJumps(map: StarMap, from: number, to: number): number {
  if (from === to) return 0;
  let perMap = bfsCache.get(map);
  if (!perMap) {
    perMap = new Map();
    bfsCache.set(map, perMap);
  }
  let dist = perMap.get(from);
  if (!dist) {
    dist = new Map([[from, 0]]);
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      const d = dist.get(u)!;
      for (const gid of map.systems[u]?.gateIds ?? []) {
        const v = map.gates[gid].destSystemId;
        if (!dist.has(v)) {
          dist.set(v, d + 1);
          queue.push(v);
        }
      }
    }
    perMap.set(from, dist);
  }
  return dist.get(to) ?? Infinity;
}

/**
 * 挂在 orderStation 的买单（范围 range）是否覆盖 otherStation（5.2、5.3）：
 * 本站 = 同一空间站；本星系 = 同一星系；1～5 = 星系跳数不超过；全星域 = 同一星域。
 */
export function rangeCovers(map: StarMap, orderStation: number, otherStation: number, range: OrderRange): boolean {
  const a = map.stations[orderStation];
  const b = map.stations[otherStation];
  if (!a || !b) return false;
  if (range === 'station') return orderStation === otherStation;
  if (range === 'system') return a.systemId === b.systemId;
  const ra = map.systems[a.systemId].regionId;
  const rb = map.systems[b.systemId].regionId;
  if (range === 'region') return ra === rb;
  return systemJumps(map, a.systemId, b.systemId) <= range;
}
