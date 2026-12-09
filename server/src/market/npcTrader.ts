import type { EconomyConstants } from '@xj/shared/config/types';
import { PRICE_SCALE } from '@xj/shared/formulas/economy';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import type { GameServer } from '../game';
import { npcArmyOf } from '../npcArmy';
import { npcEconomyOf } from '../npcEconomy/index';
import type { MerchantStock } from '../npcEconomy/merchantStock';
import type { KeyedQueue } from '../util/keyedQueue';
import { worldEventOf } from '../worldEvent/index';
import { addOrderQty, createNpcItemsBulk, escrowItems, insertOrdersBulk, npcOrders, setNpcOrderPrice, supplyIntoItem, type NewOrder, type OrderRow } from './orderRepo';
import { isCoreHubRegion, tradeHubOf, tradeHubs } from './regions';

/** NPC 档位：0～2 = 卖档（价格从低到高），3～5 = 买档（价格从高到低）。 */
export const NPC_BUY_TIER_BASE = 3;

/**
 * 六档价格（0.01 币，四舍五入，至少 0.01 币）：卖 = P × [1.04, 1.10, 1.20] × sellMult，买 = P × [0.94, 0.88, 0.80]（5.6）。
 * basePrice 为整币基准价（矿石可有小数，例如 7.5）。
 */
export function tierPrices(basePrice: number, k: Pick<EconomyConstants, 'npc'>, opts: { sellMult?: number } = {}): { sell: number[]; buy: number[] } {
  const px = (m: number) => Math.max(1, Math.round(basePrice * m * PRICE_SCALE + 1e-9));
  const sm = opts.sellMult ?? 1;
  return { sell: k.npc.sellTiers.map((m) => px(m * sm)), buy: k.npc.buyTiers.map((m) => px(m)) };
}

/** 一档的计划：价格（0.01 币）和目标挂单量。 */
export interface TierPlan {
  tier: number;
  isBuy: boolean;
  price: number;
  target: number;
}

interface RaidModifiers {
  price: number;
  stock: number;
}

const targetQty = (plan: TierPlan, stockMult: number) => Math.floor(plan.target * stockMult + 1e-9);

/**
 * NPC 商人（M2 任务 7；《经济与产业设计》5.6 固定价版本，工程决定 14～16）：
 * 每个有商行站的星域、`npcMarket` 表里的每个物品挂最多六档订单（在商行站；买档范围全星域）：
 * - 卖档 j：价格 P × sellTiers[j]（可购材料再 × 1.3），目标量 ⌈Q × tierShares[j]⌉；只收购（buyOnly）的物品不挂卖档；
 * - 买档 j：价格 P × buyTiers[j]，目标量同上；
 * - 蓝图原件：只挂 1 档卖单，价格 = 规格价（蓝图物品的基准价，已是产品基准价 × 5 / × 10），目标量 = Q。
 * - 表里标 hubs: core 的物品（M4 新增蓝图原件）只在核心商行星域（四个势力首都星域、万象星域）挂单。
 * NPC 订单不过期、不托管资金；物资库负责给卖档出库，实际物品按 NPC_SUPPLY 记入托管。
 * 每 15 分钟回补：缺口 = 目标量 − 剩余量，补量 = max(1, ⌈缺口 × ρ⌉)；不改挂单时间、不触发撮合。
 */
export class NpcTrader {
  private readonly plans = new Map<string, TierPlan[]>();
  private readonly warehouseTargets = new Map<boolean, Map<string, number>>();
  private readonly appliedRaidModifiers = new Map<number, RaidModifiers>();
  stock?: MerchantStock;

  constructor(
    private readonly game: GameServer,
    /** 市场的区域队列（回补与撮合按星域串行） */
    private readonly queue: KeyedQueue,
  ) {}

  /** 某物品的各档计划；NPC 不经营为空。 */
  planOf(typeKey: string): TierPlan[] {
    const cached = this.plans.get(typeKey);
    if (cached) return cached;
    const { pack } = this.game;
    const k = pack.economy;
    const it = pack.items[typeKey];
    const e = pack.npcMarket[typeKey];
    const out: TierPlan[] = [];
    if (it && e && it.npcTrade !== 'none' && e.quantity > 0) {
      const share = (j: number) => Math.max(1, Math.ceil(e.quantity * k.npc.tierShares[j] - 1e-6));
      if (it.category === 'blueprint') {
        out.push({ tier: 0, isBuy: false, price: Math.max(1, Math.round(it.basePrice * PRICE_SCALE)), target: e.quantity });
      } else {
        // 5.6：可购材料与行星高级品卖价 × 1.3；燃料棒按常态价
        const premium = (it.category === 'material' && typeKey !== 'fuel_rod') || it.planetaryTier === 3;
        const p = tierPrices(it.basePrice, k, { sellMult: premium ? k.npc.materialSellMult : 1 });
        if (it.npcTrade === 'buySell') p.sell.forEach((price, j) => out.push({ tier: j, isBuy: false, price, target: share(j) }));
        p.buy.forEach((price, j) => out.push({ tier: NPC_BUY_TIER_BASE + j, isBuy: true, price, target: share(j) }));
      }
    }
    this.plans.set(typeKey, out);
    return out;
  }

  private priceOf(typeKey: string, plan: TierPlan, shortageMult: number, raidMult: number): number {
    const shortage = this.game.pack.items[typeKey]?.category === 'blueprint' ? 1 : shortageMult;
    return Math.max(1, Math.round(plan.price * shortage * raidMult));
  }

  /** 各类 NPC 卖档的满额份量，用于新纳入模拟的大类和初始挂单的仓库备货。 */
  targetsOf(regionId: number): ReadonlyMap<string, number> {
    const { map, pack } = this.game;
    if (tradeHubOf(map, pack, regionId) == null) return new Map();
    const core = isCoreHubRegion(map, regionId);
    const cached = this.warehouseTargets.get(core);
    if (cached) return cached;
    const targets = new Map<string, number>();
    for (const [key, sale] of Object.entries(pack.npcMarket)) {
      if (!core && sale.hubs === 'core') continue;
      const item = pack.npcEconomy.items[key];
      if (!item) continue;
      const units = this.planOf(key).reduce((sum, p) => sum + (p.isBuy ? 0 : p.target * item.factor), 0);
      if (units > 0) targets.set(item.category, (targets.get(item.category) ?? 0) + units);
    }
    this.warehouseTargets.set(core, targets);
    return targets;
  }

  /** 开服首次挂单：缺哪一档就新建哪一档（数量直接 = 目标量）。返回新建的订单数。 */
  async seedIfEmpty(): Promise<number> {
    const { db, pack } = this.game;
    const now = this.game.now();
    const worldEvent = worldEventOf(this.game);
    const economy = npcEconomyOf(this.game);
    if (this.stock) {
      await npcArmyOf(this.game).ensureInitialized();
      await economy.ensureInitialized();
    }
    let seeded = 0;
    for (const [regionId, hub] of tradeHubs(this.game.map, pack)) {
      const core = isCoreHubRegion(this.game.map, regionId);
      const raid = worldEvent.marketModifiers(regionId);
      seeded += await this.queue.run(regionId, () => db.tx(async (q) => {
        await this.stock?.prepare(q, regionId, now);
        const have = new Set((await npcOrders(q, regionId)).map((o) => `${o.type_key}:${o.npc_tier}`));
        const list: NewOrder[] = [];
        for (const typeKey of Object.keys(pack.npcMarket).sort()) {
          if (!core && pack.npcMarket[typeKey].hubs === 'core') continue;
          for (const t of this.planOf(typeKey)) {
            if (have.has(`${typeKey}:${t.tier}`)) continue;
            list.push({
              regionId, stationId: hub, characterId: null, typeKey, isBuy: t.isBuy,
              price: this.priceOf(typeKey, t, economy.priceMultOf(regionId, typeKey), raid.price),
              qty: targetQty(t, raid.stock), range: t.isBuy ? 'region' : 'station',
              minQty: 1, npcTier: t.tier, issuedAt: now, expiresAt: null,
            });
          }
        }
        if (this.stock) {
          const sells = list.filter((order) => !order.isBuy);
          const quantities = await this.stock.reserve(q, regionId, sells, now);
          for (const [i, order] of sells.entries()) order.qty = quantities[i];
        }
        const rows = await insertOrdersBulk(q, list);
        const items: { typeKey: string; qty: number; orderId: number; packaged: boolean }[] = [];
        for (const o of rows) {
          if (o.is_buy || o.qty_left === 0) continue;
          const it = pack.items[o.type_key];
          const packaged = it.category === 'ship';
          if (it.stackable) items.push({ typeKey: o.type_key, qty: o.qty_left, orderId: o.id, packaged });
          else for (let i = 0; i < o.qty_left; i++) items.push({ typeKey: o.type_key, qty: 1, orderId: o.id, packaged });
        }
        await createNpcItemsBulk(q, items, now);
        return rows.length;
      }));
    }
    return seeded;
  }

  /**
   * 按短缺率改价（M6 任务 17 的接入点，《经济与产业设计》5.6：常态价 P = B × k × (1 + 0.6 × s)）：每个商行星域的 NPC 订单价格 =
   * 档位计划价 × mult(星域, 物品) × 劫掠倍率；蓝图原件不随短缺率变化。返回改了价的订单数。由 NPC 经济每小时结算后调用。
   */
  async reprice(mult: (regionId: number, typeKey: string) => number): Promise<number> {
    let n = 0;
    for (const [regionId] of tradeHubs(this.game.map, this.game.pack)) {
      n += await this.queue.run(regionId, () =>
        this.reconcileOrders(regionId, worldEventOf(this.game).marketModifiers(regionId), mult),
      );
    }
    return n;
  }

  /** 开服和劫掠倍率变化时调整已有订单，卖单撤下的货品放回 NPC 物资库。 */
  async applyRaidModifiers(): Promise<void> {
    const worldEvent = worldEventOf(this.game);
    const economy = npcEconomyOf(this.game);
    for (const [regionId] of tradeHubs(this.game.map, this.game.pack)) {
      const raid = worldEvent.marketModifiers(regionId);
      const prior = this.appliedRaidModifiers.get(regionId);
      if (prior?.price === raid.price && prior.stock === raid.stock) continue;
      await this.queue.run(regionId, async () => {
        const current = worldEvent.marketModifiers(regionId);
        await this.reconcileOrders(regionId, current, (id, typeKey) => economy.priceMultOf(id, typeKey));
        this.appliedRaidModifiers.set(regionId, current);
      });
    }
  }

  /** 在星域队列内一次提交改价、挂单量和托管品移动。 */
  private async reconcileOrders(regionId: number, raid: RaidModifiers, mult: (regionId: number, typeKey: string) => number): Promise<number> {
    return this.game.db.tx(async (q) => {
      let repriced = 0;
      for (const order of await npcOrders(q, regionId)) {
        const plan = this.planOf(order.type_key).find((t) => t.tier === order.npc_tier);
        if (!plan) continue;
        const price = this.priceOf(order.type_key, plan, mult(regionId, order.type_key), raid.price);
        if (price !== order.price) {
          await setNpcOrderPrice(q, order.id, price);
          repriced++;
        }
        if (raid.stock < 1) {
          const excess = order.qty_left - targetQty(plan, raid.stock);
          if (excess > 0) await this.withdraw(q, order, excess);
        }
      }
      return repriced;
    });
  }

  private async withdraw(q: Queryable, order: OrderRow, quantity: number): Promise<void> {
    if (!order.is_buy) {
      const pooled = await this.stock?.credit(q, order.region_id, order.type_key, quantity, this.game.now());
      let left = quantity;
      for (const item of await escrowItems(q, order.id)) {
        const moved = Math.min(left, item.quantity);
        if (pooled) await this.game.assets.takeFrom(q, item, moved, 'ESCROW_OUT', locKey('npcDepot', order.region_id), { type: 'order', id: order.id });
        else await this.game.assets.toNpcStock(q, item, moved, order.region_id, 'ESCROW_OUT');
        left -= moved;
        if (left === 0) break;
      }
      if (left !== 0) throw new Error(`NPC 卖单 ${order.id} 的托管库存不足`);
    }
    await addOrderQty(q, order.id, -quantity, !order.is_buy);
  }

  /** 回补（每 15 分钟）：orders = 补过的订单数，created = 卖档新生成的物品件数。 */
  async replenish(now: number): Promise<{ orders: number; created: number }> {
    const { pack } = this.game;
    let orders = 0;
    let created = 0;
    for (const [regionId] of tradeHubs(this.game.map, pack)) {
      const r = await this.queue.run(regionId, () =>
        this.game.db.tx(async (q) => {
          let n = 0;
          let c = 0;
          const { stock } = worldEventOf(this.game).marketModifiers(regionId);
          const proposals = (await npcOrders(q, regionId)).flatMap((o) => {
            const plan = this.planOf(o.type_key).find((t) => t.tier === o.npc_tier);
            const e = pack.npcMarket[o.type_key];
            if (!plan || !e || (e.hubs === 'core' && !isCoreHubRegion(this.game.map, regionId))) return [];
            const gap = targetQty(plan, stock) - o.qty_left;
            return gap > 0 ? [{ order: o, typeKey: o.type_key, qty: Math.min(gap, Math.max(1, Math.ceil(gap * e.rho - 1e-9))) }] : [];
          });
          if (this.stock) {
            const sells = proposals.filter(({ order }) => !order.is_buy);
            const reserved = await this.stock.reserve(q, regionId, sells, now);
            for (const [i, sell] of sells.entries()) sell.qty = reserved[i];
          }
          for (const { order: o, qty: add } of proposals) {
            if (add <= 0) continue;
            if (!o.is_buy) {
              const it = pack.items[o.type_key];
              const [stack] = it.stackable ? await escrowItems(q, o.id) : [];
              if (stack) await supplyIntoItem(q, stack, add, now);
              else if (it.stackable) await this.game.assets.createNpcItem(q, o.type_key, add, { type: 'order', id: o.id });
              else for (let i = 0; i < add; i++) await this.game.assets.createNpcItem(q, o.type_key, 1, { type: 'order', id: o.id });
              c += add;
            }
            await addOrderQty(q, o.id, add, !o.is_buy);
            n++;
          }
          return { n, c };
        }),
      );
      orders += r.n;
      created += r.c;
    }
    return { orders, created };
  }
}
