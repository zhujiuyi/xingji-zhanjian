import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import {
  AGENT_DEPTS,
  type AgentDept,
  type ContributionLedgerEntry,
  type ContributionLedgerPage,
  type ContributionSource,
  type ContributionView,
  type FactionDonatePayload,
  type FactionDonateResult,
  type FactionShopBuyPayload,
  type FactionShopItemView,
  type FactionShopView,
  type FactionView,
  type FrozenRankView,
  type RankLevel,
  type StandingTarget,
} from '@xj/shared/faction/types';
import {
  clampDeptStanding,
  clampFactionStanding,
  deptLevelOf,
  deptRewardMult,
  donationPoints,
  donationValue,
  donationWeekCap,
  hireLimitOf,
  nextRankOf,
  rankForCumulative,
  rankNameOf,
  reclaimCompensation,
  rejoinCooldownUntil,
  weekStartOf,
  type HireLimit,
} from '@xj/shared/formulas/faction';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail, whereIs, type AssetCode } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { locKey } from '../db/repos/itemRepo';
import type { ItemRow } from '../db/rows';
import { addBalance } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { insuranceOf } from '../insurance/index';
import { npcNormalPrice } from '../market/priceHistory';
import { marketRegionOf } from '../market/regions';
import { marketOf } from '../market/index';
import {
  addContribution,
  contributionAccount,
  contributionKeyOf,
  contributionLedgerByIds,
  contributionLedgerPage,
  deleteFittingOfItem,
  deleteShipWithFitting,
  ensureContributionAccount,
  ensureRankRecord,
  fittedTypesOf,
  insertStandingIfAbsent,
  itemsByIds,
  itemsInShip,
  loyaltyRow,
  ownedItemsOfTypes,
  ownsAnyOf,
  rankRecord,
  rankRecordsOf,
  recoverNegativeStandings,
  setLoyalty,
  setStanding,
  shipsOfTypes,
  standingsOf,
  standingValue,
  updateRankRecord,
  type LoyaltyRow,
} from './factionRepo';

/** 个人贡献账户的 owner_type */
export const CHAR_OWNER = 'character';
/** 物品流水代码（M4 任务 6 新增，主会话补进 economy/ledgerCodes 的物品代码清单）：势力商店兑换、物资捐献、专属蓝图发放、离开势力收回 */
export const ITEM_CODE_SHOP = 'FACTION_SHOP' as AssetCode;
export const ITEM_CODE_DONATE = 'FACTION_DONATE' as AssetCode;
export const ITEM_CODE_BPO = 'FACTION_BPO' as AssetCode;
export const ITEM_CODE_RECLAIM = 'FACTION_RECLAIM' as AssetCode;
/** 势力商店兑换的游戏币部分（《经济与产业设计》9.2 S07）、专属舰收回补偿（F06） */
export const SHOP_COIN_CODE = 'S07';
export const RECLAIM_COIN_CODE = 'F06';
/** 声望表的 target_type */
export const STANDING_FACTION = 'faction';
export const STANDING_DEPT = 'dept';
/** 部门声望的 target_key：`势力:部门` */
export const deptKeyOf = (faction: FactionKey, dept: AgentDept): string => `${faction}:${dept}`;
/** 贡献流水分页大小 */
export const LEDGER_PAGE = 50;
/** 一次捐献最多几堆、一次兑换最多几份 */
export const DONATE_MAX_STACKS = 50;
export const SHOP_MAX_COUNT = 100;
const SUPER_CLASSES = new Set(['supercarrier', 'titan']);
const STANDING_TARGETS: StandingTarget[] = [...FACTIONS, 'wanxiang'];
/** 结算时没看到的流水最多再看几次、间隔 */
const RETRY_MAX = 2;
const RETRY_DELAY_MS = 100;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** 当前效忠（未初始化的新角色 = 出身势力；自由人 = null） */
export function effectiveLoyalty(r: Pick<LoyaltyRow, 'origin_faction' | 'loyalty' | 'loyalty_changed_at'>): FactionKey | null {
  if (r.loyalty) return r.loyalty;
  return r.loyalty_changed_at == null ? r.origin_faction : null;
}

/**
 * 势力服务（M4 任务 6）。所有改动在事务里完成并写贡献流水；晋升通知、专属蓝图发放、contributionChanged / rankChanged 事件
 * 在提交之后的“结算”（settle）里做：结算按角色排在资产队列里，只认已提交的流水和爵位，所以调用方事务回滚时什么也不发，
 * 蓝图靠 rank_record.bpo_rank 保证只发一次。
 */
export class FactionService {
  shopDiscount?: (q: Queryable, charId: number, faction: FactionKey) => Promise<number>;
  /** 待结算：角色 → 本进程写下、还没发过事件的贡献流水编号 */
  private readonly pending = new Map<number, number[]>();
  /** 结算时还没看到的流水编号 → 已重试次数 */
  private readonly retries = new Map<number, number>();
  private readonly scheduled = new Set<number>();
  private readonly running = new Set<Promise<unknown>>();
  private hostileStandings = new Set<string>();

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.faction;
  }

  // —— 结算（提交后） ——

  /** 记下要结算的角色（以及新写的流水编号）；在资产队列里排到当前操作之后执行。 */
  private note(charId: number, ledgerId?: number): void {
    const ids = this.pending.get(charId) ?? [];
    if (ledgerId != null) ids.push(ledgerId);
    this.pending.set(charId, ids);
    this.schedule(charId);
  }

  private schedule(charId: number): void {
    if (this.scheduled.has(charId)) return;
    this.scheduled.add(charId);
    this.track(
      this.game.assets.queue
        .run(charId, async () => {
          this.scheduled.delete(charId);
          await this.settle(charId);
        })
        .catch((e: unknown) => {
          this.scheduled.delete(charId);
          this.game.log(`势力结算出错（角色 ${charId}）：${(e as Error)?.stack ?? String(e)}`);
        }),
    );
  }

  private track(p: Promise<unknown>): void {
    this.running.add(p);
    void p.finally(() => this.running.delete(p));
  }

  /** 等全部待结算的做完（测试、GM 用） */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  /**
   * 结算一个角色：发已提交流水对应的 contributionChanged；本势力爵位高于已处理的级时发晋升通知、rankChanged，
   * 并把新达到的各级专属舰和路线专属装备的蓝图（绑定原件）发到所在空间站（不在站内则克隆基地）的机库。
   */
  private async settle(charId: number): Promise<void> {
    const ids = this.pending.get(charId) ?? [];
    this.pending.delete(charId);
    const fx = new Effects();
    const now = this.game.now();
    const res = await this.game.db.tx(async (q) => {
      const committed = await contributionLedgerByIds(q, ids);
      const row = await loyaltyRow(q, charId, true);
      if (!row) return { committed, missing: [] as number[] };
      const loyalty = effectiveLoyalty(row);
      if (loyalty) {
        const rr = await rankRecord(q, charId, loyalty, true);
        if (rr && !rr.frozen && rr.rank > rr.bpo_rank) {
          const where = await whereIs(q, charId);
          const station = where.docked ?? row.clone_base_station_id;
          const keys = this.blueprintsFor(loyalty, rr.bpo_rank, rr.rank);
          for (const k of keys) {
            await this.game.assets.putInto(q, charId, { type_key: k, packaged: false, bound: true }, 1, { kind: 'hangar', stationId: station }, ITEM_CODE_BPO, `faction:${loyalty}`);
          }
          await updateRankRecord(q, charId, loyalty, { bpo_rank: rr.rank }, now);
          const restored = committed.some((c) => c.source === 'restore');
          const name = rankNameOf(this.cfg, loyalty, rr.rank);
          const unlocks = (this.cfg.rankUnlocks ?? []).filter((u) => u.rank > rr.bpo_rank && u.rank <= rr.rank && !u.later).map((u) => u.text);
          let text = restored ? `恢复爵位：${name}` : `爵位晋升：${name}`;
          if (!restored && unlocks.length) text += `（解锁：${unlocks.join('；')}）`;
          if (keys.length) text += `；${keys.length} 份专属蓝图已发放到空间站机库`;
          fx.note(charId, 'important', text);
          if (keys.length) fx.push(charId, 'inventory');
          const from = rr.bpo_rank;
          fx.after(() => void this.game.events.emit('rankChanged', { charId, faction: loyalty, from, to: rr.rank }));
        }
      }
      const found = new Set(committed.map((c) => c.id));
      return { committed, missing: ids.filter((i) => !found.has(i)) };
    });
    fx.push(charId, 'faction');
    // contributionChanged：只发已提交的流水（按势力合计）
    const sums = new Map<FactionKey, { c: number; a: number }>();
    for (const l of res.committed) {
      const [, , f] = l.account_key.split(':');
      const s = sums.get(f as FactionKey) ?? { c: 0, a: 0 };
      s.c += Number(l.delta_cumulative);
      s.a += Number(l.delta_available);
      sums.set(f as FactionKey, s);
    }
    for (const [faction, s] of sums) {
      fx.after(() => void this.game.events.emit('contributionChanged', { charId, faction, deltaCumulative: s.c, deltaAvailable: s.a }));
    }
    fx.flush(this.game);
    // 没找到的流水：调用方事务可能还没提交（正式库多连接、调用方不在资产队列里时），稍后再看两次；回滚的最终丢弃
    const retry = res.missing.filter((i) => (this.retries.get(i) ?? 0) < RETRY_MAX);
    for (const i of res.missing) {
      if (retry.includes(i)) this.retries.set(i, (this.retries.get(i) ?? 0) + 1);
      else this.retries.delete(i);
    }
    for (const i of ids) if (!res.missing.includes(i)) this.retries.delete(i);
    if (retry.length) {
      this.track(
        new Promise<void>((r) => setTimeout(r, RETRY_DELAY_MS)).then(() => {
          for (const i of retry) this.note(charId, i);
        }),
      );
    }
  }

  /** 势力在 (fromRank, toRank] 之间发放的专属舰和路线专属装备蓝图 key（2.3、《经济与产业设计》4.8） */
  blueprintsFor(faction: FactionKey, fromRank: number, toRank: number): string[] {
    const out: string[] = [];
    const add = (key: string, rank: number | undefined, f: FactionKey | undefined) => {
      if (f !== faction || rank == null || rank <= fromRank || rank > toRank) return;
      if (this.game.pack.items[`${key}_bpo`]) out.push(`${key}_bpo`);
    };
    for (const s of Object.values(this.game.pack.ships)) add(s.key, s.rankRequired, s.faction);
    for (const m of Object.values(this.game.pack.modules)) add(m.key, m.rankRequired, m.faction);
    return out.sort();
  }

  // —— 初始化与读取 ——

  /**
   * 懒初始化（事务内）：新角色（loyalty 与 loyalty_changed_at 都为空）按出身势力效忠；补爵位记录、贡献账户、对出身势力的初始声望。
   * 幂等。返回加锁后的角色效忠行。
   */
  async ensureInit(q: Queryable, charId: number, now = this.game.now()): Promise<LoyaltyRow> {
    const row = await loyaltyRow(q, charId, true);
    if (!row) throw new AssetError({ code: 'INVALID_INPUT', params: { field: 'characterId' } });
    if (row.loyalty == null && row.loyalty_changed_at == null) {
      await setLoyalty(q, charId, row.origin_faction, null);
      row.loyalty = row.origin_faction;
    }
    if (row.loyalty) {
      await ensureRankRecord(q, charId, row.loyalty, now);
      await ensureContributionAccount(q, CHAR_OWNER, charId, row.loyalty, now);
    }
    await insertStandingIfAbsent(q, charId, STANDING_FACTION, row.origin_faction, this.cfg.factionStanding.originInitial, now);
    return row;
  }

  async loyaltyOf(charId: number, q: Queryable = this.game.db): Promise<FactionKey | null> {
    const row = await loyaltyRow(q, charId);
    return row ? effectiveLoyalty(row) : null;
  }

  async rankOf(charId: number, q: Queryable = this.game.db): Promise<number> {
    const row = await loyaltyRow(q, charId);
    const loyalty = row ? effectiveLoyalty(row) : null;
    if (!loyalty) return -1;
    return (await rankRecord(q, charId, loyalty))?.rank ?? 0;
  }

  async hireLimitOf(charId: number, q: Queryable = this.game.db): Promise<HireLimit> {
    const rank = await this.rankOf(charId, q);
    return hireLimitOf(this.cfg, rank, this.game.pack.military.limits);
  }

  async deptStandingOf(charId: number, faction: FactionKey, dept: AgentDept, q: Queryable = this.game.db): Promise<number> {
    return (await standingValue(q, charId, STANDING_DEPT, deptKeyOf(faction, dept))) ?? 0;
  }

  async deptRewardMultOf(charId: number, faction: FactionKey, dept: AgentDept, q: Queryable = this.game.db): Promise<number> {
    return deptRewardMult(this.cfg, await this.deptStandingOf(charId, faction, dept, q));
  }

  async factionStandingOf(charId: number, target: StandingTarget, q: Queryable = this.game.db): Promise<number> {
    const v = await standingValue(q, charId, STANDING_FACTION, target);
    if (v != null) return v;
    const row = await loyaltyRow(q, charId);
    return row && row.origin_faction === target ? this.cfg.factionStanding.originInitial : 0;
  }

  async contributionOf(charId: number, q: Queryable = this.game.db): Promise<ContributionView & { faction: FactionKey | null }> {
    const faction = await this.loyaltyOf(charId, q);
    if (!faction) return { faction, cumulative: 0, available: 0 };
    const a = await contributionAccount(q, CHAR_OWNER, charId, faction);
    return { faction, cumulative: a?.cumulative ?? 0, available: a?.available ?? 0 };
  }

  // —— 记账（调用方事务内） ——

  /** 获得可用贡献后的回调（军团贡献税，军团模块登记） */
  onGranted: ((q: Queryable, charId: number, amount: number) => Promise<void>) | null = null;

  async grantContribution(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<number> {
    if (!isInt(amount) || amount < 0) throw new Error(`贡献必须是非负整数：${amount}`);
    if (amount === 0) return 0;
    const now = this.game.now();
    const row = await this.ensureInit(q, charId, now);
    if (!row.loyalty) return 0;
    const bonus = this.cfg.restorationBonus;
    if (isNpcFactionKey(row.loyalty) && source !== 'gm' && source !== 'restore' && now - row.created_at < bonus.ageDays * 86_400_000) {
      const [state] = await q.query<{ fallen_at: number | null }>(`select fallen_at from npc_faction_state where faction_key=$1`, [row.loyalty]);
      if (state?.fallen_at != null && (row.loyalty_changed_at ?? row.created_at) >= state.fallen_at) amount = Math.floor(amount * (1 + bonus.rate));
    }
    const r = await addContribution(q, { ownerType: CHAR_OWNER, ownerId: charId, faction: row.loyalty, deltaCumulative: amount, deltaAvailable: amount, source, ref, at: now });
    if (!r) throw new Error('贡献入账失败');
    const rr = await rankRecord(q, charId, row.loyalty, true);
    const nr = rankForCumulative(this.cfg.rankThresholds, r.cumulative);
    if (rr && nr > rr.rank) await updateRankRecord(q, charId, row.loyalty, { rank: nr, reached_at: now }, now);
    this.note(charId, r.ledgerId);
    // 军团贡献税（M4 任务 7）：教程、恢复、GM 不计
    if (!['tutorial', 'restore', 'gm'].includes(source)) await this.onGranted?.(q, charId, amount);
    return amount;
  }

  /** 扣可用贡献，返回流水编号；不足或自由人返回 null 且不改动 */
  async spend(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<number | null> {
    if (!isInt(amount) || amount < 0) throw new Error(`贡献必须是非负整数：${amount}`);
    const now = this.game.now();
    const row = await this.ensureInit(q, charId, now);
    if (!row.loyalty) return null;
    if (amount === 0) return 0;
    const r = await addContribution(q, { ownerType: CHAR_OWNER, ownerId: charId, faction: row.loyalty, deltaCumulative: 0, deltaAvailable: -amount, source, ref, at: now });
    if (!r) return null;
    this.note(charId, r.ledgerId);
    return r.ledgerId;
  }

  async spendAvailable(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<boolean> {
    return (await this.spend(q, charId, amount, source, ref)) != null;
  }

  async addDeptStanding(q: Queryable, charId: number, faction: FactionKey, dept: AgentDept, delta: number): Promise<void> {
    if (!Number.isFinite(delta) || !AGENT_DEPTS.includes(dept)) throw new Error(`部门声望参数不合法：${dept} ${delta}`);
    const key = deptKeyOf(faction, dept);
    const cur = (await standingValue(q, charId, STANDING_DEPT, key, true)) ?? 0;
    await setStanding(q, charId, STANDING_DEPT, key, clampDeptStanding(this.cfg, cur + delta), this.game.now());
    this.note(charId);
  }

  async addFactionStanding(q: Queryable, charId: number, target: StandingTarget, delta: number): Promise<void> {
    if (!Number.isFinite(delta) || !STANDING_TARGETS.includes(target)) throw new Error(`势力声望参数不合法：${target} ${delta}`);
    await this.changeStanding(q, charId, target, (before) => before + delta);
  }

  async changeStanding(q: Queryable, charId: number, target: StandingTarget, value: (before: number) => number): Promise<void> {
    const row = await loyaltyRow(q, charId, true);
    if (!row) return;
    const cur = (await standingValue(q, charId, STANDING_FACTION, target, true)) ?? (row.origin_faction === target ? this.cfg.factionStanding.originInitial : 0);
    const floorZero = effectiveLoyalty(row) === target;
    const next = clampFactionStanding(this.cfg, value(cur), floorZero);
    if (next === cur) return;
    await setStanding(q, charId, STANDING_FACTION, target, next, this.game.now());
    this.note(charId);
  }

  async refreshHostility(): Promise<void> {
    const rows = await this.game.db.query<{ character_id: number; target_key: StandingTarget }>(
      `select character_id,target_key from standing where target_type='faction' and value <= $1`, [this.cfg.factionStanding.hostileAt],
    );
    this.hostileStandings = new Set(rows.map(({ character_id, target_key }) => `${character_id}:${target_key}`));
  }

  isHostileStanding(charId: number, target: StandingTarget): boolean {
    return this.hostileStandings.has(`${charId}:${target}`);
  }

  /** 每天：低于 0 的势力声望回升（5.9） */
  async recoverStandings(): Promise<number> {
    return this.game.db.tx((q) => recoverNegativeStandings(q, this.cfg.factionStanding.dailyRecover, this.game.now()));
  }

  // —— 操作（按角色串行 + 事务） ——

  private async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 上线：懒初始化，并补做没做完的结算（晋升蓝图等） */
  async onOnline(charId: number): Promise<void> {
    await this.op(charId, async (q) => {
      await this.ensureInit(q, charId);
    });
    this.note(charId);
  }

  /** 直接在一个事务里加贡献并等结算完成（GM 命令、测试用） */
  async gmGrant(charId: number, amount: number, source: ContributionSource = 'gm'): Promise<number> {
    const n = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => this.grantContribution(q, charId, amount, source)));
    await this.idle();
    return n;
  }

  async view(charId: number): Promise<Fail | FactionView> {
    return this.op(charId, async (q, _fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      return this.buildView(q, charId, row, now);
    });
  }

  private async buildView(q: Queryable, charId: number, row: LoyaltyRow, now: number): Promise<FactionView> {
    const loyalty = row.loyalty;
    const records = await rankRecordsOf(q, charId);
    const cur = loyalty ? records.find((r) => r.faction_key === loyalty) : undefined;
    const rank = loyalty ? (cur?.rank ?? 0) : -1;
    const acc = loyalty ? await contributionAccount(q, CHAR_OWNER, charId, loyalty) : null;
    const frozen: FrozenRankView[] = [];
    for (const r of records.filter((x) => x.frozen)) {
      const a = await contributionAccount(q, CHAR_OWNER, charId, r.faction_key);
      frozen.push({ faction: r.faction_key, rank: r.rank as RankLevel, cumulative: a?.cumulative ?? 0 });
    }
    const until = rejoinCooldownUntil(this.cfg, row.loyalty_changed_at);
    const week = weekStartOf(now);
    const weekUsed = cur && cur.donation_week_start === week ? Number(cur.donation_week_points) : 0;
    const st = await standingsOf(q, charId);
    const deptStandings = Object.fromEntries(AGENT_DEPTS.map((d) => [d, 0])) as Record<AgentDept, number>;
    const standings = Object.fromEntries(STANDING_TARGETS.map((t) => [t, 0])) as Record<StandingTarget, number>;
    for (const s of st) {
      if (s.target_type === STANDING_FACTION && s.target_key in standings) standings[s.target_key as StandingTarget] = Number(s.value);
      if (s.target_type === STANDING_DEPT && loyalty && s.target_key.startsWith(`${loyalty}:`)) {
        const d = s.target_key.slice(loyalty.length + 1) as AgentDept;
        if (d in deptStandings) deptStandings[d] = Number(s.value);
      }
    }
    const next = nextRankOf(this.cfg.rankThresholds, rank);
    return {
      origin: row.origin_faction,
      loyalty,
      rank: Math.max(0, rank) as RankLevel,
      rankName: rankNameOf(this.cfg, loyalty, rank),
      next: next ? { rank: next.rank as RankLevel, name: rankNameOf(this.cfg, loyalty, next.rank), threshold: next.threshold } : null,
      contribution: { cumulative: acc?.cumulative ?? 0, available: acc?.available ?? 0 },
      frozen,
      rejoinCooldownUntil: until != null && until > now ? until : null,
      donation: { weekUsed, weekCap: donationWeekCap(this.cfg, rank) },
      deptStandings,
      standings,
      unlocks: rank < 0 ? [] : (this.cfg.rankUnlocks ?? []).filter((u) => u.rank <= rank).map((u) => (u.later ? { text: u.text, later: true } : { text: u.text })),
    };
  }

  async ledger(charId: number, beforeId?: unknown): Promise<Fail | ContributionLedgerPage> {
    if (beforeId != null && (!isInt(beforeId) || beforeId < 1)) return { code: 'INVALID_INPUT', params: { field: 'beforeId' } };
    const rows = await contributionLedgerPage(this.game.db, CHAR_OWNER, charId, (beforeId as number | undefined) ?? null, LEDGER_PAGE + 1);
    const entries: ContributionLedgerEntry[] = rows.slice(0, LEDGER_PAGE).map((r) => ({
      id: r.id,
      faction: r.account_key.split(':')[2] as FactionKey,
      deltaCumulative: Number(r.delta_cumulative),
      deltaAvailable: Number(r.delta_available),
      cumulativeAfter: Number(r.cumulative_after),
      availableAfter: Number(r.available_after),
      source: r.source as ContributionSource,
      refType: r.ref_type,
      refId: r.ref_id,
      at: Number(r.at),
    }));
    return { entries, more: rows.length > LEDGER_PAGE };
  }

  // —— 势力商店 ——

  /** 停靠站是不是本势力的空间站 */
  private atOwnStation(docked: number | null, loyalty: FactionKey | null): boolean {
    if (docked == null || !loyalty) return false;
    return this.game.map.stations[docked]?.ownerFaction === loyalty;
  }

  private entriesFor(loyalty: FactionKey) {
    return Object.values(this.game.pack.factionShop)
      .filter((e) => (e.faction === 'all' || e.faction === loyalty) && !!this.game.pack.items[e.typeKey])
      .sort((a, b) => a.minRank - b.minRank || a.key.localeCompare(b.key));
  }

  async shop(charId: number): Promise<Fail | FactionShopView> {
    return this.op(charId, async (q, _fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      if (!row.loyalty) bail('NO_PERMISSION', { reason: 'freeman' });
      const loyalty = row.loyalty!;
      const rank = (await rankRecord(q, charId, loyalty))?.rank ?? 0;
      const { docked } = await whereIs(q, charId);
      const here = this.atOwnStation(docked, loyalty);
      const discount = await this.shopDiscount?.(q, charId, loyalty) ?? 0;
      const items: FactionShopItemView[] = [];
      for (const e of this.entriesFor(loyalty)) {
        let blocked: string | null = null;
        if (rank < e.minRank) blocked = 'rank';
        else if (e.dept && deptLevelOf(await this.deptStandingOf(charId, loyalty, e.dept, q), this.cfg.deptStanding.max) < (e.deptLevel ?? 0)) blocked = 'deptStanding';
        else if (!here) blocked = 'notAtFactionStation';
        items.push({
          key: e.key,
          typeKey: e.typeKey,
          quantity: e.quantity,
          contribution: Math.round(e.contribution * (1 - discount)),
          coins: Math.round(e.coins * (1 - discount)),
          minRank: e.minRank as RankLevel,
          ...(e.dept ? { deptStanding: { dept: e.dept, level: e.deptLevel ?? 0 } } : {}),
          blocked,
        });
      }
      return { faction: loyalty, items };
    });
  }

  /** 兑换 count 份：扣可用贡献（流水 shop）和游戏币（S07），物品进停靠空间站的机库 */
  async buy(charId: number, p: FactionShopBuyPayload): Promise<Fail | { itemId: number; contribution: ContributionView }> {
    const entry = typeof p?.key === 'string' ? this.game.pack.factionShop[p.key] : undefined;
    if (!entry || !this.game.pack.items[entry.typeKey]) return { code: 'INVALID_INPUT', params: { field: 'key' } };
    if (!isInt(p.count) || p.count < 1 || p.count > SHOP_MAX_COUNT) return { code: 'INVALID_INPUT', params: { field: 'count' } };
    return this.op(charId, async (q, fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      if (!row.loyalty) bail('NO_PERMISSION', { reason: 'freeman' });
      const loyalty = row.loyalty!;
      if (entry.faction !== 'all' && entry.faction !== loyalty) bail('INVALID_INPUT', { field: 'key' });
      const { docked } = await whereIs(q, charId);
      if (docked == null) bail('NOT_DOCKED');
      if (!this.atOwnStation(docked, loyalty)) bail('NOT_DOCKED', { reason: 'notFactionStation' });
      const rank = (await rankRecord(q, charId, loyalty))?.rank ?? 0;
      if (rank < entry.minRank) bail('RANK_REQUIRED', { need: entry.minRank, rank });
      if (entry.dept) {
        const lv = deptLevelOf(await this.deptStandingOf(charId, loyalty, entry.dept, q), this.cfg.deptStanding.max);
        if (lv < (entry.deptLevel ?? 0)) bail('NO_PERMISSION', { reason: 'deptStanding', dept: entry.dept, need: entry.deptLevel, level: lv });
      }
      const discount = await this.shopDiscount?.(q, charId, loyalty) ?? 0;
      const contribution = Math.round(entry.contribution * (1 - discount)) * p.count;
      const coins = Math.round(entry.coins * (1 - discount)) * p.count;
      const qty = entry.quantity * p.count;
      const type = this.game.pack.items[entry.typeKey];
      const ledgerId = await this.spend(q, charId, contribution, 'shop');
      if (ledgerId == null) bail('NOT_ENOUGH_CONTRIBUTION', { need: contribution });
      const itemId = await this.game.assets.putInto(
        q,
        charId,
        { type_key: entry.typeKey, packaged: type.category === 'ship', bound: false },
        qty,
        { kind: 'hangar', stationId: docked! },
        ITEM_CODE_SHOP,
        `factionShop:${entry.key}`,
      );
      if (coins > 0 && (await addBalance(q, 'character', charId, -coins, SHOP_COIN_CODE, { type: 'factionShop', id: itemId }, now)) == null) {
        bail('NOT_ENOUGH_MONEY', { need: coins });
      }
      fx.push(charId, 'inventory', 'wallet', 'faction');
      const acc = await contributionAccount(q, CHAR_OWNER, charId, loyalty);
      return { itemId, contribution: { cumulative: acc?.cumulative ?? 0, available: acc?.available ?? 0 } };
    });
  }

  // —— 物资捐献 ——

  /**
   * 估价（commit = false）或捐献（commit = true）：物品须在停靠的本势力空间站（机库或停在站内的自有舰船货舱），
   * 单价取 min(参考价, 基准价)，每 7,000 币折 1 点，按本周剩余额度截断（9.3、5.5）。捐出的物品消失（流水 FACTION_DONATE）。
   */
  async donate(charId: number, p: FactionDonatePayload, commit: boolean): Promise<Fail | FactionDonateResult> {
    const list = p?.items;
    if (!Array.isArray(list) || list.length < 1 || list.length > DONATE_MAX_STACKS) return { code: 'INVALID_INPUT', params: { field: 'items' } };
    const ids = new Set<number>();
    for (const x of list) {
      if (!isInt(x?.itemId) || !isInt(x.quantity) || x.quantity < 1 || ids.has(x.itemId)) return { code: 'INVALID_INPUT', params: { field: 'items' } };
      ids.add(x.itemId);
    }
    // 参考价在事务外取（价格历史用自己的连接；单连接库里在事务内调用会互相等待）
    const pre = await itemsByIds(this.game.db, [...ids]);
    const { docked } = await whereIs(this.game.db, charId);
    const region = docked != null ? marketRegionOf(this.game.map, docked) : null;
    const prices = new Map<string, number>();
    for (const it of pre) {
      if (prices.has(it.type_key)) continue;
      prices.set(it.type_key, await this.referencePrice(region, it.type_key));
    }
    return this.op(charId, async (q, fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      if (!row.loyalty) bail('NO_PERMISSION', { reason: 'freeman' });
      const loyalty = row.loyalty!;
      const w = await whereIs(q, charId);
      if (w.docked == null) bail('NOT_DOCKED');
      if (!this.atOwnStation(w.docked, loyalty)) bail('NOT_DOCKED', { reason: 'notFactionStation' });
      const locked: { it: ItemRow; qty: number }[] = [];
      let valuation = 0;
      for (const x of list) {
        const it = await this.game.assets.lockOwnItem(q, charId, w.docked!, x.itemId);
        if (x.quantity > it.quantity) bail('INVALID_INPUT', { field: 'quantity', itemId: it.id });
        this.game.assets.assertTradable(it);
        const ref = prices.get(it.type_key) ?? (await this.referencePriceFallback(it.type_key));
        valuation += donationValue(ref, this.game.pack.items[it.type_key]?.basePrice ?? 0, x.quantity);
        locked.push({ it, qty: x.quantity });
      }
      const rr = (await rankRecord(q, charId, loyalty, true))!;
      const week = weekStartOf(now);
      const weekUsed = rr.donation_week_start === week ? Number(rr.donation_week_points) : 0;
      const weekCap = donationWeekCap(this.cfg, rr.rank);
      const points = donationPoints(this.cfg, valuation, weekUsed, weekCap);
      if (!commit) return { valuation, points, weekUsed, weekCap };
      if (weekUsed >= weekCap) bail('INVALID_INPUT', { reason: 'weeklyCap', weekUsed, weekCap });
      if (points <= 0) bail('INVALID_INPUT', { reason: 'tooLittle', valuation, coinsPerPoint: this.cfg.donation.coinsPerPoint });
      for (const l of locked) await this.game.assets.takeFrom(q, l.it, l.qty, ITEM_CODE_DONATE, `faction:${loyalty}`, { type: 'donation', id: locked[0].it.id });
      await this.grantContribution(q, charId, points, 'donation', { type: 'donation', id: locked[0].it.id });
      await updateRankRecord(q, charId, loyalty, { donation_week_start: week, donation_week_points: weekUsed + points }, now);
      fx.push(charId, 'inventory', 'faction');
      return { valuation, points, weekUsed: weekUsed + points, weekCap };
    });
  }

  /** 参考价（0.01 币）：停靠站所在区域近 7 天成交均价，没有成交取 NPC 常态价（《经济与产业设计》5.5） */
  private async referencePrice(region: number | null, typeKey: string): Promise<number> {
    if (region == null) return this.referencePriceFallback(typeKey);
    try {
      return await marketOf(this.game).history.referencePrice(region, typeKey);
    } catch {
      return this.referencePriceFallback(typeKey);
    }
  }

  private async referencePriceFallback(typeKey: string): Promise<number> {
    return npcNormalPrice(this.game.pack, typeKey);
  }

  // —— 转投、退籍、重新效忠 ——

  /** 离开前的检查：停靠、冷却、名下没有超级旗舰、当前座舰不是专属舰也没装专属装备 */
  private async checkCanChange(q: Queryable, charId: number, row: LoyaltyRow, now: number): Promise<number> {
    const w = await whereIs(q, charId);
    if (w.docked == null) bail('NOT_DOCKED');
    const until = rejoinCooldownUntil(this.cfg, row.loyalty_changed_at);
    if (until != null && now < until) bail('ON_COOLDOWN', { until });
    const from = row.loyalty;
    if (from) {
      const supers = Object.values(this.game.pack.ships)
        .filter((s) => SUPER_CLASSES.has(s.class))
        .map((s) => s.key);
      if (await ownsAnyOf(q, charId, supers)) bail('INVALID_INPUT', { reason: 'superCapital' });
      if (w.ship) {
        const exclusive = (k: string) => this.game.pack.items[k]?.faction === from;
        if (exclusive(w.ship.type_key) || (await fittedTypesOf(q, w.ship.id)).some(exclusive)) bail('INVALID_INPUT', { reason: 'activeExclusive' });
      }
    }
    return w.docked!;
  }

  /**
   * 离开 from 势力（事务内）：爵位冻结、蓝图作废（bpo_rank 清零）、对原势力声望 −3；
   * 专属舰（停在空间站的已组装舰船、打包舰船）、路线专属装备、专属蓝图收回：舰船和装备按基准价 × 50% 补偿（F06），
   * 舰上的通用装备和货物退回该舰所在空间站的机库（2.3、《经济与产业设计》4.8）。订单、合同托管中的物品不在此列。
   */
  private async leaveFaction(q: Queryable, fx: Effects, charId: number, from: FactionKey, now: number): Promise<{ reclaimed: number; compensation: number }> {
    await ensureRankRecord(q, charId, from, now);
    await updateRankRecord(q, charId, from, { frozen: true, bpo_rank: 0 }, now);
    const cur = (await standingValue(q, charId, STANDING_FACTION, from, true)) ?? 0;
    await setStanding(q, charId, STANDING_FACTION, from, clampFactionStanding(this.cfg, cur - this.cfg.factionStanding.leavePenalty), now);

    const items = this.game.pack.items;
    const exclusive = (k: string) => items[k]?.faction === from;
    const valueOf = (k: string, qty: number) => (items[k]?.category === 'blueprint' ? 0 : reclaimCompensation(items[k]?.basePrice ?? 0, qty));
    let compensation = 0;
    let reclaimed = 0;
    let insuranceRefund = 0;
    const shipTypes = Object.values(this.game.pack.ships)
      .filter((s) => s.faction === from)
      .map((s) => s.key);
    for (const ship of await shipsOfTypes(q, charId, shipTypes)) {
      if (ship.pilot_character_id != null || ship.station_id == null) continue;
      const hangar = { kind: 'hangar' as const, stationId: ship.station_id };
      for (const it of await itemsInShip(q, ship.id)) {
        const fromKey = locKey(it.location_type, it.location_id);
        if (exclusive(it.type_key)) {
          await this.game.assets.takeFrom(q, it, it.quantity, ITEM_CODE_RECLAIM, `faction:${from}`);
          compensation += valueOf(it.type_key, it.quantity);
          reclaimed += it.quantity;
        } else {
          await this.game.assets.takeFrom(q, it, it.quantity, 'MOVE', locKey('hangar', ship.station_id));
          await this.game.assets.putInto(q, charId, { type_key: it.type_key, packaged: it.packaged, bound: it.bound }, it.quantity, hangar, 'MOVE', fromKey);
        }
      }
      insuranceRefund += (await insuranceOf(this.game).refundRecall(q, ship, now))?.amount ?? 0;
      await deleteShipWithFitting(q, ship.id);
      compensation += valueOf(ship.type_key, 1);
      reclaimed += 1;
    }
    const keys = Object.keys(items).filter(exclusive);
    for (const it of await ownedItemsOfTypes(q, charId, keys, ['hangar', 'cargo', 'oreHold', 'fitted'])) {
      if (it.location_type === 'fitted') await deleteFittingOfItem(q, it.id);
      await this.game.assets.takeFrom(q, it, it.quantity, ITEM_CODE_RECLAIM, `faction:${from}`);
      compensation += valueOf(it.type_key, it.quantity);
      reclaimed += it.quantity;
    }
    if (compensation > 0) await addBalance(q, 'character', charId, compensation, RECLAIM_COIN_CODE, { type: 'factionLeave', id: charId }, now);
    if (reclaimed) fx.push(charId, 'inventory', 'ships', 'fittings', 'wallet');
    return { reclaimed, compensation: compensation + insuranceRefund };
  }

  /** 退籍成为自由人（停靠时；30 天冷却） */
  async leave(charId: number): Promise<Fail | FactionView> {
    return this.op(charId, async (q, fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      if (!row.loyalty) bail('INVALID_INPUT', { reason: 'freeman' });
      await this.checkCanChange(q, charId, row, now);
      const from = row.loyalty!;
      const r = await this.leaveFaction(q, fx, charId, from, now);
      await setLoyalty(q, charId, null, now);
      row.loyalty = null;
      row.loyalty_changed_at = now;
      fx.push(charId, 'faction');
      fx.note(charId, 'important', `已退籍，成为自由人。${this.cfg.rejoinCooldownDays} 天内不能重新效忠${r.reclaimed ? `；专属舰船和装备已收回，补偿 ${r.compensation} 币` : ''}`);
      fx.after(() => void this.game.events.emit('loyaltyChanged', { charId, from, to: null }));
      return this.buildView(q, charId, row, now);
    });
  }

  /**
   * 转投或重新效忠（停靠时；30 天冷却）：原势力按 leaveFaction 处理；新势力有冻结记录则解冻——累计贡献全部恢复
   * （被剥夺的只恢复 50%），可用贡献从 0 开始（流水 restore），按恢复后的累计贡献重算爵位并重新发放蓝图（提交后结算）。
   */
  async join(charId: number, faction: unknown): Promise<Fail | FactionView> {
    if (typeof faction !== 'string' || !FACTIONS.includes(faction as FactionKey)) return { code: 'INVALID_INPUT', params: { field: 'faction' } };
    const to = faction as FactionKey;
    return this.op(charId, async (q, fx, now) => {
      const row = await this.ensureInit(q, charId, now);
      if (row.loyalty === to) bail('INVALID_INPUT', { reason: 'alreadyLoyal' });
      await this.checkCanChange(q, charId, row, now);
      const from = row.loyalty;
      if (from) await this.leaveFaction(q, fx, charId, from, now);
      await setLoyalty(q, charId, to, now);
      row.loyalty = to;
      row.loyalty_changed_at = now;
      await ensureRankRecord(q, charId, to, now);
      await ensureContributionAccount(q, CHAR_OWNER, charId, to, now);
      const rr = (await rankRecord(q, charId, to, true))!;
      const acc = (await contributionAccount(q, CHAR_OWNER, charId, to))!;
      if (rr.frozen || acc.available > 0) {
        const keep = rr.stripped ? Math.floor(acc.cumulative * this.cfg.strippedRestoreRatio) : acc.cumulative;
        const r = await addContribution(q, {
          ownerType: CHAR_OWNER,
          ownerId: charId,
          faction: to,
          deltaCumulative: keep - acc.cumulative,
          deltaAvailable: -acc.available,
          source: 'restore',
          ref: { type: 'factionJoin', id: charId },
          at: now,
        });
        if (r) this.note(charId, r.ledgerId);
      }
      const after = (await contributionAccount(q, CHAR_OWNER, charId, to))!;
      const rank = rankForCumulative(this.cfg.rankThresholds, after.cumulative);
      await updateRankRecord(q, charId, to, { frozen: false, stripped: false, rank, bpo_rank: 0 }, now);
      // 效忠期间对本势力的声望不低于 0（5.9）
      const st = (await standingValue(q, charId, STANDING_FACTION, to, true)) ?? 0;
      if (st < 0) await setStanding(q, charId, STANDING_FACTION, to, 0, now);
      this.note(charId);
      fx.push(charId, 'faction');
      fx.note(charId, 'important', from ? `已转投${FACTION_NAME[to]}。${this.cfg.rejoinCooldownDays} 天内不能再次转投` : `已重新效忠${FACTION_NAME[to]}`);
      fx.after(() => void this.game.events.emit('loyaltyChanged', { charId, from, to }));
      return this.buildView(q, charId, row, now);
    });
  }
}
