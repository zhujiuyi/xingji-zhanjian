import {rollMatches} from '@xj/shared/tech/spec';
import type { EconomyConstants } from '@xj/shared/config/types';
import type { InstantTradePayload, MarketBookView, TradeResult } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { StarMap } from '@xj/shared/world/starMap';
import { deliveries, MAX_PRICE, previewTrade } from '../market/marketState';

/**
 * 装配窗口的“市场”页签与“一键购买缺件”：在当前星域按最便宜的卖单立即买入（InstantTrade 325），
 * 限价取会成交的最高一笔单价，避免多付；成交物品留在各卖方空间站（市场规则 5.3）。
 */

export interface BuyLine {
  typeKey: string;
  /** 想买的数量 */
  want: number;
  /** 按现有卖单能买到的数量 */
  qty: number;
  /** 限价（0.01 币）= 会成交的最高单价；买不到为 0 */
  limitPrice: number;
  /** 合计（整币） */
  total: number;
  /** 成交后物品所在空间站与数量 */
  selected?:string[];
  where: { stationId: number; qty: number }[];
}

export interface BuyPlan {
  lines: BuyLine[];
  /** 全部合计（整币） */
  total: number;
  /** 有买不全的 */
  short: boolean;
}

/** 按订单簿算购买方案（books：物品 → 当前星域的订单簿）。 */
export function buildBuyPlan(
  needs: { typeKey: string; count: number }[],
  books: Record<string, MarketBookView | null | undefined>,
  map: StarMap,
  k: Pick<EconomyConstants, 'market'>,
): BuyPlan {
  const remaining=new Map<number,number>();
  const lines: BuyLine[] = needs
    .filter((n) => n.count > 0)
    .map((n) => {
      const raw=books[n.typeKey];
      const book=raw&&{...raw,sells:raw.sells.filter(o=>rollMatches(n.typeKey,o.typeKey)).map(o=>({...o,quantityLeft:remaining.get(o.id)??o.quantityLeft}))};
      if (!book) return { typeKey: n.typeKey, want: n.count, qty: 0, limitPrice: 0, total: 0, where: [] };
      const p = previewTrade({ side: 'buy', mode: 'instant', price: MAX_PRICE, qty: n.count, stationId: null, book, map, k });
      const selected=p.fills.map(fill=>{
        const offer=book.sells.find(o=>o.id===fill.orderId)!;
        remaining.set(offer.id,offer.quantityLeft-fill.qty);
        return offer.typeKey;
      });
      return {
        ...(selected.some(v=>v.includes('~'))?{selected}:{}),
        typeKey: n.typeKey,
        want: n.count,
        qty: p.filledNow,
        limitPrice: p.fills.reduce((m, f) => Math.max(m, f.price), 0),
        total: p.total,
        where: deliveries(p.fills),
      };
    });
  return { lines, total: lines.reduce((s, l) => s + l.total, 0), short: lines.some((l) => l.qty < l.want) };
}

/** 方案 → InstantTrade 请求（买不到的行跳过）。 */
export function buyRequests(plan: BuyPlan): InstantTradePayload[] {
  return plan.lines.filter((l) => l.qty > 0).map((l) => ({ typeKey: l.typeKey, isBuy: true, quantity: l.qty, limitPrice: l.limitPrice }));
}

type Send = (type: MsgType, payload?: unknown) => Promise<{ ok: boolean; payload?: unknown }>;

/** 拉取若干物品在某星域的订单簿。 */
export async function loadBooks(regionId: number, typeKeys: string[], query: Send): Promise<Record<string, MarketBookView | null>> {
  const out: Record<string, MarketBookView | null> = {};
  for (const typeKey of [...new Set(typeKeys)]) {
    const r = await query(MsgType.MarketQuery, { regionId, typeKey });
    out[typeKey] = r.ok ? (r.payload as MarketBookView) : null;
  }
  return out;
}

/** 依次下单；返回实际买到的件数（失败的那笔由 send 提示原因）。 */
export async function runBuyPlan(plan: BuyPlan, send: Send): Promise<number> {
  let got = 0;
  for (const p of buyRequests(plan)) {
    const line=plan.lines.find(l=>l.typeKey===p.typeKey);
    const r = await send(MsgType.InstantTrade, line?.total?{...p,maxSpend:line.total}:p);
    if (r.ok) got += (r.payload as TradeResult | undefined)?.filled ?? 0;
  }
  return got;
}
