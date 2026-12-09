import { donationPoints, donationValue, donationWeekCap, weekStartOf } from '@xj/shared/formulas/faction';
import { donationCoinSplit, exchangePriceRange, exchangeRefPrice, treasuryRemaining, utcDayOf } from '@xj/shared/formulas/nation';
import {
  type NationDonateResult,
  type NationExchangeResult,
  type NationPoolLedgerView,
  type NationTreasuryRequest,
  type NationTreasuryView,
  type NationWarehouseEntry,
  type NationWarehouseRequest,
  type NationWarehouseView,
} from '@xj/shared/nation/types';
import type { FactionKey } from '@xj/shared/config/types';
import type { ContributionSource } from '@xj/shared/faction/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { moveTechnologyItem } from './fusionOwnership';
import { factionById } from './nationServiceRepo';
import { contributionLedgerPage, itemsByIds, rankRecord, updateRankRecord } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import { npcNormalPrice } from '../market/priceHistory';
import { marketOf } from '../market/index';
import { marketRegionOf } from '../market/regions';
import { isInt, POOL_OWNER, type NationMemberCtx, type NationService } from './nationService';
import * as R from './nationServiceRepo';
import * as T from './treasuryRepo';

const PAGE = 50;
/** 一次捐献最多几堆物品（同 M4 捐献） */
const DONATE_MAX_STACKS = 50;
/** 一次兑换最多几件 */
const EXCHANGE_MAX = 1000;
/** 捐献游戏币回收的钱包代码（工程决定 22） */
const DONATION_SINK_CODE = 'S16';
/** 物品流水代码：势力仓库进出（工程决定 22） */
const NATION_CODE = 'NATION';

/**
 * 金库与势力仓库（M6 任务 5，工程决定 5；《经济与产业设计》9.7）：
 * - 金库（钱包 owner_type playerFaction）：成员存款、领袖与“金库”职务按每日额度取款（T，ref = 金库流水）；公共贡献库流水查询。
 * - 势力仓库（核心空间站的 factionHangar）：领袖标价（参考价 = 基准价 ÷ 7,000 点，100%～300%，可另加游戏币）、成员兑换
 *   （贡献销毁、游戏币进金库、物品进成员在核心空间站的机库）、捐献（物资进仓库；游戏币 50% 进金库、50% 回收 S16；
 *   每 7,000 币估价折 1 点，与 NPC 势力捐献共用每周上限）。
 */
export class TreasuryService {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }
  private get cfg() {
    return this.n.cfg;
  }

  // ———————————————— 金库（NationTreasury 504） ————————————————

  async treasury(charId: number, p: NationTreasuryRequest): Promise<Fail | NationTreasuryView | NationPoolLedgerView> {
    switch (p?.action) {
      case 'query':
        return this.query(charId, p.page);
      case 'withdraw':
        return this.withdraw(charId, Number(p.amount));
      case 'deposit':
        return this.deposit(charId, Number(p.amount));
      case 'poolLedger':
        return this.poolLedger(charId, p.page);
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } };
    }
  }

  /** 今天还能取多少：领袖不限（null）；金库职务按额度；其他人 0 */
  private async remaining(q: Queryable, c: NationMemberCtx, now: number): Promise<number | null> {
    if (c.leader) return null;
    const post = await R.postOf(q, c.faction.id, c.charId, 'treasury');
    if (!post) return 0;
    return treasuryRemaining(post.daily_limit ?? 0, post.withdrawn_day, post.withdrawn, utcDayOf(now));
  }

  private async query(charId: number, page?: unknown): Promise<Fail | NationTreasuryView> {
    const q = this.game.db;
    const c = await this.n.memberCtx(q, charId);
    if (!c) return { code: 'NO_PERMISSION', params: { reason: 'notNationMember' } };
    const before = isInt(page) && page > 0 ? page : null;
    const rows = await T.treasuryLogPage(q, c.faction.id, before, PAGE + 1);
    return {
      balance: await this.n.treasuryBalance(q, c.faction.id),
      arrears: c.faction.arrears,
      remainingToday: await this.remaining(q, c, this.game.now()),
      log: rows.slice(0, PAGE).map((r) => ({ id: r.id, kind: r.kind, charId: r.character_id, charName: r.name, amount: r.amount, at: r.at })),
      more: rows.length > PAGE,
    };
  }

  /** 取款（T：金库 → 本人）：领袖不限额；金库职务按每日额度 */
  async withdraw(charId: number, amount: number): Promise<Fail | NationTreasuryView> {
    if (!isInt(amount) || amount <= 0) return { code: 'INVALID_INPUT', params: { field: 'amount' } };
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      const left = await this.remaining(q, c, now);
      if (left != null && amount > left) bail('NO_PERMISSION', { reason: 'dailyLimit', remaining: left });
      await this.n.transfer(q, c.faction.id, { ownerType: 'character', ownerId: charId }, -amount, { kind: 'withdraw', charId });
      if (left != null) await R.addWithdrawn(q, c.faction.id, charId, utcDayOf(now), amount);
      fx.push(charId, 'wallet');
      return c.faction.id;
    });
    if (typeof r !== 'number') return r;
    this.n.push(r, ['treasury']);
    return this.query(charId);
  }

  /** 存款（T：本人 → 金库），任何成员 */
  async deposit(charId: number, amount: number): Promise<Fail | NationTreasuryView> {
    if (!isInt(amount) || amount <= 0) return { code: 'INVALID_INPUT', params: { field: 'amount' } };
    const r = await this.n.op(charId, async (q, fx) => {
      const c = await this.n.requireMember(q, charId);
      await this.n.transfer(q, c.faction.id, { ownerType: 'character', ownerId: charId }, amount, { kind: 'deposit', charId });
      fx.push(charId, 'wallet');
      return c.faction.id;
    });
    if (typeof r !== 'number') return r;
    this.n.push(r, ['treasury']);
    return this.query(charId);
  }

  /** 公共贡献库的余额与流水（成员可看） */
  private async poolLedger(charId: number, page?: unknown): Promise<Fail | NationPoolLedgerView> {
    const q = this.game.db;
    const c = await this.n.memberCtx(q, charId);
    if (!c) return { code: 'NO_PERMISSION', params: { reason: 'notNationMember' } };
    const rows = await contributionLedgerPage(q, POOL_OWNER, c.faction.id, isInt(page) && page > 0 ? page : null, PAGE + 1);
    return {
      available: await this.n.poolAvailable(q, c.faction.id),
      entries: rows.slice(0, PAGE).map((l) => ({
        id: Number(l.id),
        faction: c.key as FactionKey,
        deltaCumulative: Number(l.delta_cumulative),
        deltaAvailable: Number(l.delta_available),
        cumulativeAfter: Number(l.cumulative_after),
        availableAfter: Number(l.available_after),
        source: l.source as ContributionSource,
        refType: l.ref_type,
        refId: l.ref_id == null ? null : Number(l.ref_id),
        at: Number(l.at),
      })),
      more: rows.length > PAGE,
    };
  }

  // ———————————————— 势力仓库（NationWarehouse 505） ————————————————

  async warehouse(charId: number, p: NationWarehouseRequest): Promise<Fail | NationWarehouseView | NationDonateResult | NationExchangeResult> {
    switch (p?.action) {
      case 'query':
        return this.warehouseView(charId);
      case 'setPrice':
        return this.setPrice(charId, String(p.typeKey ?? ''), Number(p.contribution), Number(p.coins ?? 0));
      case 'exchange':
        return this.exchange(charId, String(p.typeKey ?? ''), Number(p.quantity));
      case 'donate':
        return this.donate(charId, { itemIds: p.itemIds, coins: p.coins });
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } };
    }
  }

  async warehouseView(charId: number): Promise<Fail | NationWarehouseView> {
    const q = this.game.db;
    const c = await this.n.memberCtx(q, charId);
    if (!c) return { code: 'NO_PERMISSION', params: { reason: 'notNationMember' } };
    const station = this.n.coreIntact(c.faction.id) ? this.n.warehouseStationOf(c.faction) : null;
    const items = station != null ? await T.warehouseItems(q, c.faction.id, station) : [];
    const prices = await T.pricesOf(q, c.faction.id);
    const byType = new Map<string, number>();
    for (const it of items) byType.set(it.type_key, (byType.get(it.type_key) ?? 0) + it.quantity);
    const entries: NationWarehouseEntry[] = [...byType.entries()].map(([typeKey, quantity]) => {
      const pr = prices.get(typeKey);
      return { typeKey, quantity, refPrice: exchangeRefPrice(this.cfg, this.game.pack.items[typeKey]?.basePrice ?? 0), price: pr ? { contribution: pr.contribution, coins: pr.coins } : null };
    });
    const rr = await rankRecord(q, charId, c.key as FactionKey);
    const week = weekStartOf(this.game.now());
    return {
      stationId: station,
      entries,
      canPrice: c.leader,
      donation: { weekUsed: rr && rr.donation_week_start === week ? Number(rr.donation_week_points) : 0, weekCap: donationWeekCap(this.game.pack.faction, c.rank) },
    };
  }

  /** 领袖标价：可用贡献在参考价 100%～300%（contribution = 0 撤销标价），游戏币部分 ≥ 0 */
  async setPrice(charId: number, typeKey: string, contribution: number, coins: number): Promise<Fail | NationWarehouseView> {
    const t = this.game.pack.items[typeKey];
    if (!t) return { code: 'INVALID_INPUT', params: { field: 'typeKey' } };
    if (!isInt(contribution) || contribution < 0) return { code: 'INVALID_INPUT', params: { field: 'contribution' } };
    if (!isInt(coins) || coins < 0) return { code: 'INVALID_INPUT', params: { field: 'coins' } };
    const r = await this.n.op(charId, async (q, _fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      if (contribution === 0) {
        await T.deletePrice(q, c.faction.id, typeKey);
        return c.faction.id;
      }
      const range = exchangePriceRange(this.cfg, t.basePrice ?? 0);
      if (contribution < range.min || contribution > range.max) bail('INVALID_INPUT', { field: 'contribution', ...range });
      await T.upsertPrice(q, c.faction.id, typeKey, contribution, coins, now);
      return c.faction.id;
    });
    if (typeof r !== 'number') return r;
    this.n.push(r, ['warehouse']);
    return this.warehouseView(charId);
  }

  /** 兑换：扣可用贡献（销毁，来源 exchange）、游戏币部分进金库（T）、物品进成员在核心空间站的机库（流水 NATION） */
  async exchange(charId: number, typeKey: string, quantity: number): Promise<Fail | NationExchangeResult> {
    if (!isInt(quantity) || quantity < 1 || quantity > EXCHANGE_MAX) return { code: 'INVALID_INPUT', params: { field: 'quantity' } };
    const r = await this.n.op(charId, async (q, fx) => {
      const c = await this.n.requireMember(q, charId);
      if (!this.n.coreIntact(c.faction.id)) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
      const faction = await factionById(q, c.faction.id, true);
      if (faction?.status !== 'active' || faction.core_destroyed_at != null) return bail('NO_PERMISSION', { reason: 'coreDestroyed' });
      const station = this.n.warehouseStationOf(c.faction)!;
      const price = (await T.pricesOf(q, c.faction.id)).get(typeKey);
      if (!price) bail('INVALID_INPUT', { reason: 'notForSale' });
      const stacks = (await T.warehouseItemsOfType(q, c.faction.id, station, typeKey)).filter((item) => !item.replica_of || item.replica_of === c.key);
      if (stacks.some((item) => item.replica_of) && this.game.pack.items[typeKey]?.blueprintOf && !c.leader && !c.posts.includes('tech')) {
        return bail('NO_PERMISSION', { reason: 'notTech' });
      }
      if (stacks.reduce((s, it) => s + it.quantity, 0) < quantity) bail('INVALID_INPUT', { reason: 'notEnoughStock' });
      const points = price!.contribution * quantity;
      const coins = price!.coins * quantity;
      const ref = { type: 'nationExchange', id: c.faction.id };
      if (!(await factionOf(this.game).spendAvailable(q, charId, points, 'exchange', ref))) bail('NOT_ENOUGH_CONTRIBUTION', { need: points });
      if (coins > 0) await this.n.transfer(q, c.faction.id, { ownerType: 'character', ownerId: charId }, coins, { kind: 'exchange', charId });
      let left = quantity;
      let itemId = 0;
      for (const it of stacks) {
        if (left <= 0) break;
        const take = Math.min(left, it.quantity);
        if (it.replica_of && take === it.quantity) {
          itemId = await moveTechnologyItem(q, it, { ownerType: 'character', ownerId: charId, locationType: 'hangar', locationId: station }, NATION_CODE, this.game.now(), ref);
        } else {
          await this.game.assets.takeFrom(q, it, take, NATION_CODE, locKey('hangar', station), ref);
          itemId = await this.game.assets.putInto(q, charId, it, take, { kind: 'hangar', stationId: station }, NATION_CODE, locKey(T.FACTION_HANGAR, station));
        }
        left -= take;
      }
      fx.push(charId, 'inventory', 'faction', ...(coins > 0 ? (['wallet'] as const) : []));
      return { factionId: c.faction.id, itemId, contribution: points, coins };
    });
    if ('code' in r) return r;
    this.n.push(r.factionId, ['warehouse', ...(r.coins > 0 ? (['treasury'] as const) : [])]);
    return { itemId: r.itemId, contribution: r.contribution, coins: r.coins };
  }

  /**
   * 捐献：物品须是本人停靠在势力核心空间站时机库里的整堆（可交易），估价同 M4（min(参考价, 基准价)）；游戏币按面值估价。
   * 每 7,000 币折 1 点，按本周剩余额度截断（与 NPC 势力捐献共用规则）。物品进势力仓库；游戏币 50% 进金库（T）、50% 回收（S16）。
   */
  async donate(charId: number, p: { itemIds?: unknown; coins?: unknown }): Promise<Fail | NationDonateResult> {
    const ids = p.itemIds == null ? [] : p.itemIds;
    const coins = p.coins == null ? 0 : p.coins;
    if (!Array.isArray(ids) || ids.length > DONATE_MAX_STACKS || !ids.every(isInt) || new Set(ids).size !== ids.length) return { code: 'INVALID_INPUT', params: { field: 'itemIds' } };
    if (!isInt(coins) || coins < 0) return { code: 'INVALID_INPUT', params: { field: 'coins' } };
    if (!ids.length && coins === 0) return { code: 'INVALID_INPUT', params: { reason: 'nothing' } };
    // 参考价在事务外取（价格历史用自己的连接；单连接库里在事务内调会互相等待）
    const pre = ids.length ? await itemsByIds(this.game.db, ids) : [];
    const { docked } = await whereIs(this.game.db, charId);
    const region = docked != null ? marketRegionOf(this.game.map, docked) : null;
    const refPrices = new Map<string, number>();
    for (const it of pre) if (!refPrices.has(it.type_key)) refPrices.set(it.type_key, await this.referencePrice(region, it.type_key));
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      if (!this.n.coreIntact(c.faction.id)) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
      const station = this.n.warehouseStationOf(c.faction)!;
      const locked: ItemRow[] = [];
      let valuation = coins;
      if (ids.length) {
        const w = await whereIs(q, charId);
        if (w.docked !== station) bail('NOT_DOCKED', { reason: 'notCoreStation', stationId: station });
        for (const id of ids) {
          const it = await this.game.assets.lockOwnItem(q, charId, station, id);
          if (it.location_type !== 'hangar') bail('INVALID_INPUT', { reason: 'hangarOnly', itemId: id });
          this.game.assets.assertTradable(it);
          valuation += donationValue(refPrices.get(it.type_key) ?? npcNormalPrice(this.game.pack, it.type_key), this.game.pack.items[it.type_key]?.basePrice ?? 0, it.quantity);
          locked.push(it);
        }
      }
      const fcfg = this.game.pack.faction;
      const rr = (await rankRecord(q, charId, c.key as FactionKey, true))!;
      const week = weekStartOf(now);
      const weekUsed = rr.donation_week_start === week ? Number(rr.donation_week_points) : 0;
      const weekCap = donationWeekCap(fcfg, c.rank);
      if (weekUsed >= weekCap) bail('INVALID_INPUT', { reason: 'weeklyCap', weekUsed, weekCap });
      const points = donationPoints(fcfg, valuation, weekUsed, weekCap);
      if (points <= 0) bail('INVALID_INPUT', { reason: 'tooLittle', valuation, coinsPerPoint: fcfg.donation.coinsPerPoint });
      const ref = { type: 'nationDonation', id: c.faction.id };
      for (const it of locked) {
        await this.game.assets.takeFrom(q, it, it.quantity, NATION_CODE, locKey(T.FACTION_HANGAR, station), ref);
        await T.putIntoWarehouse(q, { factionId: c.faction.id, stationId: station }, it, it.quantity, this.game.assets.stackable(it.type_key), NATION_CODE, locKey('hangar', station), now);
      }
      const split = donationCoinSplit(coins, this.cfg.donationTreasuryShare);
      if (split.treasury > 0) await this.n.transfer(q, c.faction.id, { ownerType: 'character', ownerId: charId }, split.treasury, { kind: 'donation', charId });
      if (split.sink > 0 && (await addBalance(q, 'character', charId, -split.sink, DONATION_SINK_CODE, { type: 'nationDonation', id: c.faction.id }, now)) == null) bail('NOT_ENOUGH_MONEY', { need: coins });
      await factionOf(this.game).grantContribution(q, charId, points, 'donation', ref);
      await updateRankRecord(q, charId, c.key as FactionKey, { donation_week_start: week, donation_week_points: weekUsed + points }, now);
      fx.push(charId, 'faction', ...(locked.length ? (['inventory'] as const) : []), ...(coins > 0 ? (['wallet'] as const) : []));
      return { factionId: c.faction.id, res: { valuation, points, treasury: split.treasury, sink: split.sink, weekUsed: weekUsed + points, weekCap } };
    });
    if ('code' in r) return r;
    this.n.push(r.factionId, ['warehouse', 'treasury']);
    return r.res;
  }

  /** 参考价（0.01 币）：停靠站所在区域近 7 天成交均价，没有成交取 NPC 常态价（同 M4 捐献） */
  private async referencePrice(region: number | null, typeKey: string): Promise<number> {
    if (region == null) return npcNormalPrice(this.game.pack, typeKey);
    try {
      return await marketOf(this.game).history.referencePrice(region, typeKey);
    } catch {
      return npcNormalPrice(this.game.pack, typeKey);
    }
  }
}
