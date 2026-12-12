import type { ConfigPack } from '@xj/shared/config/types';
import type { OrderRange } from '@xj/shared/econ/types';
import { coinsOf } from '@xj/shared/formulas/economy';
import { rangeCovers, rangeFromText, salesTax } from '@xj/shared/formulas/market';
import type { StarMap } from '@xj/shared/world/starMap';
import { bail, type AssetService } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { moveMoney, type WalletKey } from '../economy/escrow';
import { counterOrders, escrowItems, insertTrade, setOrderLeft, type OrderRow } from './orderRepo';

/**
 * 撮合（M2 任务 6；《经济与产业设计》5.3）。在区域队列里、调用方的事务内执行。
 *
 * 进场订单（新挂单、立即买卖、改价后的订单）按价格优先、时间优先吃对手单，成交价 = 对手单（先挂单方）的价格。
 *
 * 资金（整币，“已拍板的问题”2）：
 * - 进场的是买单：成交额 g = coinsOf(p, q)，直接从买方角色钱包付出（挂单、改价时剩余部分的托管在撮合之后再按
 *   coinsOf(限价, 剩余) 存入，所以“按实际成交价扣、差价退回”自然成立，不会出现托管舍入不够付的情况）；
 *   卖方是玩家 → 成对 T 流水转给卖方；卖方是 NPC → 买方记 S07。
 * - 对手是玩家买单：从它的托管钱包付出 g = coinsOf(p, 成交前剩余) − coinsOf(p, 成交后剩余)，
 *   使托管余额始终恰好等于 coinsOf(价格, 剩余)（多次部分成交也不会因四舍五入透支或剩余）。
 * - 对手是 NPC 买单：卖方记 +g（F03）。
 * - 卖方是玩家时再记交易税 −round(g × 税率)（S01）；卖方是 NPC 不收税。
 * 物品：卖单托管或进场卖方的物品堆 → 买方在卖方所在空间站的个人机库（流水 TRADE）；买方是 NPC → NPC 物资库（NPC_BUY）。
 */

export interface MatchContext {
  eligible?:(id:number,key:string)=>Promise<boolean>;
  q: Queryable;
  pack: ConfigPack;
  map: StarMap;
  assets: AssetService;
  now: number;
  /** 卖方的税务学等级（M4 任务 8） */
  taxLevelOf: (charId: number) => Promise<number>;
  /** NPC 买单成交后的大类库存折算。由同一笔撮合事务提交。 */
  receiveNpcStock?: (regionId: number, typeKey: string, qty: number) => Promise<boolean>;
  /**
   * 卖方税费的挂接点（M5 任务 12）：按交割空间站改交易税（玩家空间站口径）、加收封地交易附加税（T 转给领主军团）。
   * 缺省 = 交易税全额回收（S01）。
   */
  sellerFees?: (stationId: number, sellerId: number, amount: number, baseTax: number) => Promise<{ tax: number; lord: { corpId: number; amount: number; refType?: string } | null }>;
  sellerTariff?: (stationId: number, sellerId: number, amount: number) => Promise<{ factionId: number; amount: number } | null>;
}

/** 进场订单。left、sellItems 在撮合中就地更新。 */
export interface Incoming {
  /** 挂单（含改价）的订单号；立即买卖为 null */
  orderId: number | null;
  charId: number;
  isBuy: boolean;
  typeKey: string;
  regionId: number;
  /** 限价（0.01 币） */
  price: number;
  left: number;
  /** 卖：物品所在空间站；挂出的买单：挂单站；立即买入：null（本星域任意空间站） */
  stationId: number | null;
  /** 买单范围（立即买入不用） */
  range: OrderRange;
  /** 卖方物品来源：机库里那一堆（挂单、立即卖出）或订单托管（改价）；调用方已加锁 */
  sellItems: ItemRow[];
}

/** 一笔成交。 */
export interface Fill {
  typeKey?:string;
  tradeId: number;
  qty: number;
  price: number;
  amount: number;
  tax: number;
  /** 领主交易附加税（卖方付，T 转给领主军团；M5 任务 12） */
  surcharge: number;
  tariff?: number;
  buyerId: number | null;
  sellerId: number | null;
  /** 交割地 = 卖方空间站 */
  stationId: number;
  counterOrderId: number;
}

const charKey = (id: number): WalletKey => ({ ownerType: 'character', ownerId: id });

/** 把 rows 里的 n 件交给买方（玩家：卖方站机库；NPC：物资库）。rows 就地扣减。 */
async function deliver(ctx: MatchContext, rows: ItemRow[], n: number, buyerId: number | null, stationId: number, regionId: number, typeKey: string, tradeId: number): Promise<void> {
  const pooled = buyerId == null && await ctx.receiveNpcStock?.(regionId, typeKey, n);
  let need = n;
  while (need > 0) {
    const row = rows[0];
    if (!row) throw new Error(`卖方托管物品不足：还差 ${need}`);
    const k = Math.min(row.quantity, need);
    if (buyerId != null) await ctx.assets.releaseFromEscrow(ctx.q, row, k, { kind: 'hangar', stationId }, buyerId, 'TRADE');
    else if (pooled) await ctx.assets.takeFrom(ctx.q, row, k, 'NPC_BUY', locKey('npcDepot', regionId), { type: 'trade', id: tradeId });
    else await ctx.assets.toNpcStock(ctx.q, row, k, regionId);
    row.quantity -= k;
    if (row.quantity === 0) rows.shift();
    need -= k;
  }
}

/** 撮合进场订单 o，返回各笔成交（按成交顺序）。资金不足时抛 NOT_ENOUGH_MONEY（AssetError），整个事务回滚。 */
export async function matchIncoming(ctx: MatchContext, o: Incoming): Promise<Fill[]> {
  const { q, map } = ctx;
  const fills: Fill[] = [];
  if (o.left <= 0) return fills;
  const counters = await counterOrders(q, {
    regionId: o.regionId,
    typeKey: o.typeKey,
    counterIsBuy: !o.isBuy,
    limitPrice: o.price,
    excludeId: o.orderId,
  });
  for (const c of counters) {
    if (o.left <= 0) break;
    if(c.npc_tier===101&&Math.floor(c.issued_at/900000)!==Math.floor(ctx.now/900000))continue;
    if(c.character_id!=null && ctx.eligible && !await ctx.eligible(c.character_id,c.type_key)) continue;
    // 范围：买单的范围要覆盖卖方空间站
    if (o.isBuy) {
      if (o.stationId != null && !rangeCovers(map, o.stationId, c.station_id, o.range)) continue;
    } else if (!rangeCovers(map, c.station_id, o.stationId!, rangeFromText(c.range))) continue;
    const qty = Math.min(o.left, c.qty_left);
    // 对手买单的最小成交量（不足最小量且不是它的最后一批时跳过）
    if (c.is_buy && qty < c.min_qty && qty < c.qty_left) continue;
    fills.push(await fillOne(ctx, o, c, qty));
    o.left -= qty;
  }
  return fills;
}

async function fillOne(ctx: MatchContext, o: Incoming, c: OrderRow, qty: number): Promise<Fill> {
  const { q, pack, now } = ctx;
  const p = c.price;
  const buyerId = o.isBuy ? o.charId : c.character_id;
  const sellerId = o.isBuy ? c.character_id : o.charId;
  const sellStation = o.isBuy ? c.station_id : o.stationId!;
  const restingPlayerBuy = c.is_buy && c.character_id != null;
  const amount = restingPlayerBuy ? coinsOf(p, c.qty_left) - coinsOf(p, c.qty_left - qty) : coinsOf(p, qty);
  let tax = sellerId != null ? salesTax(amount, await ctx.taxLevelOf(sellerId), pack.economy) : 0;
  let lordFee: { corpId: number; amount: number; refType?: string } | null = null;
  if (sellerId != null && ctx.sellerFees) {
    const f = await ctx.sellerFees(sellStation, sellerId, amount, tax);
    tax = f.tax;
    lordFee = f.lord && f.lord.amount > 0 ? f.lord : null;
  }
  const tariff = sellerId == null ? null : await ctx.sellerTariff?.(sellStation, sellerId, amount);
  const tradeId = await insertTrade(q, {
    regionId: o.regionId,
    buyOrderId: o.isBuy ? o.orderId : c.id,
    sellOrderId: o.isBuy ? c.id : o.orderId,
    buyerId,
    sellerId,
    typeKey: o.isBuy ? c.type_key : o.typeKey,
    qty,
    price: p,
    amount,
    stationId: sellStation,
    tax,
    at: now,
  });
  const ref = { type: 'trade', id: tradeId };

  // —— 资金 ——
  if (buyerId != null) {
    const from: WalletKey = restingPlayerBuy ? { ownerType: 'order', ownerId: c.id } : charKey(buyerId);
    if (sellerId != null) {
      const sameWallet = from.ownerType === 'character' && from.ownerId === sellerId;
      if (!sameWallet && !(await moveMoney(q, from, charKey(sellerId), amount, ref, now))) {
        if (restingPlayerBuy) throw new Error(`买单 ${c.id} 托管余额不足`);
        bail('NOT_ENOUGH_MONEY', { need: amount });
      }
    } else if (amount > 0 && (await addBalance(q, from.ownerType, from.ownerId, -amount, 'S07', ref, now)) == null) {
      bail('NOT_ENOUGH_MONEY', { need: amount });
    }
  } else if (amount > 0) {
    await addBalance(q, 'character', sellerId!, amount, 'F03', ref, now);
  }
  if (sellerId != null && tax > 0 && (await addBalance(q, 'character', sellerId, -tax, 'S01', ref, now)) == null) {
    bail('NOT_ENOUGH_MONEY', { need: tax });
  }
  if (lordFee) {
    // 封地领主附加税 ref = fiefTax；玩家空间站业主交易附加税 ref = structureFee
    const fref = { type: lordFee.refType ?? 'fiefTax', id: tradeId };
    if ((await addBalance(q, 'character', sellerId!, -lordFee.amount, 'T', fref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: lordFee.amount });
    await addBalance(q, 'corp', lordFee.corpId, lordFee.amount, 'T', fref, now, 1);
  }
  if (tariff && !(await moveMoney(q, charKey(sellerId!), { ownerType: 'playerFaction', ownerId: tariff.factionId },
    tariff.amount, { type: 'tradeTariff', id: tradeId }, now))) bail('NOT_ENOUGH_MONEY', { need: tariff.amount });

  // —— 物品 ——
  const rows = o.isBuy ? await escrowItems(q, c.id) : o.sellItems;
  await deliver(ctx, rows, qty, buyerId, sellStation, o.regionId, o.isBuy ? c.type_key : o.typeKey, tradeId);

  // —— 对手单 ——
  const left = c.qty_left - qty;
  await setOrderLeft(q, c.id, left, left === 0 && c.character_id != null ? 'filled' : undefined);
  c.qty_left = left;
  return { tradeId, typeKey:o.isBuy?c.type_key:o.typeKey, qty, price: p, amount, tax, surcharge: lordFee?.amount ?? 0,
    ...(tariff ? { tariff: tariff.amount } : {}), buyerId, sellerId, stationId: sellStation, counterOrderId: c.id };
}
