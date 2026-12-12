import { eligibility } from './techSupply';
import { implantFactor } from '../skills/implantEffects';
import type {
  InstantTradePayload,
  MarketBookView, MarketFeeRates,
  OrderRange,
  OrderView,
  PlaceOrderPayload,
  TradeResult,
} from '@xj/shared/econ/types';
import { coinsOf, PRICE_SCALE } from '@xj/shared/formulas/economy';
import { brokerFeeRate, isOrderRange, orderLimitOf, rangeFromText, rangeToText, rateOf, relistFee, salesTaxRate, systemJumps } from '@xj/shared/formulas/market';
import { structureIdOfStation } from '@xj/shared/formulas/structure';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { moveMoney } from '../economy/escrow';
import { assertNotFrozen } from '../economy/frozen';
import { factionOf } from '../faction/index';
import { standingBrokerDiscount, stationStanding } from '../faction/standingPolicy';
import type { GameServer } from '../game';
import { atRookieStep, recordRookieActivity } from '../missions/rookieRoutes';
import type { MerchantStock } from '../npcEconomy/merchantStock';
import { grantMeasuredTraining } from '../skills/activity';
import { skillsOf } from '../skills/index';
import { DAY_MS } from '../util/scheduler';
import { KeyedQueue } from '../util/keyedQueue';
import { matchIncoming, type Fill, type Incoming, type MatchContext } from './matching';
import {
  bookOrders,
  countOpenOrders,
  currentLocationOf,
  dueOrders,
  escrowItems,
  insertOrder,
  lockItem,
  lockOrder,
  openOrdersOf,
  orderById,
  setOrderLeft,
  setOrderPrice,
  setOrderState,
  type OrderRow,
  type OrderState,
} from './orderRepo';
import { hasMarket, marketRegionOf } from './regions';
import { payCorp, stationLordOf } from '../universe/lordTax';
import { playerStationAt } from '../universe/playerStations';

/** 同一角色的成交通知合并窗口（《经济与产业设计》7.1）。 */
export const TRADE_NOTE_WINDOW_MS = 10_000;
/** 单价上限（0.01 币）：1,000 亿币。 */
const MAX_PRICE = 10_000_000_000_000;

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const bad = (params: Record<string, unknown>): Fail => ({ code: 'INVALID_INPUT', params });

/** 一次操作提交之后要做的事：发 trade 事件、推送、成交通知。 */
interface After {
  fills: Fill[];
  typeKey: string;
  regionId: number;
  touched: Set<number>;
  trained: Set<number>;
  rookieProgress: Set<number>;
  /** 操作时间（事务里用的 now） */
  at: number;
}

/**
 * 市场服务（M2 任务 6；《经济与产业设计》5.1～5.4，《系统流程补遗》1.2、1.5）。
 * 同一星域的挂单、立即买卖、改价、撤单、到期由区域队列串行，每个操作一个事务；事件、推送在提交之后。
 * 挂单不要求停靠，但挂单站（卖出时物品所在站）必须在角色当前所在星系的星域（远程挂单 3 级，工程决定 17）。
 */
export class MarketService {
  /** 按星域串行 */
  readonly queue = new KeyedQueue();
  private readonly notes = new Map<number, { since: number; lines: string[] }>();
  npcStock?: MerchantStock;
  npcTaxBasisPoints?: (q: Queryable, faction: FactionKey, now: number) => Promise<number>;
  tariffForSale?: (q: Queryable, stationId: number, sellerId: number, amount: number, now: number) => Promise<{ factionId: number; amount: number } | null>;

  constructor(private readonly game: GameServer) {}

  private get k() {
    return this.game.pack.economy;
  }

  /** 角色当前所在星系（座舰所在星系；没有座舰为克隆基地所在星系）。 */
  async currentSystem(q: Queryable, charId: number): Promise<number | null> {
    const loc = await currentLocationOf(q, charId);
    if (loc.systemId != null) return loc.systemId;
    return loc.cloneStationId != null ? (this.game.map.stations[loc.cloneStationId]?.systemId ?? null) : null;
  }

  private async currentRegion(charId: number): Promise<number | null> {
    const sys = await this.currentSystem(this.game.db, charId);
    return sys != null ? (this.game.map.systems[sys]?.regionId ?? null) : null;
  }

  /** 在区域队列里开事务执行；AssetError 转成 Fail（事务回滚）；提交之后处理事件和推送。 */
  private run<T>(regionId: number, fn: (q: Queryable, now: number, after: After) => Promise<T>, typeKey = ''): Promise<T | Fail> {
    return this.queue.run(regionId, async () => {
      const after: After = { fills: [], typeKey, regionId, touched: new Set(), trained: new Set(), rookieProgress: new Set(), at: this.game.now() };
      let r: T;
      try {
        // 事务整笔重试（工程决定 32）时清掉上一次尝试收集的成交
        r = await this.game.db.tx(async (q) => {
          after.fills = [];
          after.touched.clear();
          after.trained.clear();
          after.rookieProgress.clear();
          const result = await fn(q, after.at, after);
          const sales = after.fills.filter((f) => f.sellerId != null && f.sellerId !== f.buyerId).sort((a, b) => a.sellerId! - b.sellerId!);
          for (const fill of sales) {
            const seller = fill.sellerId!;
            if (await grantMeasuredTraining(this.game, q, seller, 'trade', fill.amount, { type: 'trade', id: fill.tradeId }) > 0) after.trained.add(seller);
            const system = this.game.map.stations[fill.stationId]?.systemId;
            if (system == null || !await atRookieStep(this.game, q, seller, 'resale')) continue;
            const prior = await q.query<{ station_id: number }>(`select distinct station_id from market_trade where buyer_id=$1 and type_key=$2 and id<$3 and buyer_id is distinct from seller_id`,
              [seller, after.typeKey, fill.tradeId]);
            if (prior.some((trade) => this.game.map.stations[trade.station_id]?.systemId !== system)
              && await recordRookieActivity(this.game, q, seller, 'resale', fill.tradeId)) {
              after.rookieProgress.add(seller);
            }
          }
          return result;
        });
      } catch (e) {
        if (e instanceof AssetError) return e.fail;
        throw e;
      }
      await this.afterCommit(after);
      return r;
    });
  }

  private ctx(q: Queryable, now: number): MatchContext {
    const stock = this.npcStock;
    const tariffForSale = this.tariffForSale;
    const levels = new Map<number, Promise<number>>();
    const taxLevelOf = (charId: number) => {
      let level = levels.get(charId);
      if (!level) {
        level = skillsOf(this.game).levelOf(charId, 'taxation', q);
        levels.set(charId, level);
      }
      return level;
    };
    return {
      q,
      pack: this.game.pack,
      map: this.game.map,
      assets: this.game.assets,
      eligible:async (id,key)=>!(await eligibility(this.game,q,id,key)).reason,
      now,
      ...(stock ? { receiveNpcStock: (regionId: number, typeKey: string, qty: number) => stock.credit(q, regionId, typeKey, qty, now) } : {}),
      taxLevelOf,
      sellerFees: async (stationId, sellerId, amount, baseTax) => {
        const fees = await this.sellerFees(q, stationId, amount, baseTax, now, () => taxLevelOf(sellerId));
        const multiplier = await implantFactor(q,this.game.pack,sellerId,'market.salesTax');
        return { ...fees, tax: Math.max(0,Math.round(fees.tax * multiplier)) };
      },
      ...(tariffForSale ? { sellerTariff: (stationId: number, sellerId: number, amount: number) => tariffForSale(q, stationId, sellerId, amount, now) } : {}),
    };
  }

  /** 玩家空间站市场费率（《经济与产业设计》5.4）：系统回收取配置 structure.playerStation.market，业主附加取建筑设置并按上限截断 */
  private playerStationRates(stationId: number): { salesTax: number; brokerFee: number; ownerTax: number; ownerBroker: number; ownerCorpId: number | null } | null {
    if (structureIdOfStation(stationId) == null) return null;
    const k = this.game.pack.structure.playerStation;
    const ps = playerStationAt(this.game, stationId);
    const clamp = (v: unknown, max: number) => Math.max(0, Math.min(max, Number(v) || 0));
    return {
      salesTax: k.market.salesTax,
      brokerFee: k.market.brokerFee,
      ownerTax: ps ? clamp(ps.settings.marketTax, k.ownerFeeMax.marketTax) : 0,
      ownerBroker: ps ? clamp(ps.settings.brokerFee, k.ownerFeeMax.brokerFee) : 0,
      ownerCorpId: ps?.ownerCorpId ?? null,
    };
  }

  /**
   * 卖方税费（M5 任务 12；《经济与产业设计》5.4）：
   * - 玩家空间站：交易税按配置回收（1%，S01）；业主另设的 0～5% 交易附加税 T 给业主军团（ref = structureFee）；
   * - 封地 NPC 空间站：交易税照常回收，另加收领主交易附加税（T 给星系领主军团主账户，工程决定 10）；
   * - 其他：交易税全额回收。
   */
  private async sellerFees(q: Queryable, stationId: number, amount: number, baseTax: number, now: number, taxLevel: () => Promise<number>): Promise<{ tax: number; lord: { corpId: number; amount: number; refType?: string } | null }> {
    const ps = this.playerStationRates(stationId);
    if (ps) {
      const owner = ps.ownerCorpId != null ? rateOf(amount, ps.ownerTax) : 0;
      return { tax: rateOf(amount, ps.salesTax), lord: owner > 0 ? { corpId: ps.ownerCorpId!, amount: owner, refType: 'structureFee' } : null };
    }
    const lord = await stationLordOf(this.game, q, stationId);
    const station = this.game.map.stations[stationId];
    const faction = station?.ownerFaction;
    const basisPoints = isNpcFactionKey(faction) ? await this.npcTaxBasisPoints?.(q, faction, now) ?? 0 : 0;
    const tax = basisPoints ? rateOf(amount, Math.max(0, salesTaxRate(await taxLevel(), this.k) + basisPoints / 10_000)) : baseTax;
    return { tax, lord: lord && lord.marketSurcharge > 0 ? { corpId: lord.corpId, amount: rateOf(amount, lord.marketSurcharge) } : null };
  }

  private async brokerRates(q: Queryable, charId: number, stationId: number, level: number) {
    const ps = this.playerStationRates(stationId);
    if (ps) return ps.brokerFee;
    const standing = await stationStanding(this.game, q, charId, stationId);
    return Math.max(0,brokerFeeRate(level,this.k)-standingBrokerDiscount(this.game,standing));
  }

  async feeRates(charId: number, stationId: number): Promise<MarketFeeRates> {
    const q = this.game.db, now = this.game.now();
    const { taxation: taxLevel = 0, brokerage: brokerLevel = 0 } = await skillsOf(this.game).service.levels(charId, q);
    // rateOf 按百万分之一计算。用同一结算入口取各项费率，展示与实际交易逐笔采用相同舍入。
    const unit = 1_000_000;
    const fees = await this.sellerFees(q,stationId,unit,rateOf(unit,salesTaxRate(taxLevel,this.k)),now,async()=>taxLevel);
    const tariff = await this.tariffForSale?.(q,stationId,charId,unit,now);
    const ps = this.playerStationRates(stationId);
    return {tax:fees.tax/unit,implant:await implantFactor(q,this.game.pack,charId,'market.salesTax'),
      lord:(fees.lord?.amount??0)/unit,tariff:(tariff?.amount??0)/unit,
      broker:await this.brokerRates(q,charId,stationId,brokerLevel),brokerOwner:ps?.ownerCorpId!=null?ps.ownerBroker:0};
  }

  /** 初次挂单与改价分别计费，两种操作都按玩家站实际设置代扣附加费。 */
  private async orderFeeAt(q: Queryable, charId: number, stationId: number, value: number, lvBroker?: number) {
    const ps = this.playerStationRates(stationId);
    const recycle = lvBroker == null ? relistFee(value,this.k)
      : Math.max(this.k.market.brokerFeeMinCoins,rateOf(value,await this.brokerRates(q,charId,stationId,lvBroker)));
    const owner = ps?.ownerCorpId != null ? rateOf(value, ps.ownerBroker) : 0;
    return { total: recycle + owner, recycle, owner, ownerCorpId: ps?.ownerCorpId ?? null };
  }

  private async chargeOrderFee(q: Queryable, charId: number, order: Pick<OrderRow, 'id' | 'station_id'>, value: number, now: number, lvBroker?: number): Promise<number> {
    const fee = await this.orderFeeAt(q, charId, order.station_id, value, lvBroker);
    if ((await addBalance(q, 'character', charId, -fee.recycle, 'S02', { type: 'order', id: order.id }, now)) == null) {
      bail('NOT_ENOUGH_MONEY', { need: fee.total });
    }
    if (fee.ownerCorpId != null && fee.owner > 0 && !(await payCorp(q, charId, fee.ownerCorpId, fee.owner, { type: 'structureFee', id: order.id }, now))) {
      bail('NOT_ENOUGH_MONEY', { need: fee.total });
    }
    return fee.total;
  }

  // —— 挂单 ——

  async place(charId: number, p: PlaceOrderPayload): Promise<Fail | TradeResult> {
    const { pack, map } = this.game;
    const k = this.k.market;
    const t = pack.items[p?.typeKey];
    if (!t || !t.tradable) return bad({ field: 'typeKey' });
    if (!isPosInt(p.stationId) || !map.stations[p.stationId]) return bad({ field: 'stationId' });
    if (!hasMarket(map, pack, p.stationId)) return bad({ reason: 'noMarket' });
    if (!isPosInt(p.price) || p.price > MAX_PRICE) return bad({ field: 'price' });
    if (!isPosInt(p.quantity) || !Number.isSafeInteger(p.price * p.quantity)) return bad({ field: 'quantity' });
    if (!k.orderDurationsDays.includes(p.durationDays)) return bad({ field: 'durationDays' });
    const isBuy = !!p.isBuy;
    const range: OrderRange = isBuy ? (p.range ?? 'station') : 'station';
    if (!isOrderRange(range)) return bad({ field: 'range' });
    const minQty = isBuy ? (p.minQuantity ?? 1) : 1;
    if (!isPosInt(minQty) || minQty > p.quantity) return bad({ field: 'minQuantity' });
    if (!isBuy && !isPosInt(p.itemId)) return bad({ field: 'itemId' });
    const regionId = marketRegionOf(map, p.stationId)!;
    if ((await this.currentRegion(charId)) !== regionId) return { code: 'OUT_OF_RANGE', params: { reason: 'remoteRegion' } };

    return this.run(
      regionId,
      async (q, now, after) => {
        await assertNotFrozen(q, charId);
        if((await eligibility(this.game,q,charId,p.typeKey)).reason) bail('NO_PERMISSION',{reason:'techLicense'});
        // M4 任务 8：订单上限、挂单费按角色真实技能等级
        const { trade = 0, wholesale = 0, tycoon = 0, brokerage: lvBroker = 0 } = await skillsOf(this.game).service.levels(charId, q);
        const limit = orderLimitOf({ trade, wholesale, tycoon }, this.k);
        if ((await countOpenOrders(q, charId)) >= limit) bail('INVALID_INPUT', { reason: 'orderLimit', limit });
        let item: ItemRow | null = null;
        if (!isBuy) {
          item = await this.lockSellItem(q, charId, p.itemId!, p.stationId, p.typeKey, p.quantity);
        } else {
          const value = coinsOf(p.price, p.quantity);
          const need = value + (await this.orderFeeAt(q, charId, p.stationId, value, lvBroker)).total;
          if ((await balanceOf(q, 'character', charId)) < need) bail('NOT_ENOUGH_MONEY', { need });
        }
        const o = await insertOrder(q, {
          regionId,
          stationId: p.stationId,
          characterId: charId,
          typeKey: p.typeKey,
          isBuy,
          price: p.price,
          qty: p.quantity,
          range: rangeToText(range),
          minQty,
          npcTier: null,
          issuedAt: now,
          expiresAt: now + p.durationDays * DAY_MS,
        });
        const inc: Incoming = {
          orderId: o.id,
          charId,
          isBuy,
          typeKey: p.typeKey,
          regionId,
          price: p.price,
          left: p.quantity,
          stationId: p.stationId,
          range,
          sellItems: item ? [item] : [],
        };
        const fills = await matchIncoming(this.ctx(q, now), inc);
        this.collect(after, charId, fills);
        let broker = 0;
        if (inc.left > 0) {
          // 剩余部分挂在簿上：挂单费按剩余总额（立即成交的部分不收），买单托管 = coinsOf(限价, 剩余)
          const rest = coinsOf(p.price, inc.left);
          broker = await this.chargeOrderFee(q, charId, o, rest, now, lvBroker);
          if ((await this.currentSystem(q, charId)) !== map.stations[p.stationId].systemId
            && await recordRookieActivity(this.game, q, charId, 'remoteOrder', o.id)) {
            after.rookieProgress.add(charId);
          }
          if (isBuy) {
            if (!(await moveMoney(q, { ownerType: 'character', ownerId: charId }, { ownerType: 'order', ownerId: o.id }, rest, { type: 'order', id: o.id }, now)))
              bail('NOT_ENOUGH_MONEY', { need: rest });
          } else {
            await this.game.assets.lockToEscrow(q, inc.sellItems[0], inc.left, { type: 'order', id: o.id });
          }
        }
        await setOrderLeft(q, o.id, inc.left, inc.left === 0 ? 'filled' : undefined);
        return result(fills, charId, inc.left > 0 ? o.id : null, broker);
      },
      p.typeKey,
    );
  }

  /** 卖方的物品堆：本人、挂单站（物品所在站）机库、类型一致、数量够、可交易。加锁。 */
  private async lockSellItem(q: Queryable, charId: number, itemId: number, stationId: number, typeKey: string, qty: number): Promise<ItemRow> {
    const it = await lockItem(q, itemId);
    if (!it || it.owner_type !== 'character' || it.owner_id !== charId) bail('NO_PERMISSION');
    if (it!.location_type !== 'hangar' || it!.location_id !== stationId) bail('INVALID_INPUT', { reason: 'itemNotAtStation' });
    if (it!.type_key !== typeKey) bail('INVALID_INPUT', { field: 'typeKey' });
    if (it!.quantity < qty) bail('INVALID_INPUT', { field: 'quantity' });
    this.game.assets.assertTradable(it!);
    return it!;
  }

  // —— 立即买卖 ——

  async instant(charId: number, p: InstantTradePayload): Promise<Fail | TradeResult> {
    const { pack, map } = this.game;
    const t = pack.items[p?.typeKey];
    if (!t || !t.tradable) return bad({ field: 'typeKey' });
    if (p.maxSpend!=null && !isPosInt(p.maxSpend))return bad({field:'maxSpend'});
    if (!isPosInt(p.limitPrice) || p.limitPrice > MAX_PRICE) return bad({ field: 'limitPrice' });
    if (!isPosInt(p.quantity) || !Number.isSafeInteger(p.limitPrice * p.quantity)) return bad({ field: 'quantity' });
    const isBuy = !!p.isBuy;
    const here = await this.currentRegion(charId);
    let regionId: number;
    if (isBuy) {
      if (here == null) return { code: 'OUT_OF_RANGE', params: { reason: 'remoteRegion' } };
      regionId = here;
    } else {
      if (!isPosInt(p.stationId) || !map.stations[p.stationId]) return bad({ field: 'stationId' });
      if (!isPosInt(p.itemId)) return bad({ field: 'itemId' });
      if (!hasMarket(map, pack, p.stationId)) return bad({ reason: 'noMarket' });
      regionId = marketRegionOf(map, p.stationId)!;
      if (here !== regionId) return { code: 'OUT_OF_RANGE', params: { reason: 'remoteRegion' } };
    }
    return this.run(
      regionId,
      async (q, now, after) => {
        await assertNotFrozen(q, charId);
        if((await eligibility(this.game,q,charId,p.typeKey)).reason) bail('NO_PERMISSION',{reason:'techLicense'});
        const item = isBuy ? null : await this.lockSellItem(q, charId, p.itemId!, p.stationId!, p.typeKey, p.quantity);
        const inc: Incoming = {
          orderId: null,
          charId,
          isBuy,
          typeKey: p.typeKey,
          regionId,
          price: p.limitPrice,
          left: p.quantity,
          stationId: isBuy ? null : p.stationId!,
          range: 'region',
          sellItems: item ? [item] : [],
        };
        const fills = await matchIncoming(this.ctx(q, now), inc);
        if(isBuy&&p.maxSpend!=null&&fills.reduce((sum,f)=>sum+f.amount,0)>p.maxSpend)bail('INVALID_INPUT',{reason:'refreshQuote'});
        this.collect(after, charId, fills);
        return result(fills, charId, null, 0);
      },
      p.typeKey,
    );
  }

  // —— 改价、撤单、到期 ——

  async modify(charId: number, orderId: number, price: number): Promise<Fail | TradeResult> {
    if (!isPosInt(orderId)) return bad({ field: 'orderId' });
    if (!isPosInt(price) || price > MAX_PRICE) return bad({ field: 'price' });
    const pre = await orderById(this.game.db, orderId);
    if (!pre || pre.character_id !== charId) return { code: 'NO_PERMISSION' };
    if (!Number.isSafeInteger(price * pre.qty_total)) return bad({ field: 'price' });
    return this.run(
      pre.region_id,
      async (q, now, after) => {
        const o = await lockOrder(q, orderId);
        if (!o || o.character_id !== charId) bail('NO_PERMISSION');
        if (o!.state !== 'open') bail('INVALID_INPUT', { reason: 'notOpen' });
        await assertNotFrozen(q, charId);
        if((await eligibility(this.game,q,charId,o!.type_key)).reason) bail('NO_PERMISSION',{reason:'techLicense'});
        if (o!.price === price) bail('INVALID_INPUT', { reason: 'samePrice' });
        const cdMs = this.k.market.modifyCooldownS * 1000;
        if (o!.last_price_change_at != null && now - o!.last_price_change_at < cdMs)
          bail('ON_COOLDOWN', { remaining: Math.ceil((cdMs - (now - o!.last_price_change_at)) / 1000) });
        const ref = { type: 'order', id: o!.id };
        const me = { ownerType: 'character' as const, ownerId: charId };
        const esc = { ownerType: 'order' as const, ownerId: o!.id };
        // 买单：先把托管全部退回，按新价重新撮合（从角色钱包付），剩余再按新价托管
        if (o!.is_buy) await moveMoney(q, esc, me, await balanceOf(q, 'order', o!.id), ref, now);
        const fee = await this.chargeOrderFee(q, charId, o!, coinsOf(price, o!.qty_left), now);
        await setOrderPrice(q, o!.id, price, now);
        const inc: Incoming = {
          orderId: o!.id,
          charId,
          isBuy: o!.is_buy,
          typeKey: o!.type_key,
          regionId: o!.region_id,
          price,
          left: o!.qty_left,
          stationId: o!.station_id,
          range: rangeFromText(o!.range),
          sellItems: o!.is_buy ? [] : await escrowItems(q, o!.id),
        };
        const fills = await matchIncoming(this.ctx(q, now), inc);
        this.collect(after, charId, fills);
        if (o!.is_buy && inc.left > 0) {
          const rest = coinsOf(price, inc.left);
          if (!(await moveMoney(q, me, esc, rest, ref, now))) bail('NOT_ENOUGH_MONEY', { need: rest });
        }
        await setOrderLeft(q, o!.id, inc.left, inc.left === 0 ? 'filled' : undefined);
        after.touched.add(charId);
        return result(fills, charId, inc.left > 0 ? o!.id : null, fee);
      },
      pre.type_key,
    );
  }

  async cancel(charId: number, orderId: number): Promise<Fail | null> {
    if (!isPosInt(orderId)) return bad({ field: 'orderId' });
    const pre = await orderById(this.game.db, orderId);
    if (!pre || pre.character_id !== charId) return { code: 'NO_PERMISSION' };
    return this.run(pre.region_id, async (q, now, after) => {
      const o = await lockOrder(q, orderId);
      if (!o || o.character_id !== charId) bail('NO_PERMISSION');
      if (o!.state !== 'open') bail('INVALID_INPUT', { reason: 'notOpen' });
      await this.close(q, o!, 'cancelled', now);
      after.touched.add(charId);
      return null;
    });
  }

  /** 关单：卖单托管物品回挂单站机库（ESCROW_OUT），买单托管钱包余额全部退回；挂单费不退。 */
  private async close(q: Queryable, o: OrderRow, state: OrderState, now: number): Promise<void> {
    await setOrderState(q, o.id, state);
    if (o.character_id == null) return;
    if (o.is_buy) {
      const bal = await balanceOf(q, 'order', o.id);
      await moveMoney(q, { ownerType: 'order', ownerId: o.id }, { ownerType: 'character', ownerId: o.character_id }, bal, { type: 'order', id: o.id }, now);
    } else {
      for (const it of await escrowItems(q, o.id))
        await this.game.assets.releaseFromEscrow(q, it, it.quantity, { kind: 'hangar', stationId: o.station_id }, o.character_id, 'ESCROW_OUT');
    }
  }

  /** 到期撤单（每 10 s 扫一次到期索引；开服时补一次）。返回处理的订单数。 */
  async expireDue(now: number): Promise<number> {
    const due = await dueOrders(this.game.db, now);
    const byRegion = new Map<number, OrderRow[]>();
    for (const o of due) byRegion.set(o.region_id, [...(byRegion.get(o.region_id) ?? []), o]);
    let n = 0;
    for (const [regionId, list] of byRegion) {
      const r = await this.run(regionId, async (q, at, after) => {
        let done = 0;
        for (const pre of list) {
          const o = await lockOrder(q, pre.id);
          if (!o || o.state !== 'open' || o.expires_at == null || o.expires_at > now) continue;
          await this.close(q, o, 'expired', at);
          if (o.character_id != null) {
            after.touched.add(o.character_id);
            this.note(o.character_id, `订单到期：${o.is_buy ? '买单' : '卖单'} ${this.name(o.type_key)}，剩余 ${o.qty_left.toLocaleString('en-US')} 已退回`, at);
          }
          done++;
        }
        return done;
      });
      if (typeof r === 'number') n += r;
    }
    return n;
  }

  // —— 查询 ——

  async query(charId: number, regionId: number, typeKey: string): Promise<MarketBookView> {
    const from = await this.currentSystem(this.game.db, charId);
    const rows = await bookOrders(this.game.db, regionId, typeKey);
    const views = rows.filter(r=>r.npc_tier!==101||Math.floor(r.issued_at/900000)===Math.floor(this.game.now()/900000)).map((r) => this.view(r, charId, from));
    const faction = factionOf(this.game);
    const standing = await Promise.all([...FACTIONS, 'wanxiang' as const].map(async (key) => [key, standingBrokerDiscount(this.game, await faction.factionStandingOf(charId, key))] as const));
    return { sells: views.filter((v) => !v.isBuy), buys: views.filter((v) => v.isBuy), standingBrokerDiscount: Object.fromEntries(standing) };
  }

  async mine(charId: number): Promise<OrderView[]> {
    const from = await this.currentSystem(this.game.db, charId);
    return (await openOrdersOf(this.game.db, charId)).map((r) => {
      const view = this.view(r, charId, from);
      const station = this.playerStationRates(r.station_id);
      if (station?.ownerCorpId != null) view.relistSurchargeRate = station.ownerBroker;
      return view;
    });
  }

  view(r: OrderRow, charId: number, fromSystem: number | null): OrderView {
    const systemId = this.game.map.stations[r.station_id]?.systemId ?? 0;
    const j = fromSystem != null ? systemJumps(this.game.map, fromSystem, systemId) : Infinity;
    return {
      id: r.id,
      typeKey: r.type_key,
      isBuy: r.is_buy,
      price: r.price,
      quantityLeft: r.qty_left,
      quantityTotal: r.qty_total,
      stationId: r.station_id,
      systemId,
      jumps: Number.isFinite(j) ? j : -1,
      range: rangeFromText(r.range),
      minQuantity: r.min_qty,
      expiresAt: r.expires_at,
      mine: r.character_id === charId,
      npc: r.character_id == null,
      lastPriceChangeAt: r.last_price_change_at,
    };
  }

  // —— 提交之后：事件、推送、通知 ——

  private collect(after: After, charId: number, fills: Fill[]): void {
    after.touched.add(charId);
    for (const f of fills) {
      after.fills.push(f);
      if (f.buyerId != null) after.touched.add(f.buyerId);
      if (f.sellerId != null) after.touched.add(f.sellerId);
    }
  }

  private async afterCommit(a: After): Promise<void> {
    const emits: Promise<void>[] = [];
    for (const f of a.fills) {
      emits.push(this.game.events.emit('trade', { regionId: a.regionId, typeKey: f.typeKey??a.typeKey, qty: f.qty, price: f.price, stationId: f.stationId, at: a.at }));
      const desc = `${this.name(f.typeKey??a.typeKey)} ×${f.qty.toLocaleString('en-US')}，单价 ${fmtPrice(f.price)} 币`;
      if (f.buyerId != null) this.note(f.buyerId, `买入 ${desc}`, a.at);
      if (f.sellerId != null) this.note(f.sellerId, `卖出 ${desc}`, a.at);
    }
    for (const c of a.touched) this.game.push(c, a.trained.has(c) ? ['orders', 'wallet', 'inventory', 'skills'] : ['orders', 'wallet', 'inventory']);
    for (const c of a.rookieProgress) this.game.push(c, ['missions', 'inventory']);
    await Promise.all(emits);
  }

  private name(typeKey: string): string {
    return this.game.pack.names[typeKey] ?? typeKey;
  }

  /** 记一条成交通知；同一角色 10 秒内的合并成一条（flushNotes 发出）。 */
  private note(charId: number, line: string, now: number): void {
    const n = this.notes.get(charId);
    if (n) n.lines.push(line);
    else this.notes.set(charId, { since: now, lines: [line] });
  }

  /** 发出窗口已满 10 秒的成交通知（每秒调一次）。返回发出的条数。 */
  flushNotes(now: number, force = false): number {
    let sent = 0;
    for (const [charId, n] of this.notes) {
      if (!force && now - n.since < TRADE_NOTE_WINDOW_MS) continue;
      this.notes.delete(charId);
      const head = n.lines.length === 1 ? '市场成交：' : `市场成交 ${n.lines.length} 笔：`;
      const body = n.lines.slice(0, 3).join('；') + (n.lines.length > 3 ? ' 等' : '');
      this.game.notify(charId, 'normal', head + body);
      sent++;
    }
    return sent;
  }
}

function fmtPrice(p: number): string {
  return (p / PRICE_SCALE).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 本次操作的结果：成交量、成交均价（0.01 币）、剩余挂单、本人付的税和挂单费（改价时为改价费）。 */
function result(fills: Fill[], charId: number, restingOrderId: number | null, broker: number): TradeResult {
  const filled = fills.reduce((s, f) => s + f.qty, 0);
  const value = fills.reduce((s, f) => s + f.qty * f.price, 0);
  const sales = fills.filter((f) => f.sellerId === charId);
  const tariff = sales.reduce((s, f) => s + (f.tariff ?? 0), 0);
  const tax = sales.reduce((s, f) => s + f.tax + f.surcharge, tariff);
  return { filled, avgPrice: filled ? Math.round(value / filled) : 0, restingOrderId, fees: { tax, broker, ...(tariff > 0 ? { tariff } : {}) } };
}
