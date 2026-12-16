import type { ConfigPack } from '@xj/shared/config/types';
import { systemGraph, type SecurityBand, type StarMap } from '@xj/shared/world/starMap';
import type { Queryable } from '../db/db';
import type { OrderRow } from './orderRepo';

export type RadarSecurityFilter = 'high' | 'low' | 'all';

export interface TradeRadarRoute {
  typeKey: string;
  buyStationId: number;
  buyStationName: string;
  buySystemId: number;
  buySystemName: string;
  buyRegionId: number;
  buyPrice: number;
  buyQty: number;
  sellStationId: number;
  sellStationName: string;
  sellSystemId: number;
  sellSystemName: string;
  sellRegionId: number;
  sellPrice: number;
  sellQty: number;
  unitVolume: number;
  /** 受货舱与买卖余量限制的单趟可运件数 */
  tradeQty: number;
  /** 扣 2% 估算税费后的单件净利（以 0.01 币计） */
  unitProfit: number;
  /** 单趟总净利（以 0.01 币计） */
  totalProfit: number;
  /** 利润率（%） */
  marginPct: number;
  /** 进货站 → 出货站最少星门跳数 */
  jumps: number;
  /** 途经所有星系中的最低安全区 */
  minBand: SecurityBand;
}

const BAND_RANK: Record<SecurityBand, number> = { high: 2, low: 1, null: 0 };

function shortestPathInfo(
  map: StarMap,
  adj: Map<number, number[]>,
  fromSys: number,
  toSys: number,
): { jumps: number; minBand: SecurityBand } | null {
  if (fromSys === toSys) {
    const b = map.systems[fromSys]?.band ?? 'high';
    return { jumps: 0, minBand: b };
  }
  const visited = new Set<number>([fromSys]);
  const startBand = map.systems[fromSys]?.band ?? 'high';
  let frontier: { id: number; minBand: SecurityBand }[] = [{ id: fromSys, minBand: startBand }];
  let jumps = 0;
  while (frontier.length > 0 && jumps < 25) {
    jumps++;
    const next: { id: number; minBand: SecurityBand }[] = [];
    for (const cur of frontier) {
      for (const nb of adj.get(cur.id) ?? []) {
        if (visited.has(nb)) continue;
        const nbBand = map.systems[nb]?.band ?? 'null';
        const minBand = BAND_RANK[nbBand] < BAND_RANK[cur.minBand] ? nbBand : cur.minBand;
        if (nb === toSys) return { jumps, minBand };
        visited.add(nb);
        next.push({ id: nb, minBand });
      }
    }
    frontier = next;
  }
  return null;
}

/**
 * 纯函数：从活跃订单簿扫描“低价卖单进货 → 高价买单出货”的真实可成交星际跑商套利路线。
 */
export function scanTradeArbitrage(
  pack: ConfigPack,
  map: StarMap,
  orders: readonly Pick<OrderRow, 'type_key' | 'is_buy' | 'station_id' | 'region_id' | 'price' | 'qty_left'>[],
  opts: { maxCargo?: number; security?: RadarSecurityFilter; limit?: number; taxRate?: number } = {},
): TradeRadarRoute[] {
  const maxCargo = Math.max(10, opts.maxCargo ?? 5000);
  const security = opts.security ?? 'all';
  const limit = opts.limit ?? 30;
  const taxRate = opts.taxRate ?? 0.02;
  const minBandAllowed = security === 'high' ? 2 : security === 'low' ? 1 : 0;

  const bestSell = new Map<string, (typeof orders)[number]>();
  const bestBuy = new Map<string, (typeof orders)[number]>();

  for (const o of orders) {
    if (o.qty_left <= 0 || !pack.items[o.type_key]?.tradable) continue;
    if (!map.stations[o.station_id]) continue;
    if (o.is_buy) {
      const cur = bestBuy.get(o.type_key);
      if (!cur || o.price > cur.price) bestBuy.set(o.type_key, o);
    } else {
      const cur = bestSell.get(o.type_key);
      if (!cur || o.price < cur.price) bestSell.set(o.type_key, o);
    }
  }

  const adj = systemGraph(map);
  const pathCache = new Map<string, { jumps: number; minBand: SecurityBand } | null>();
  const routes: TradeRadarRoute[] = [];

  for (const [typeKey, sell] of bestSell) {
    const buy = bestBuy.get(typeKey);
    if (!buy) continue;
    const netSellPrice = Math.floor(buy.price * (1 - taxRate));
    const unitProfit = netSellPrice - sell.price;
    if (unitProfit <= 0) continue;

    const it = pack.items[typeKey];
    const unitVol = Math.max(0.001, it.volume);
    const cargoFit = Math.floor(maxCargo / unitVol);
    if (cargoFit <= 0) continue;

    const stBuy = map.stations[sell.station_id];
    const stSell = map.stations[buy.station_id];
    const sysBuy = map.systems[stBuy.systemId];
    const sysSell = map.systems[stSell.systemId];
    if (!sysBuy || !sysSell) continue;

    const pKey = `${sysBuy.id}:${sysSell.id}`;
    let path = pathCache.get(pKey);
    if (path === undefined) {
      path = shortestPathInfo(map, adj, sysBuy.id, sysSell.id);
      pathCache.set(pKey, path);
    }
    if (!path || BAND_RANK[path.minBand] < minBandAllowed) continue;

    const tradeQty = Math.min(sell.qty_left, buy.qty_left, cargoFit);
    if (tradeQty <= 0) continue;
    const totalProfit = unitProfit * tradeQty;
    const marginPct = Math.round((unitProfit / Math.max(1, sell.price)) * 1000) / 10;

    routes.push({
      typeKey,
      buyStationId: stBuy.id,
      buyStationName: stBuy.name,
      buySystemId: sysBuy.id,
      buySystemName: sysBuy.name,
      buyRegionId: sell.region_id,
      buyPrice: sell.price,
      buyQty: sell.qty_left,
      sellStationId: stSell.id,
      sellStationName: stSell.name,
      sellSystemId: sysSell.id,
      sellSystemName: sysSell.name,
      sellRegionId: buy.region_id,
      sellPrice: buy.price,
      sellQty: buy.qty_left,
      unitVolume: it.volume,
      tradeQty,
      unitProfit,
      totalProfit,
      marginPct,
      jumps: path.jumps,
      minBand: path.minBand,
    });
  }

  routes.sort((a, b) => b.totalProfit - a.totalProfit || b.marginPct - a.marginPct);
  return routes.slice(0, limit);
}

let cachedOrders: { at: number; rows: OrderRow[] } | null = null;

/** 带 20 秒缓存的服务端跑商套利查询。 */
export async function queryTradeRadar(
  q: Queryable,
  pack: ConfigPack,
  map: StarMap,
  opts: { maxCargo?: number; security?: RadarSecurityFilter },
): Promise<{ routes: TradeRadarRoute[]; updatedAt: number }> {
  const now = Date.now();
  if (!cachedOrders || now - cachedOrders.at > 20_000) {
    const rows = await q.query<OrderRow>(
      `select type_key, is_buy, station_id, region_id, price, qty_left
       from market_order
       where state = 'open' and qty_left > 0 and (expires_at is null or expires_at > $1)`,
      [now],
    );
    cachedOrders = { at: now, rows };
  }
  const routes = scanTradeArbitrage(pack, map, cachedOrders.rows, opts);
  return { routes, updatedAt: cachedOrders.at };
}
