import {distribution} from './historyRepo';
import {bail} from '../asset/assetService';
import { purchase,rotateSupply,PERIOD, eligibility } from './techSupply';
import type {
  CancelOrderPayload,
  InstantTradePayload,
  MarketQueryPayload,
  ModifyOrderPayload,
  MyOrdersView,
  PlaceOrderPayload,
  PriceHistoryQueryPayload,
  PriceHistoryView,
} from '@xj/shared/econ/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { economyOf } from '../economy/index';
import type { GameServer, Reply } from '../game';
import { MarketService } from './marketService';
import { NpcTrader } from './npcTrader';
import { buyEscrowOf } from './orderRepo';
import { PriceHistory } from './priceHistory';
import { itemSources } from './itemSources';
import { queryTradeRadar, type RadarSecurityFilter } from './tradeRadar';

export { MarketService } from './marketService';
export { NpcTrader, tierPrices } from './npcTrader';
export { PriceHistory } from './priceHistory';
export { marketRegionOf, tradeHubOf } from './regions';

/** 市场模块对外提供的服务（marketOf(game) 取得）。 */
export interface MarketModule {
  market: MarketService;
  npc: NpcTrader;
  history: PriceHistory;
}

const mods = new WeakMap<GameServer, MarketModule>();

export function marketOf(game: GameServer): MarketModule {
  const m = mods.get(game);
  if (!m) throw new Error('市场模块还没有登记');
  return m;
}

/** 订单、合同到期扫描间隔（工程决定 16）。 */
export const EXPIRE_SCAN_MS = 10_000;
/** 价格历史聚合间隔（《服务器架构与验收》第 3 章）。 */
export const HISTORY_AGG_MS = 3_600_000;

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? undefined };
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * 市场与 NPC 商人模块（M2 任务 6、7）。登记：
 * - 消息 MarketQuery 320、MarketMyOrders 321、PlaceOrder 322、ModifyOrder 323、CancelOrder 324、InstantTrade 325、
 *   PriceHistoryQuery 326；
 * - 定时：每 10 s 处理到期订单、每秒发出合并后的成交通知、每 15 分钟 NPC 回补、每小时聚合价格日线；
 *   daily 事件收盘前一天日线并删旧；trade 事件更新 5 分钟桶；
 * - 开服：NPC 首次挂单（seedIfEmpty）、补处理停机期间到期的订单；
 * - 钱包窗口“托管中：买单”的金额来源。
 */
export function register(game: GameServer): void {
  game.fitting.checkLicense=async(q,id,key)=>{
    const auth=await eligibility(game,q,id,key);
    if(auth.reason)bail('NO_PERMISSION',{reason:'techLicense',detail:auth.reason});
  };
  const market = new MarketService(game);
  const npc = new NpcTrader(game, market.queue);
  const history = new PriceHistory(game.db, game.pack, () => game.now());
  const mod: MarketModule = { market, npc, history };
  mods.set(game, mod);

  economyOf(game).wallets.addEscrowSource('orders', (q, charId) => buyEscrowOf(q, charId));
  game.registerHandler(MsgType.TechPurchase,async (s,p)=>reply(await purchase(game,s.characterId,p as unknown as Parameters<typeof purchase>[2])));
  game.registerHandler(MsgType.MarketFeeQuery, async (s,p) => {
    if (!isId(p?.stationId) || !game.map.stations[p.stationId]) return { err: { code: 'INVALID_INPUT' } };
    return { err: null, payload: await market.feeRates(s.characterId,p.stationId) };
  }, { readOnly: true });

  game.registerHandler(
    MsgType.ItemSourcesQuery,
    async (s, p) => {
      const key = p?.typeKey;
      if (typeof key !== 'string' || !Object.hasOwn(game.pack.items, key)) {
        return { err: { code: 'INVALID_INPUT', params: { field: 'typeKey' } } };
      }
      return { err: null, payload: await itemSources(game, s.characterId, s.systemId, s.dockedStationId, key) };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.TradeRadarQuery,
    async (_s, p) => {
      const x = (p ?? {}) as { maxCargo?: unknown; security?: unknown };
      const maxCargo = typeof x.maxCargo === 'number' && Number.isFinite(x.maxCargo) ? Math.max(10, Math.min(5_000_000, x.maxCargo)) : 5000;
      const security: RadarSecurityFilter = x.security === 'high' || x.security === 'low' ? x.security : 'all';
      return { err: null, payload: await queryTradeRadar(game.db, game.pack, game.map, { maxCargo, security }) };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.MarketQuery,
    async (s, p) => {
      const x = p as unknown as MarketQueryPayload;
      if (!isId(x.regionId)) return { err: { code: 'INVALID_INPUT', params: { field: 'regionId' } } };
      if (typeof x.typeKey !== 'string' || !game.pack.items[x.typeKey]) return { err: { code: 'INVALID_INPUT', params: { field: 'typeKey' } } };
      return { err: null, payload: await market.query(s.characterId, x.regionId, x.typeKey) };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.MarketMyOrders,
    async (s) => ({ err: null, payload: { orders: await market.mine(s.characterId) } satisfies MyOrdersView }),
    { readOnly: true },
  );
  game.registerHandler(MsgType.PlaceOrder, async (s, p) => reply(await market.place(s.characterId, p as unknown as PlaceOrderPayload)));
  game.registerHandler(MsgType.InstantTrade, async (s, p) => reply(await market.instant(s.characterId, p as unknown as InstantTradePayload)));
  game.registerHandler(MsgType.ModifyOrder, async (s, p) => {
    const x = p as unknown as ModifyOrderPayload;
    return reply(await market.modify(s.characterId, x.orderId, x.price));
  });
  game.registerHandler(MsgType.CancelOrder, async (s, p) => reply(await market.cancel(s.characterId, (p as unknown as CancelOrderPayload).orderId)));

  game.registerHandler(
    MsgType.PriceHistoryQuery,
    async (_s, p) => {
      const x = p as unknown as PriceHistoryQueryPayload;
      if (!isId(x.regionId)) return { err: { code: 'INVALID_INPUT', params: { field: 'regionId' } } };
      if (typeof x.typeKey !== 'string' || !game.pack.items[x.typeKey]) return { err: { code: 'INVALID_INPUT', params: { field: 'typeKey' } } };
      if (x.span !== '7d' && x.span !== '90d') return { err: { code: 'INVALID_INPUT', params: { field: 'span' } } };
      const view: PriceHistoryView = {
        ...await distribution(game.db,x.regionId,x.typeKey,game.now()-(x.span==='7d'?7:90)*86400000),
        points: await history.series(x.regionId, x.typeKey, x.span),
        referencePrice: await history.referencePrice(x.regionId, x.typeKey),
      };
      return { err: null, payload: view };
    },
    { readOnly: true },
  );

  game.events.on('trade', (t) => history.onTrade(t));
  game.events.on('daily', (d) => history.onDaily(d.day));

  let slot=-1;
  const refresh=async()=>{
    const now=game.now(),next=Math.floor(now/PERIOD);
    if(next!==slot){await rotateSupply(game,now);slot=next;}
  };
  game.scheduler.every('marketExpire', EXPIRE_SCAN_MS, async () => {
    await market.expireDue(game.now());
    await refresh();
  });
  game.scheduler.every('marketNotes', 1000, async () => {
    market.flushNotes(game.now());
  });
  game.scheduler.every('npcReplenish', game.pack.economy.npc.replenishS * 1000, async (at) => {
    await npc.replenish(at);
  });
  game.scheduler.every('priceHistoryHourly', HISTORY_AGG_MS, async () => {
    await history.aggregateHour(game.now());
  });
  game.onBoot('npcSeed', async () => {
    const n = await npc.seedIfEmpty();
    await refresh();
    if (n) game.log(`市场：NPC 商人首次挂单 ${n} 张`);
  });
  game.onBoot('marketExpire', async (info) => {
    const n = await market.expireDue(info.now);
    if (n) game.log(`市场：开服处理停机期间到期的订单 ${n} 张`);
  });
}
