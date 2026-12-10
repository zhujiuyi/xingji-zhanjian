import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { DAY_MS, WEEK_MS, weekStartOf } from '@xj/shared/formulas/faction';
import { aggregateValuation, fiefEquiv, hashSeed, minNextBid, nobleDisplayName, planetValuation, potentialFactor, seededRandom } from '@xj/shared/formulas/territory';
import type { Fail } from '@xj/shared/protocol/errors';
import { governanceOf } from '../governance/index';
import type {
  AuctionBidRequest,
  AuctionBidResult,
  AuctionBidView,
  AuctionBlockReason,
  AuctionListView,
  AuctionLotView,
  AuctionQueryRequest,
  AuctionSource,
  FiefHolderType,
  FiefKind,
  HoldingView,
  LordRef,
  LordType,
} from '@xj/shared/territory/types';
import type { CorpPermission } from '@xj/shared/corp/types';
import { AssetError, bail } from '../asset/assetService';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addContribution } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { KeyedQueue } from '../util/keyedQueue';
import * as AR from './auctionRepo';
import type { FiefChange, FiefService } from './fiefService';
import { planetsUnder } from './fiefService';
import * as R from './repo';

/** 截止结算、贵族跟价的扫描间隔 */
export const AUCTION_TICK_MS = 10_000;
const HOUR_MS = 3_600_000;

/** 托管账户（contribution_account.owner_type），owner_id = 拍品编号 */
export const ESCROW_OWNER = 'auctionEscrow';
/** 贡献流水 ref_type：拍品 */
const LOT_REF = 'fiefAuction';

const lordKey = (type: LordType, id: number, faction: FactionKey) => (type === 'faction' ? `faction:${faction}` : `${type}:${id}`);

/** 出价方视角（查询时是角色所在军团 + 本人权限；推送给整个军团时 perms 为 null，不判断权限） */
interface Viewer {
  corpId: number;
  faction: FactionKey;
  leaderRank: number;
  perms: Set<CorpPermission> | null;
  holding: HoldingView | null;
}

/** 一次结算的结果（auctionClosed 事件负载 + 提交后要做的事） */
interface SettleOutcome {
  lot: AR.LotRow;
  result: 'settled' | 'unsold';
  winner: { type: FiefHolderType; id: number } | null;
  price: number | null;
  change: FiefChange | null;
  refunded: { corpId: number; charId: number | null; amount: number } | null;
}

/**
 * 封地竞拍（M5 任务 6；工程决定 4、5，拍板 3、4；《系统流程补遗》1.2、1.3）。
 * - 批次：开服补生成的第一批（pendingSource = initial）在服务器起来后的第一次扫描时开拍；之后每周一维护后（weekly）每个势力开一批：
 *   待开拍来源非空的（收回、退还、流拍、开服第一批）全部 + 普通未封出封地 × batchRatio（向上取整，离首都近的优先）。
 *   截止 = 本周 closeWeekday 的 closeHourUtc:00 UTC；开拍时离截止不到 shutdownGraceS 的推到下周同一时刻。
 * - 出价：军团从贡献池（要 pool.spend）出价，可用贡献转入拍品托管账户（贡献流水 auction）；被超过时立即退回原军团贡献池。
 *   资格看军团长爵位（fiefs[kind].minRank）；持有当量（已持有 + 领先中的拍品 + 这件）不能超上限；已领先时不能再加价。
 *   截止前 antiSnipeS 秒内出价，截止推到出价后 antiSnipeS 秒（贵族出价同样适用）。
 * - 贵族：开拍时选 0～maxBiddersPerLot 名够爵位、没超持有上限、出价上限高于起拍价的贵族；上限 = 估值 × 性格（取整）。
 *   玩家领先时，在 followDelayS 区间内的随机延迟后由出价上限最高、仍放得下的贵族加一个最低加价（剩余时间不足立即加），直到上限；
 *   贵族领先时不再加价（贵族之间不互相抬价）。贵族超过玩家时给被超的出价人发该势力的 NPC 模板消息（auctionOutbid，走通知）。
 * - 结算：截止后成交（托管销毁，封地归赢家）或流拍（待开拍来源 unsold，进下一批）；赢家不再合格（封地已被上级覆盖、军团解散或换势力）
 *   时退回托管并按流拍处理。每件拍品一个串行队列，结算以行锁 + status 判断只做一次。
 * - 停机顺延：截止落在停机期间的拍品顺延到开服后 shutdownGraceS 秒。
 */
export class AuctionService {
  /** 每件拍品一个串行队列（《系统流程补遗》1.2） */
  private readonly lotQueue = new KeyedQueue();
  /** 开批次串行（同一时刻只开一批） */
  private batchChain: Promise<unknown> = Promise.resolve();
  private initialOpened = false;

  constructor(
    private readonly game: GameServer,
    private readonly fiefs: FiefService,
  ) {}

  /** 竞拍的离线通知（M6 任务 11；在线的人已由 game.notify 弹过横幅，站内只记）。提交后调用 */
  private notifyAuction(type: 'auctionOutbid' | 'auctionEnded', to: number | { corp: number }, lotId: number, title: string, text: string): void {
    void this.game.events.emit('notifyEvent', {
      type,
      recipients: [typeof to === 'number' ? { kind: 'character', id: to } : { kind: 'corp', id: to.corp }],
      title,
      text,
      goto: 'window:territory',
      data: { lotId },
      banner: false,
    });
  }

  private get t() {
    return this.game.pack.territory;
  }
  private get a() {
    return this.game.pack.territory.auction;
  }
  private get nc() {
    return this.game.pack.nobles;
  }

  // ———————————————— 时间 ————————————————

  /** 某周（weekStart = 周一 UTC 05:00）的截止时刻：该周 closeWeekday 的 closeHourUtc:00 UTC */
  closeAtOfWeek(weekStart: number): number {
    const monday = Math.floor(weekStart / DAY_MS) * DAY_MS;
    return monday + ((((this.a.closeWeekday - 1) % 7) + 7) % 7) * DAY_MS + this.a.closeHourUtc * HOUR_MS;
  }

  /** 现在开拍的截止：本周截止；离截止不到 shutdownGraceS 时推到下周 */
  closeAtFor(now: number): number {
    let at = this.closeAtOfWeek(weekStartOf(now));
    while (at <= now + this.a.shutdownGraceS * 1000) at += WEEK_MS;
    return at;
  }

  // ———————————————— 开批次 ————————————————

  /**
   * 开一批拍品。mode = 'weekly'：按 weekStart 防重（同一势力同一周只开一次）；mode = 'initial'：只开待开拍来源为 initial 的（开服第一批）。
   * 返回新开的拍品编号。自己开事务（不能在事务里调用）。
   */
  openBatch(faction: FactionKey, mode: 'weekly' | 'initial', weekStart = weekStartOf(this.game.now())): Promise<number[]> {
    const run = async (): Promise<number[]> => {
      await this.fiefs.ensureInitialized();
      return this.game.db.tx(async (q) => {
        const now = this.game.now();
        if (mode === 'weekly') {
          const mark = await AR.lockBatchMark(q, faction);
          if (mark != null && mark >= weekStart) return [];
          await AR.setBatchMark(q, faction, weekStart);
        }
        const cands = await this.fiefs.auctionableFiefs(q, faction);
        let chosen: { fief: R.FiefRow; source: AuctionSource }[];
        if (mode === 'initial') {
          chosen = cands.filter((c) => c.pendingSource === 'initial').map((c) => ({ fief: c.fief, source: 'initial' as const }));
        } else {
          const pending = cands.filter((c) => c.pendingSource != null).map((c) => ({ fief: c.fief, source: c.pendingSource! }));
          const plain = cands.filter((c) => c.pendingSource == null);
          const region = await governanceOf(this.game).auctionRegion(q, faction, now);
          if (region != null) {
            const favored = ({ kind, target_id: id }: R.FiefRow) => kind === 'region' ? id === region
              : this.game.map.systems[kind === 'system' ? id : this.game.map.planets[id].systemId]?.regionId === region;
            plain.sort((a, b) => Number(favored(b.fief)) - Number(favored(a.fief)));
          }
          const n = Math.min(plain.length, Math.ceil(plain.length * this.a.batchRatio - 1e-9));
          chosen = [...pending, ...plain.slice(0, n).map((c) => ({ fief: c.fief, source: 'batch' as const }))];
        }
        if (!chosen.length) return [];
        const endsAt = this.closeAtFor(now);
        const week = weekStartOf(now);
        const nobles = await this.pickNobles(
          q,
          faction,
          chosen.map((c) => c.fief),
          week,
        );
        const ids = await AR.insertLots(
          q,
          chosen.map((c, i) => ({
            fiefId: c.fief.id,
            faction,
            week,
            source: c.source,
            startsAt: now,
            endsAt,
            startPrice: this.t.fiefs[c.fief.kind].startPrice,
            nobles: nobles[i],
          })),
          now,
        );
        for (const c of chosen) if (c.fief.pending_source != null) await this.fiefs.setPendingSource(q, c.fief.id, null);
        return ids;
      });
    };
    const p = this.batchChain.then(run, run);
    this.batchChain = p.catch(() => undefined);
    return p;
  }

  /** 开服第一批：每个势力待开拍来源为 initial 的封地（本进程只检查一次；可重复调用） */
  async openInitial(): Promise<number> {
    if (this.initialOpened) return 0;
    let n = 0;
    for (const f of FACTIONS) n += (await this.openBatch(f, 'initial')).length;
    this.initialOpened = true;
    if (n) this.game.log(`封地拍卖：开服第一批开拍 ${n} 件`);
    return n;
  }

  /**
   * 每周一维护后：先结算到期的，再执行 beforeBatch（贡赋周结算：本周一因欠缴收回的封地进本周批次），最后给每个势力开本周批次（以 weekStart 防重）。
   */
  async onWeekly(weekStart: number, beforeBatch?: (weekStart: number) => Promise<unknown>): Promise<number> {
    await this.fiefs.ensureInitialized();
    await this.settleDue(this.game.now());
    if (beforeBatch) await beforeBatch(weekStart);
    let n = 0;
    for (const f of FACTIONS) n += (await this.openBatch(f, 'weekly', weekStart)).length;
    if (n) this.game.log(`封地拍卖：本周批次开拍 ${n} 件`);
    return n;
  }

  /**
   * 给一批拍品选参与的贵族（工程决定 5）：每件 0～maxBiddersPerLot 名（按封地和周取种子），够爵位、
   * 已持有 + 领先中的当量 + 这件 ≤ 持有上限、出价上限（估值 × 性格，取整）高于起拍价。
   */
  private async pickNobles(q: Queryable, faction: FactionKey, fiefs: R.FiefRow[], week: number): Promise<AR.LotNoble[][]> {
    const nobles = await R.noblesOfFaction(q, faction);
    const ids = nobles.map((n) => n.id);
    const used = new Map<number, number>();
    for (const h of await AR.nobleHeldKinds(q, ids)) used.set(h.holder_id, (used.get(h.holder_id) ?? 0) + fiefEquiv(this.t, h.kind));
    for (const l of await AR.nobleLeadingLots(q, ids)) used.set(l.noble_id, (used.get(l.noble_id) ?? 0) + fiefEquiv(this.t, l.kind));
    const valuations = await this.valuations(q, fiefs);
    return fiefs.map((f, i) => {
      const rng = seededRandom(hashSeed('auctionNobles', f.id, week));
      const count = Math.floor(rng() * (this.nc.maxBiddersPerLot + 1));
      if (!count) return [];
      const need = fiefEquiv(this.t, f.kind);
      const start = this.t.fiefs[f.kind].startPrice;
      const eligible = nobles
        .filter((n) => n.rank >= this.t.fiefs[f.kind].minRank && (used.get(n.id) ?? 0) + need <= (this.t.holdingCapBase[n.rank] ?? 0))
        .map((n) => ({ nobleId: n.id, cap: Math.floor(valuations[i] * n.personality) }))
        .filter((n) => n.cap > start);
      // 洗牌后取前 count 名
      for (let j = eligible.length - 1; j > 0; j--) {
        const k = Math.floor(rng() * (j + 1));
        [eligible[j], eligible[k]] = [eligible[k], eligible[j]];
      }
      return eligible.slice(0, count);
    });
  }

  /** 贵族估值（拍板 4）：星球 = 起拍价 × 潜力系数 × (1 + 5% × 开发等级之和)；星系、星域 = 起拍价 × 所含星球潜力系数的平均 */
  async valuations(q: Queryable, fiefs: R.FiefRow[]): Promise<number[]> {
    const v = this.nc.valuation;
    const planetIds = fiefs.filter((f) => f.kind === 'planet').map((f) => f.target_id);
    const states = new Map((planetIds.length ? await R.planetStatesIn(q, { planetIds }) : []).map((s) => [s.planet_id, s]));
    return fiefs.map((f) => {
      const start = this.t.fiefs[f.kind].startPrice;
      if (f.kind === 'planet') {
        const p = this.game.map.planets[f.target_id];
        const st = states.get(f.target_id);
        return planetValuation(start, p.potentials, st ? R.levelsOf(st) : { pop: 0, ind: 0, res: 0, def: 0 }, v);
      }
      const factors = planetsUnder(this.game.map, f.kind, f.target_id).map((pid) => potentialFactor(this.game.map.planets[pid].potentials, v));
      return aggregateValuation(start, factors);
    });
  }

  // ———————————————— 出价 ————————————————

  /** 执行一件拍品上的写操作：拍品队列（+ 角色队列）里开事务；AssetError 转 Fail；提交后执行 after */
  private async onLot<T>(lotId: number, charId: number | null, fn: (q: Queryable, after: (f: () => void) => void) => Promise<T>): Promise<Fail | T> {
    await this.fiefs.ensureInitialized();
    const afters: (() => void)[] = [];
    // 事务整笔重试（工程决定 32）时清掉上一次尝试登记的提交后动作
    const tx = () =>
      this.game.db.tx((q) => {
        afters.length = 0;
        return fn(q, (f) => afters.push(f));
      });
    try {
      const r = await this.lotQueue.run(lotId, () => (charId == null ? tx() : this.game.assets.queue.run(charId, tx)));
      for (const f of afters) f();
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 退回当前冻结中的玩家出价（托管 → 原军团贡献池），返回被退回的出价 */
  private async refundHeld(q: Queryable, lot: AR.LotRow, now: number): Promise<SettleOutcome['refunded']> {
    const held = await AR.heldBid(q, lot.id);
    if (!held) return null;
    const out = await addContribution(q, {
      ownerType: ESCROW_OWNER,
      ownerId: lot.id,
      faction: lot.faction_key,
      deltaCumulative: 0,
      deltaAvailable: -held.amount,
      source: 'auction',
      ref: { type: 'corp', id: held.bidder_id },
      at: now,
    });
    if (!out) throw new Error(`拍品 ${lot.id} 托管余额不足以退回 ${held.amount}`);
    await addContribution(q, {
      ownerType: 'corpPool',
      ownerId: held.bidder_id,
      faction: lot.faction_key,
      deltaCumulative: 0,
      deltaAvailable: held.amount,
      source: 'auction',
      ref: { type: LOT_REF, id: lot.id },
      at: now,
    });
    await AR.setBidEscrow(q, held.id, 'refunded');
    return { corpId: held.bidder_id, charId: held.character_id, amount: held.amount };
  }

  /** 玩家出价后贵族下一次跟价的时刻：没有贵族够得着下一口价为 null；随机延迟到不了截止前时立即（= now） */
  private nobleFollowAt(lot: AR.LotRow, topBid: number, endsAt: number, now: number): number | null {
    const next = minNextBid(topBid, lot.start_price, this.a);
    if (!lot.nobles.some((n) => n.cap >= next)) return null;
    const fd = this.nc.followDelayS;
    const rng = seededRandom(hashSeed('auctionFollow', lot.id, topBid));
    const at = now + Math.round((fd.min + rng() * (fd.max - fd.min)) * 1000);
    return at >= endsAt ? now : at;
  }

  /** 截止前 antiSnipeS 秒内出价：截止推到出价后 antiSnipeS 秒 */
  private antiSnipe(endsAt: number, now: number): number {
    const w = this.a.antiSnipeS * 1000;
    return endsAt - now < w ? now + w : endsAt;
  }

  /** AuctionBid（474）：军团从贡献池出价（要 pool.spend） */
  async bid(charId: number, p: AuctionBidRequest): Promise<Fail | AuctionBidResult> {
    const lotId = Number(p?.lotId);
    const amount = Number(p?.amount);
    if (!Number.isSafeInteger(lotId) || lotId <= 0) return { code: 'INVALID_INPUT', params: { field: 'lotId' } };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { code: 'INVALID_INPUT', params: { field: 'amount' } };
    const r = await this.onLot(lotId, charId, async (q, after) => {
      const now = this.game.now();
      const ctx = await this.fiefs.corpCtx(q, charId, true);
      if (!ctx) bail('INVALID_INPUT', { reason: 'noCorp' });
      const { corp, perms } = ctx!;
      if (corp.disband_at != null) bail('INVALID_INPUT', { reason: 'corpDisbanding' });
      if (!perms.has('pool.spend')) bail('NO_PERMISSION', { permission: 'pool.spend' });
      const lot = await AR.lotById(q, lotId, true);
      if (!lot) bail('INVALID_INPUT', { field: 'lotId' });
      if (lot!.status !== 'open' || lot!.ends_at <= now) bail('INVALID_INPUT', { reason: 'closed' });
      const faction = corp.faction_key as FactionKey;
      if (faction !== lot!.faction_key) bail('INVALID_INPUT', { reason: 'faction' });
      const fief = (await this.fiefs.fiefById(q, lot!.fief_id))!;
      const minRank = this.t.fiefs[fief.kind].minRank;
      if ((await factionOf(this.game).rankOf(corp.leader_id, q)) < minRank) bail('INVALID_INPUT', { reason: 'rank', minRank });
      if (lot!.top_bidder_type === 'corp' && lot!.top_bidder_id === corp.id) bail('INVALID_INPUT', { reason: 'leading' });
      const min = minNextBid(lot!.top_bid, lot!.start_price, this.a);
      if (amount < min) bail('INVALID_INPUT', { reason: 'tooLow', min });
      const hold = await this.fiefs.canHold(q, corp.id, fief.kind, { excludeLotId: lot!.id });
      if (!hold.ok) bail('INVALID_INPUT', { reason: 'cap', cap: hold.holding?.cap ?? 0 });
      // 贡献池 → 托管
      const paid = await addContribution(q, {
        ownerType: 'corpPool',
        ownerId: corp.id,
        faction,
        deltaCumulative: 0,
        deltaAvailable: -amount,
        source: 'auction',
        ref: { type: LOT_REF, id: lot!.id },
        at: now,
      });
      if (!paid) bail('INVALID_INPUT', { reason: 'notEnoughContribution', need: amount });
      await addContribution(q, {
        ownerType: ESCROW_OWNER,
        ownerId: lot!.id,
        faction: lot!.faction_key,
        deltaCumulative: 0,
        deltaAvailable: amount,
        source: 'auction',
        ref: { type: 'corp', id: corp.id },
        at: now,
      });
      const outbid = await this.refundHeld(q, lot!, now);
      await AR.insertBid(q, { auctionId: lot!.id, bidder: { type: 'corp', id: corp.id }, amount, escrow: 'held', characterId: charId, at: now });
      const endsAt = this.antiSnipe(lot!.ends_at, now);
      const nobleNextAt = this.nobleFollowAt(lot!, amount, endsAt, now);
      await AR.updateLotTop(q, lot!.id, { topBid: amount, bidder: { type: 'corp', id: corp.id }, endsAt, nobleNextAt }, now);
      const name = this.fiefs.fiefName(fief.kind, fief.target_id);
      after(() => {
        this.pushLot(lot!.id, corp.id);
        if (outbid && outbid.corpId !== corp.id) {
          this.pushLot(lot!.id, outbid.corpId);
          if (outbid.charId != null) {
            const text = `「${name}」的出价已被「${corp.name}」超过，冻结的 ${outbid.amount} 点贡献已退回军团贡献池`;
            this.game.notify(outbid.charId, 'important', text);
            this.notifyAuction('auctionOutbid', outbid.charId, lot!.id, '竞拍出价被超过', text);
          }
        }
        if (nobleNextAt != null && nobleNextAt <= now) void this.game.track(this.processNoble(lot!.id));
      });
      return { corpId: corp.id, poolAvailable: paid!.available };
    });
    if ('code' in r) return r;
    const viewer = await this.viewerOf(this.game.db, charId);
    const [lot] = await this.lotViews(this.game.db, await AR.lotsByIds(this.game.db, [lotId]), viewer);
    return { lot, poolAvailable: r.poolAvailable };
  }

  // ———————————————— 贵族跟价 ————————————————

  /** 一件拍品的贵族跟价（noble_next_at 到期、玩家领先时）；返回出价的贵族编号 */
  async processNoble(lotId: number): Promise<number | null> {
    const r = await this.onLot(lotId, null, async (q, after) => {
      const now = this.game.now();
      const lot = await AR.lotById(q, lotId, true);
      if (!lot || lot.status !== 'open' || lot.noble_next_at == null || lot.noble_next_at > now || lot.ends_at <= now) return null;
      if (lot.top_bidder_type !== 'corp' || lot.top_bid == null) {
        await AR.setNobleNextAt(q, lot.id, null, now);
        return null;
      }
      const fief = (await this.fiefs.fiefById(q, lot.fief_id))!;
      const next = minNextBid(lot.top_bid, lot.start_price, this.a);
      const need = fiefEquiv(this.t, fief.kind);
      const ids = lot.nobles.map((n) => n.nobleId);
      const rows = new Map((await R.noblesByIds(q, ids)).map((n) => [n.id, n]));
      const used = new Map<number, number>();
      for (const h of await AR.nobleHeldKinds(q, ids)) used.set(h.holder_id, (used.get(h.holder_id) ?? 0) + fiefEquiv(this.t, h.kind));
      for (const l of await AR.nobleLeadingLots(q, ids)) if (l.id !== lot.id) used.set(l.noble_id, (used.get(l.noble_id) ?? 0) + fiefEquiv(this.t, l.kind));
      const pick = lot.nobles
        .filter((n) => {
          const row = rows.get(n.nobleId);
          return (
            n.cap >= next &&
            !!row &&
            row.removed_at == null &&
            row.rank >= this.t.fiefs[fief.kind].minRank &&
            (used.get(n.nobleId) ?? 0) + need <= (this.t.holdingCapBase[row.rank] ?? 0)
          );
        })
        .sort((x, y) => y.cap - x.cap || x.nobleId - y.nobleId)[0];
      if (!pick) {
        await AR.setNobleNextAt(q, lot.id, null, now);
        return null;
      }
      const refunded = await this.refundHeld(q, lot, now);
      await AR.insertBid(q, { auctionId: lot.id, bidder: { type: 'noble', id: pick.nobleId }, amount: next, escrow: null, characterId: null, at: now });
      const endsAt = this.antiSnipe(lot.ends_at, now);
      await AR.updateLotTop(q, lot.id, { topBid: next, bidder: { type: 'noble', id: pick.nobleId }, endsAt, nobleNextAt: null }, now);
      const noble = rows.get(pick.nobleId)!;
      const fiefName = this.fiefs.fiefName(fief.kind, fief.target_id);
      const playerName = refunded?.charId != null ? await AR.characterName(q, refunded.charId) : null;
      after(() => {
        if (!refunded) return;
        this.pushLot(lot.id, refunded.corpId);
        if (refunded.charId != null) {
          const who = nobleDisplayName(this.game.pack.faction.rankNames, noble.faction_key, noble.rank, noble.name);
          const line = this.outbidLine(noble.faction_key, lot.id, next, { 玩家名: playerName ?? '', 星球名: fiefName });
          const text = `${who}：「${line}」（「${fiefName}」的出价已被超过，冻结的 ${refunded.amount} 点贡献已退回军团贡献池）`;
          this.game.notify(refunded.charId, 'important', text);
          this.notifyAuction('auctionOutbid', refunded.charId, lot.id, '竞拍出价被超过', text);
          const bidder = this.game.sessions.get(refunded.charId);
          if (bidder?.dockedStationId != null) void this.game.events.emit('npcLocalLine', {
            systemId: bidder.systemId, stationId: bidder.dockedStationId, speaker: { id: -30_000_000_000 - pick.nobleId, name: who }, text: line,
          });
        }
      });
      return pick.nobleId;
    });
    return typeof r === 'number' ? r : null;
  }

  /** 拍卖被 NPC 贵族超价的模板消息（《故事线任务脚本》NPC 消息库 auctionOutbid；没有配置时用兜底文本） */
  private outbidLine(faction: FactionKey, lotId: number, amount: number, vars: Record<string, string>): string {
    const lines = this.game.pack.npcMessages?.find((m) => m.event === 'auctionOutbid')?.lines[faction] ?? [];
    const raw = lines.length ? lines[Math.floor(seededRandom(hashSeed('auctionOutbidLine', lotId, amount))() * lines.length)] : '{星球名}的出价已更新。';
    return raw.replace(/\{([^}]+)\}/g, (m, k: string) => vars[k] ?? m);
  }

  /** 到期的贵族跟价全部处理 */
  async processNobles(now = this.game.now()): Promise<number> {
    let n = 0;
    for (const id of await AR.nobleDueLotIds(this.game.db, now)) if ((await this.processNoble(id)) != null) n++;
    return n;
  }

  // ———————————————— 截止结算 ————————————————

  /**
   * 结算一件拍品（截止已到，或 force = GM 立即结束）。只结算一次：锁行后 status 不是 open 就什么都不做。
   * 成交：托管销毁（贡献流水 auction）、封地归赢家；流拍或赢家不再合格：退回托管，封地待开拍来源记 unsold（被上级覆盖的不记）。
   */
  async settle(lotId: number, force = false): Promise<'settled' | 'unsold' | null> {
    const r = await this.onLot(lotId, null, async (q, after): Promise<SettleOutcome | null> => {
      const now = this.game.now();
      const lot = await AR.lotById(q, lotId, true);
      if (!lot || lot.status !== 'open' || (!force && lot.ends_at > now)) return null;
      const corp = lot.top_bidder_type === 'corp' && lot.top_bidder_id != null ? await corpById(q, lot.top_bidder_id, true) : null;
      const fief = (await this.fiefs.fiefById(q, lot.fief_id, true))!;
      const auctionable = await this.fiefs.isAuctionable(q, fief);
      let winner: { type: FiefHolderType; id: number } | null = null;
      if (lot.top_bidder_type === 'corp') {
        if (auctionable && corp && corp.disband_at == null && corp.faction_key === lot.faction_key) winner = { type: 'corp', id: corp.id };
      } else if (lot.top_bidder_type === 'noble' && lot.top_bidder_id != null) {
        const [n] = await R.noblesByIds(q, [lot.top_bidder_id]);
        if (auctionable && n && n.removed_at == null) winner = { type: 'noble', id: n.id };
      }
      const out: SettleOutcome = { lot, result: winner ? 'settled' : 'unsold', winner, price: winner ? lot.top_bid : null, change: null, refunded: null };
      if (winner) {
        if (winner.type === 'corp') {
          const held = await AR.heldBid(q, lot.id);
          if (!held || held.amount !== lot.top_bid) throw new Error(`拍品 ${lot.id} 的冻结出价与领先价不一致`);
          const burned = await addContribution(q, {
            ownerType: ESCROW_OWNER,
            ownerId: lot.id,
            faction: lot.faction_key,
            deltaCumulative: 0,
            deltaAvailable: -held.amount,
            source: 'auction',
            ref: { type: 'corp', id: winner.id },
            at: now,
          });
          if (!burned) throw new Error(`拍品 ${lot.id} 托管余额不足以成交 ${held.amount}`);
          await AR.setBidEscrow(q, held.id, 'settled');
        }
        out.change = await this.fiefs.assignFief(q, fief.id, winner, 'auction');
        await AR.closeLot(q, lot.id, 'settled', now);
      } else {
        out.refunded = await this.refundHeld(q, lot, now);
        await AR.closeLot(q, lot.id, 'unsold', now);
        if (auctionable) await this.fiefs.setPendingSource(q, fief.id, 'unsold');
      }
      const name = this.fiefs.fiefName(fief.kind, fief.target_id);
      const corpMembers = winner?.type === 'corp' ? await R.memberIdsOf(q, winner.id) : [];
      const loserCorp = out.refunded?.corpId ?? null;
      after(() => {
        if (out.change) this.fiefs.publish([out.change]);
        for (const c of new Set([winner?.type === 'corp' ? winner.id : null, loserCorp].filter((x): x is number => x != null))) this.pushLot(lot.id, c);
        for (const id of corpMembers) this.game.notify(id, 'important', `军团以 ${lot.top_bid} 点贡献赢得封地「${name}」`);
        if (winner?.type === 'corp') this.notifyAuction('auctionEnded', { corp: winner.id }, lot.id, '竞拍得标', `军团以 ${lot.top_bid} 点贡献赢得封地「${name}」`);
        if (out.refunded?.charId != null) {
          const text = `「${name}」的拍卖已结束、未能成交，冻结的 ${out.refunded.amount} 点贡献已退回军团贡献池`;
          this.game.notify(out.refunded.charId, 'normal', text);
          this.notifyAuction('auctionEnded', out.refunded.charId, lot.id, '竞拍结束', text);
        }
        void this.game.events.emit('auctionClosed', { auctionId: lot.id, fiefId: fief.id, result: out.result, winner, price: out.price });
      });
      return out;
    });
    return r && typeof r === 'object' && 'result' in r ? r.result : null;
  }

  /** 截止已到的拍品全部结算；返回结算的件数 */
  async settleDue(now = this.game.now()): Promise<number> {
    let n = 0;
    for (const id of await AR.dueLotIds(this.game.db, now)) if ((await this.settle(id)) != null) n++;
    return n;
  }

  /** 定时扫描：开服第一批（只一次）→ 贵族跟价 → 截止结算 */
  async tick(now = this.game.now()): Promise<void> {
    await this.fiefs.ensureInitialized();
    await this.openInitial();
    await this.processNobles(now);
    await this.settleDue(now);
  }

  /** 开服：截止落在停机期间 (lastAliveAt, now] 的拍品顺延到开服后 shutdownGraceS 秒（《系统流程补遗》1.3） */
  async onBoot(lastAliveAt: number | null, now: number): Promise<number> {
    await this.fiefs.ensureInitialized();
    if (lastAliveAt == null || lastAliveAt >= now) return 0;
    const n = await AR.extendLotsEndingIn(this.game.db, lastAliveAt, now, now + this.a.shutdownGraceS * 1000);
    if (n) this.game.log(`封地拍卖：停机期间到期的 ${n} 件拍品顺延到开服后 ${this.a.shutdownGraceS} 秒`);
    return n;
  }

  // ———————————————— 查询与视图 ————————————————

  /** 角色的出价视角（没有军团为 null） */
  async viewerOf(q: Queryable, charId: number): Promise<Viewer | null> {
    const ctx = await this.fiefs.corpCtx(q, charId);
    if (!ctx) return null;
    return {
      corpId: ctx.corp.id,
      faction: ctx.corp.faction_key as FactionKey,
      leaderRank: await factionOf(this.game).rankOf(ctx.corp.leader_id, q),
      perms: ctx.perms,
      holding: await this.fiefs.holdingOf(q, ctx.corp.id),
    };
  }

  private async corpViewer(q: Queryable, corpId: number): Promise<Viewer | null> {
    const [corp] = await R.corpsByIds(q, [corpId]);
    // 解散冷却中的军团不能出价（工程决定：与部署建筑同口径 corpDisbanding）
    if (!corp || corp.disbanded_at != null || corp.disband_at != null) return null;
    return {
      corpId,
      faction: corp.faction_key,
      leaderRank: await factionOf(this.game).rankOf(corp.leader_id, q),
      perms: null,
      holding: await this.fiefs.holdingOf(q, corpId),
    };
  }

  /** 拍品视图（按出价方视角给领先、冻结、能否出价） */
  async lotViews(q: Queryable, lots: AR.LotRow[], viewer: Viewer | null): Promise<AuctionLotView[]> {
    if (!lots.length) return [];
    const now = this.game.now();
    const fiefById = new Map<number, R.FiefRow>();
    for (const f of [...new Set(lots.map((l) => l.faction_key))]) for (const r of await R.fiefsOfFaction(q, f)) fiefById.set(r.id, r);
    const counts = await AR.bidCounts(
      q,
      lots.map((l) => l.id),
    );
    const names = await this.fiefs.lordRefs(
      q,
      lots.filter((l) => l.top_bidder_type).map((l) => ({ type: l.top_bidder_type!, id: l.top_bidder_id!, faction: l.faction_key })),
    );
    const planetIds = lots.map((l) => fiefById.get(l.fief_id)!).filter((f) => f.kind === 'planet').map((f) => f.target_id);
    const states = new Map((planetIds.length ? await R.planetStatesIn(q, { planetIds }) : []).map((s) => [s.planet_id, s]));
    return lots.map((l) => {
      const f = fiefById.get(l.fief_id)!;
      const kind: FiefKind = f.kind;
      const myLeading = !!viewer && l.top_bidder_type === 'corp' && l.top_bidder_id === viewer.corpId;
      const view: AuctionLotView = {
        id: l.id,
        kind,
        targetId: f.target_id,
        name: this.fiefs.fiefName(kind, f.target_id),
        faction: l.faction_key,
        regionId: kind === 'region' ? f.target_id : kind === 'system' ? this.game.map.systems[f.target_id].regionId : this.game.map.systems[this.game.map.planets[f.target_id].systemId].regionId,
        source: l.source,
        status: l.status,
        startsAt: l.starts_at,
        endsAt: l.ends_at,
        startPrice: l.start_price,
        topBid: l.top_bid,
        topBidder: l.top_bidder_type ? (names.get(lordKey(l.top_bidder_type, l.top_bidder_id!, l.faction_key)) ?? null) : null,
        minNextBid: minNextBid(l.top_bid, l.start_price, this.a),
        myLeading,
        myFrozen: myLeading ? (l.top_bid ?? 0) : 0,
        bidCount: counts.get(l.id) ?? 0,
        blocked: this.blockedFor(l, kind, viewer, myLeading, now),
      };
      if (kind === 'planet') {
        const p = this.game.map.planets[f.target_id];
        const st = states.get(f.target_id);
        view.planet = { type: p.type, potentials: p.potentials, levels: st ? R.levelsOf(st) : { pop: 0, ind: 0, res: 0, def: 0 } };
      }
      return view;
    });
  }

  private blockedFor(l: AR.LotRow, kind: FiefKind, v: Viewer | null, myLeading: boolean, now: number): AuctionBlockReason | null {
    if (!v) return 'noCorp';
    if (v.faction !== l.faction_key) return 'faction';
    if (l.status !== 'open' || l.ends_at <= now) return 'closed';
    if (myLeading) return 'leading';
    if (v.leaderRank < this.t.fiefs[kind].minRank) return 'rank';
    if (v.perms && !v.perms.has('pool.spend')) return 'permission';
    const h = v.holding;
    if (!h || h.held + h.leading + fiefEquiv(this.t, kind) > h.cap) return 'cap';
    return null;
  }

  /** AuctionQuery（473）：不带 lotId 列出本势力进行中的拍品；带 lotId 时只给这件并附出价记录 */
  async query(charId: number, p: AuctionQueryRequest): Promise<Fail | AuctionListView> {
    await this.fiefs.ensureInitialized();
    const q = this.game.db;
    const viewer = await this.viewerOf(q, charId);
    let lots: AR.LotRow[];
    let bids: AuctionBidView[] | undefined;
    if (p?.lotId != null) {
      const lotId = Number(p.lotId);
      const lot = Number.isSafeInteger(lotId) ? await AR.lotById(q, lotId) : null;
      if (!lot) return { code: 'INVALID_INPUT', params: { field: 'lotId' } };
      lots = [lot];
      const rows = await AR.bidsOf(q, lot.id);
      const names = await this.fiefs.lordRefs(
        q,
        rows.map((b) => ({ type: b.bidder_type, id: b.bidder_id, faction: lot.faction_key })),
      );
      bids = rows.map((b) => ({ at: b.at, amount: b.amount, bidder: names.get(lordKey(b.bidder_type, b.bidder_id, lot.faction_key)) as LordRef }));
    } else {
      const faction = viewer?.faction ?? (await factionOf(this.game).loyaltyOf(charId, q));
      lots = faction ? await AR.openLotsOfFaction(q, faction) : [];
    }
    const ctx = viewer ? await this.fiefs.corpCtx(q, charId) : null;
    return {
      weekStart: weekStartOf(this.game.now()),
      lots: await this.lotViews(q, lots, viewer),
      ...(bids ? { bids } : {}),
      holding: viewer?.holding ?? null,
      poolAvailable: ctx && ctx.perms.has('pool.view') ? await R.poolAvailable(q, ctx.corp.id, ctx.corp.faction_key) : null,
    };
  }

  /** 给军团在线成员推这件拍品的最新视图（提交后调用；后台查询） */
  pushLot(lotId: number, corpId: number): void {
    void this.game.track(
      (async () => {
        const viewer = await this.corpViewer(this.game.db, corpId);
        const views = await this.lotViews(this.game.db, await AR.lotsByIds(this.game.db, [lotId]), viewer);
        this.fiefs.pushCorp(corpId, ['auction'], { lots: views });
      })(),
    );
  }

  // ———————————————— 给其他模块 ————————————————

  /** 军团是否有领先中的出价（军团解散前提，任务 13） */
  corpHasOpenBids(q: Queryable, corpId: number): Promise<boolean> {
    return AR.corpHasOpenBids(q, corpId);
  }

  /** 托管核对：每件拍品的托管余额 = 进行中且玩家领先时的领先价，其余为 0（只返回对不上的） */
  escrowMismatches(q: Queryable) {
    return AR.escrowMismatches(q);
  }
}
