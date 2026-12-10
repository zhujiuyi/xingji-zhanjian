import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { nationUpkeepPerDay } from '@xj/shared/formulas/nation';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import {
  canSpendNationPool,
  isPlayerFactionKey,
  playerFactionIdOf,
  playerFactionKey,
  type NationChange,
  type NationPost,
  type NationTreasuryLogKind,
  type NationView,
  type PlayerFactionActionRequest,
  type PlayerFactionSummary,
  type NationUpdatePayload,
} from '@xj/shared/nation/types';
import type { RankLevel } from '@xj/shared/faction/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { AssetError, bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import { corpById, memberOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addBalance, balanceOf, lockWallets } from '../db/repos/walletRepo';
import { addContribution, contributionAccount, rankRecord } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { playerStationsOf } from '../universe/playerStations';
import { warOf } from '../war/index';
import { territoryOf, type FiefChange } from '../territory/index';
import { quotasOf } from './fiefRepo';
import * as FR from './foundingRepo';
import * as R from './nationServiceRepo';
import { FACTION_HANGAR, FACTION_OWNER, insertTreasuryLog } from './treasuryRepo';
import type { M6Events } from '../services';
import type { FoundingService } from './founding';
import type { OrgService } from './org';
import type { TreasuryService } from './treasury';
import type { NationFiefs } from './fief';
import type { NationLoan } from './loan';
import type { NationQuota } from './quota';
import type { NationUpkeep } from './upkeep';

/** 流亡军团（势力瓦解、附庸退出后不效忠任何势力）的 corp.faction_key（6.6；不是势力键，没有角色效忠它） */
export const EXILE_FACTION_KEY = 'exile';
/** 金库钱包所有者类型（0025 约定，division 1） */
export const TREASURY_OWNER = 'playerFaction';
/** 公共贡献库的贡献账户所有者类型（0025 约定） */
export const POOL_OWNER = 'factionPool';

/** 带地叛乱开战的请求（默认挂接记录后调 warOf(game).startRebellionWar） */
export interface RebellionWarRequest {
  factionId: number;
  key: `pf:${number}`;
  origin: FactionKey;
  corpId: number;
  planetId: number;
  at: number;
}

/** 带地叛乱警报（部署开始，提交后） */
export interface RebellionAlert {
  corpId: number;
  planetId: number;
  origin: FactionKey;
  structureId: number;
  endsAt: number | null;
}

/** 无主星球原住守卫的状态：已清除且在 7 天窗口内 / 守卫在 / 窗口已过（守卫刷回） */
export type GuardState = 'cleared' | 'present' | 'expired';

/** 分封、收回、贡赋费率请求（PlayerFactionAction 502 里交给任务 6 的部分） */
export type FiefActionRequest = Extract<PlayerFactionActionRequest, { action: 'enfeoff' | 'revoke' | 'tributeRate' }>;

/**
 * 可替换的挂接（主会话 / 并行任务接上自己的实现；默认实现见 defaultHooks）。
 * 带 q 的在调用方事务里调用；返回的函数在提交后执行（发事件、推送）。
 */
export interface NationHooks {
  /** 带地叛乱：立即与原势力进入交战（不要准备金和准备期，工程决定 4）。在建国完成事务里调用（默认接 warOf(game).startRebellionWar） */
  startRebellionWar(q: Queryable, req: RebellionWarRequest): Promise<(() => void) | void>;
  /** 带地叛乱警报：通知原势力，并把该星球“防守增援”紧迫度拉满（任务 18 战略 AI 接）。提交后调用 */
  rebellionAlert(a: RebellionAlert): void;
  /** 无主星球原住守卫的状态（任务 7 替换；默认读 planet_defense.guards_cleared_at / guards_respawn_at 与 siege.guards.windowDays） */
  guardState(q: Queryable, planetId: number, now: number): Promise<GuardState>;
  /** 分封、收回、贡赋费率（任务 6 替换；默认“后续版本”）。领袖身份与核心被毁限制已由调用方检查 */
  fiefAction(charId: number, req: FiefActionRequest): Promise<Fail | unknown>;
  /** 势力瓦解 / 解散（事务内）：任务 6 补配额、借用、维持费欠款等清理。默认收回本势力名下全部已封出的封地 */
  onNationEnd(q: Queryable, factionId: number, key: `pf:${number}`, reason: 'collapsed' | 'dissolved'): Promise<(() => void) | void>;
  /** 附庸军团退出 / 被开除（事务内）：任务 6 把受封的封地归还势力直辖。默认收回该军团在本势力名下的封地 */
  onVassalLeave(q: Queryable, factionId: number, key: `pf:${number}`, corpId: number): Promise<(() => void) | void>;
  /** 势力窗口概况的补充字段（任务 6：军饷、兵力上限与已用、配额等）；默认只给维持费预估 */
  viewExtras(q: Queryable, factionId: number): Promise<Partial<NationView>>;
}

/** 玩家势力成员的上下文（我在本势力的身份） */
export interface NationMemberCtx {
  faction: R.PlayerFactionRow;
  key: `pf:${number}`;
  charId: number;
  rank: number;
  leader: boolean;
  corpId: number | null;
  posts: NationPost[];
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export { isInt };

/**
 * 玩家势力服务的公共部分（M6 任务 5）：势力缓存（行数少，提交后 reload）、成员上下文、按角色串行的事务操作、金库与公共贡献库记账、
 * 势力窗口概况、NationUpdate 推送、可替换挂接。建国（founding.ts）、组织（org.ts）、金库与仓库（treasury.ts）挂在它上面。
 */
export class NationService {
  /** 势力编号 → 行（全部状态） */
  readonly cache = new Map<number, R.PlayerFactionRow>();
  readonly hooks: NationHooks;
  /** 默认挂接记下的带地叛乱开战请求（核对用；测试断言） */
  readonly rebellionWars: RebellionWarRequest[] = [];
  /** 默认挂接记下的带地叛乱警报（任务 18 接上之前用来核对） */
  readonly rebellionAlerts: RebellionAlert[] = [];
  founding!: FoundingService;
  org!: OrgService;
  treasury!: TreasuryService;
  // —— 任务 6 ——
  fiefs!: NationFiefs;
  upkeep!: NationUpkeep;
  quota!: NationQuota;
  loan!: NationLoan;
  private readonly running = new Set<Promise<unknown>>();

  constructor(readonly game: GameServer) {
    this.hooks = defaultHooks(this);
  }

  get cfg() {
    return this.game.pack.nation;
  }

  // ———————————————— 缓存与同步查询 ————————————————

  async reload(q: Queryable = this.game.db): Promise<void> {
    const rows = await R.allFactions(q);
    this.cache.clear();
    for (const r of rows) this.cache.set(r.id, r);
  }

  byId(id: number): R.PlayerFactionRow | null {
    return this.cache.get(id) ?? null;
  }

  byKey(key: string | null | undefined): R.PlayerFactionRow | null {
    const id = playerFactionIdOf(key);
    return id == null ? null : this.byId(id);
  }

  activeFactions(): R.PlayerFactionRow[] {
    return [...this.cache.values()].filter((f) => f.status === 'active');
  }

  /** 势力核心完好（没被毁）；核心被毁时不能宣战、不能新分封、不能建造超级旗舰（6.6） */
  coreIntact(id: number): boolean {
    const f = this.byId(id);
    return !!f && f.status === 'active' && f.core_structure_id != null && f.core_destroyed_at == null;
  }

  /** 超级船坞在线（超级旗舰建造的前提之一） */
  superShipyardOnline(id: number): boolean {
    const f = this.byId(id);
    return this.coreIntact(id) && f!.super_shipyard_state === 'online';
  }

  /** 势力仓库所在空间站（势力核心空间站；没有核心为 null） */
  warehouseStationOf(f: R.PlayerFactionRow): number | null {
    return f.core_structure_id != null ? playerStationIdOf(f.core_structure_id) : null;
  }

  // ———————————————— 成员上下文 ————————————————

  /** 角色在玩家势力里的身份（效忠的是正常状态的玩家势力才有） */
  async memberCtx(q: Queryable, charId: number): Promise<NationMemberCtx | null> {
    const loyalty = await R.loyaltyColumn(q, charId);
    const id = playerFactionIdOf(loyalty);
    if (id == null) return null;
    const f = await R.factionById(q, id);
    if (!f || f.status !== 'active') return null;
    const key = playerFactionKey(id);
    const rr = await rankRecord(q, charId, key as FactionKey);
    const posts = (await R.postsOf(q, id)).filter((p) => p.character_id === charId).map((p) => p.post);
    return { faction: f, key, charId, rank: rr?.rank ?? 0, leader: f.leader_id === charId, corpId: await R.corpOfChar(q, charId), posts };
  }

  /** 必须是玩家势力成员 */
  async requireMember(q: Queryable, charId: number): Promise<NationMemberCtx> {
    const c = await this.memberCtx(q, charId);
    if (!c) bail('NO_PERMISSION', { reason: 'notNationMember' });
    return c!;
  }

  /** 必须是领袖（并锁住势力行） */
  async requireLeader(q: Queryable, charId: number): Promise<NationMemberCtx> {
    const c = await this.requireMember(q, charId);
    if (!c.leader) bail('NO_PERMISSION', { reason: 'notLeader' });
    c.faction = (await R.factionById(q, c.faction.id, true))!;
    return c;
  }

  async isLeader(q: Queryable, factionId: number, charId: number): Promise<boolean> {
    return (await R.factionById(q, factionId))?.leader_id === charId;
  }

  async hasPost(q: Queryable, factionId: number, charId: number, post: NationPost): Promise<boolean> {
    return (await R.postOf(q, factionId, charId, post)) != null;
  }

  // ———————————————— 事务操作 ————————————————

  /** 按角色串行 + 一个事务；AssetError 转成失败回应；提交后执行 Effects */
  async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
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

  /** 后台任务登记（idle 等它们） */
  track<T>(p: Promise<T>): Promise<T> {
    const t = this.game.track(p);
    this.running.add(t);
    void t.finally(() => this.running.delete(t)).catch(() => undefined);
    return t;
  }

  /** 等后台任务做完（测试、GM 用） */
  async idle(): Promise<void> {
    // 事件监听在微任务里才开始：先让出一轮，再等登记的后台任务
    for (;;) {
      await new Promise((r) => setImmediate(r));
      if (!this.running.size) break;
      await Promise.allSettled([...this.running]);
    }
    await factionOf(this.game).idle();
  }

  // ———————————————— 金库与公共贡献库 ————————————————

  async treasuryBalance(q: Queryable, factionId: number): Promise<number> {
    return Number(await balanceOf(q, TREASURY_OWNER, factionId));
  }

  /**
   * 改金库余额（事务内，金额整数可正可负，写钱包流水）：维持费 S11、军饷 S09、捐献回收以外的 S/F 代码由调用方给；
   * T 转移请用 transfer（双方同一 ref）。余额不足返回 null 且不改动。
   */
  async addTreasury(q: Queryable, factionId: number, amount: number, code: string, ref?: { type: string; id: number }): Promise<number | null> {
    return addBalance(q, TREASURY_OWNER, factionId, amount, code, ref, this.game.now());
  }

  /**
   * 金库与另一个钱包之间的 T 转移（事务内）：amount > 0 = 对方 → 金库，< 0 = 金库 → 对方。写一行金库流水作为 ref（ref_type treasury）。
   * 先按钱包键升序加锁。任一方余额不足抛 NOT_ENOUGH_MONEY。返回金库流水编号。
   */
  async transfer(
    q: Queryable,
    factionId: number,
    other: { ownerType: string; ownerId: number; division?: number },
    amount: number,
    log: { kind: NationTreasuryLogKind; charId: number | null },
  ): Promise<number> {
    if (!isInt(amount) || amount === 0) throw new Error(`金库转移金额必须是非零整数：${amount}`);
    const now = this.game.now();
    await lockWallets(q, [{ ownerType: TREASURY_OWNER, ownerId: factionId }, other]);
    const id = await insertTreasuryLog(q, { factionId, charId: log.charId, kind: log.kind, amount, at: now });
    const ref = { type: 'treasury', id };
    const from = amount > 0 ? other : { ownerType: TREASURY_OWNER, ownerId: factionId, division: 1 };
    const to = amount > 0 ? { ownerType: TREASURY_OWNER, ownerId: factionId, division: 1 } : other;
    const abs = Math.abs(amount);
    if ((await addBalance(q, from.ownerType, from.ownerId, -abs, 'T', ref, now, from.division ?? 1)) == null) bail('NOT_ENOUGH_MONEY', { need: abs });
    await addBalance(q, to.ownerType, to.ownerId, abs, 'T', ref, now, to.division ?? 1);
    return id;
  }

  /** 公共贡献库可用余额 */
  async poolAvailable(q: Queryable, factionId: number): Promise<number> {
    return (await contributionAccount(q, POOL_OWNER, factionId, playerFactionKey(factionId)))?.available ?? 0;
  }

  /**
   * 改公共贡献库（事务内，写贡献流水，审计核对“余额 = 流水之和”）：入库 delta > 0（累计同步增加），支出 delta < 0（只减可用）。
   * 余额不足返回 false 且不改动。
   */
  async addPool(q: Queryable, factionId: number, delta: number, source: string, ref?: { type: string; id: number }): Promise<boolean> {
    if (!isInt(delta)) throw new Error(`贡献必须是整数：${delta}`);
    if (delta === 0) return true;
    const r = await addContribution(q, {
      ownerType: POOL_OWNER,
      ownerId: factionId,
      faction: playerFactionKey(factionId),
      deltaCumulative: Math.max(0, delta),
      deltaAvailable: delta,
      source,
      ref,
      at: this.game.now(),
    });
    return r != null;
  }

  /** 项目在调用方事务中消耗公共贡献；只写势力支出流水。 */
  async spendProjectPool(q: Queryable, member: NationMemberCtx, points: number, ref: { type: 'replica' | 'fusion' | 'planetDev' | 'superShipyard'; id: number }): Promise<void> {
    if (!canSpendNationPool(member)) bail('NO_PERMISSION', { reason: 'publicContributionPermission' });
    if (!isInt(points) || points <= 0) bail('INVALID_INPUT', { reason: 'publicContributionCost' });
    if (!(await this.addPool(q, member.faction.id, -points, 'factionPool', ref))) {
      bail('NOT_ENOUGH_CONTRIBUTION', { reason: 'publicContributionBalance', need: points, have: await this.poolAvailable(q, member.faction.id) });
    }
  }

  // ———————————————— 推送 ————————————————

  /**
   * 提交后：发 nationChanged，给本势力在线成员（和 extra 角色）推 NationUpdate。
   * extra = 这次效忠变了的角色（建国、加入、退出、瓦解）：同时刷新玩家空间站“同势力”停靠权限的效忠缓存
   * （这些变化不发 loyaltyChanged，免得军团模块把成员踢出军团）。
   */
  push(factionId: number, changed: NationChange[], extra: number[] = []): void {
    const key = playerFactionKey(factionId);
    if (extra.length) {
      try {
        const reg = playerStationsOf(this.game);
        for (const id of extra) void this.track(reg.loadLoyalty(id));
      } catch {
        // 玩家空间站登记表没初始化（单元测试）
      }
    }
    void this.game.events.emit('nationChanged', { factionId, changed, ...(extra.length ? { charIds: extra } : {}) });
    void this.track(
      R.loyalCharIds(this.game.db, key).then((ids) => {
        const payload: NationUpdatePayload = { factionId, changed };
        for (const id of new Set([...ids, ...extra])) this.game.sendTo(id, MsgType.NationUpdate, payload);
      }),
    );
  }

  /** 请通知服务发一条通知（不依赖通知模块，发 notifyEvent 事件） */
  notify(e: M6Events['notifyEvent']): void {
    void this.game.events.emit('notifyEvent', e);
  }

  // ———————————————— 势力窗口 ————————————————

  async summary(q: Queryable, f: R.PlayerFactionRow): Promise<PlayerFactionSummary> {
    const key = playerFactionKey(f.id);
    const names = await R.charNames(q, [f.leader_id]);
    let coreState: PlayerFactionSummary['core']['state'] = null;
    if (f.core_destroyed_at != null) coreState = 'destroyed';
    else if (f.core_structure_id != null) {
      const s = await FR.structureState(q, f.core_structure_id);
      coreState = !s ? 'destroyed' : s.state === 'deploying' ? 'deploying' : 'online';
    }
    return {
      id: f.id,
      key,
      name: f.name,
      leaderId: f.leader_id,
      leaderName: names.get(f.leader_id) ?? '',
      mainCorpId: f.main_corp_id,
      accent: f.settings.accent,
      rankNames: f.rank_names,
      foundedAt: f.founded_at,
      status: f.status,
      foundingKind: f.founding_kind,
      originFaction: (FACTIONS as string[]).includes(f.origin_faction ?? '') ? (f.origin_faction as FactionKey) : null,
      planetCount: (await controlOf(this.game).planetsOfQ(q, key)).length,
      core: { structureId: f.core_structure_id, planetId: f.core_planet_id, state: coreState },
    };
  }

  /** NationQuery（500）：不带 factionId = 自己的势力（含职务、金库等）；带 = 别的玩家势力的公开概况 */
  async view(charId: number, factionId?: number): Promise<Fail | NationView> {
    const q = this.game.db;
    const empty: NationView = { nation: null, me: null, corps: [], posts: [], treasury: null, pool: null, upkeepPerDay: null, wagesPerDay: null, force: null, prices: null };
    const me = await this.memberCtx(q, charId);
    if (factionId != null && (!me || me.faction.id !== factionId)) {
      if (!isInt(factionId)) return { code: 'INVALID_INPUT', params: { field: 'factionId' } };
      const f = await R.factionById(q, factionId);
      if (!f) return { code: 'INVALID_INPUT', params: { field: 'factionId' } };
      return { ...empty, nation: await this.summary(q, f), corps: await this.corpViews(q, f) };
    }
    if (!me) return empty;
    const f = me.faction;
    const posts = await R.postsOf(q, f.id);
    const names = await R.charNames(q, [...posts.map((p) => p.character_id), ...(f.abdicate_to != null ? [f.abdicate_to] : [])]);
    const extras = await this.hooks.viewExtras(q, f.id);
    const settings = f.settings;
    const showAbdicate = f.abdicate_to != null && (f.abdicate_expires_at ?? 0) > this.game.now() && (me.leader || f.abdicate_to === charId);
    const rankName = f.rank_names[me.rank] ?? `第 ${me.rank} 级`;
    const nation = await this.summary(q, f);
    return {
      ...empty,
      nation,
      me: { rank: me.rank as RankLevel, rankName, posts: me.posts, leader: me.leader },
      corps: await this.corpViews(q, f),
      posts: posts.map((p) => ({ charId: p.character_id, name: names.get(p.character_id) ?? '', post: p.post, appointedAt: p.appointed_at, dailyLimit: p.post === 'treasury' ? (p.daily_limit ?? 0) : null })),
      treasury: { balance: await this.treasuryBalance(q, f.id), arrears: f.arrears },
      pool: await this.poolAvailable(q, f.id),
      prices: {
        quotaPerWeek: settings.quotaPerWeek ?? this.cfg.quota.pricePerWeek.default,
        loanPerDay: settings.loanPerDay ?? this.cfg.loan.pricePerDay.default,
        materialDeliveryPayRatio: settings.materialDeliveryPayRatio ?? 0,
      },
      superShipyard: f.super_shipyard_state ? { state: f.super_shipyard_state, endsAt: f.super_shipyard_ends_at } : null,
      superShipyardKit: me.leader && nation.core.state === 'online' && !f.super_shipyard_state ? await this.superShipyardKit(q, f, charId) : null,
      abdicate: showAbdicate ? { toCharId: f.abdicate_to!, toName: names.get(f.abdicate_to!) ?? '', expiresAt: f.abdicate_expires_at! } : null,
      restricted: !this.coreIntact(f.id),
      ...extras,
    };
  }

  private async superShipyardKit(q: Queryable, faction: R.PlayerFactionRow, charId: number): Promise<NationView['superShipyardKit']> {
    const station = this.warehouseStationOf(faction);
    const type = this.game.pack.structureTypes[this.cfg.superShipyardStructureType];
    if (station == null || !type) return null;
    const [kit] = await q.query<{ id: number; owner_type: string }>(`select id, owner_type from item
      where type_key = $1 and location_id = $2 and ((owner_type = $3 and owner_id = $4 and location_type = $5)
        or (owner_type = 'character' and owner_id = $6 and location_type = 'hangar'))
      order by (owner_type = $3) desc, id limit 1`, [type.kitItem, station, FACTION_OWNER, faction.id, FACTION_HANGAR, charId]);
    return kit ? { itemId: Number(kit.id), source: kit.owner_type === FACTION_OWNER ? 'warehouse' : 'hangar' } : null;
  }

  private async corpViews(q: Queryable, f: R.PlayerFactionRow): Promise<NationView['corps']> {
    const key = playerFactionKey(f.id);
    const rows = await R.corpsOfFaction(q, f.id, key);
    const quotas = new Map((await quotasOf(q, f.id)).map((x) => [x.corp_id, x.points]));
    const out: NationView['corps'] = [];
    for (const r of rows) {
      const rr = await rankRecord(q, r.leader_id, key as FactionKey);
      out.push({
        corpId: r.corp_id,
        name: r.name,
        ticker: r.ticker,
        role: r.role,
        leaderId: r.leader_id,
        leaderName: r.leader_name,
        leaderRank: (rr?.rank ?? 0) as RankLevel,
        memberCount: r.member_count,
        joinedAt: r.joined_at,
        quotaPoints: quotas.get(r.corp_id) ?? 0,
      });
    }
    return out;
  }

  /** 军团的势力（玩家势力里的军团返回势力行） */
  async nationOfCorp(q: Queryable, corpId: number): Promise<R.PlayerFactionRow | null> {
    const corp = await corpById(q, corpId);
    if (!corp || !isPlayerFactionKey(corp.faction_key)) return null;
    return R.factionById(q, playerFactionIdOf(corp.faction_key)!);
  }

  /** 角色所在军团（没有为 null） */
  async corpIdOf(q: Queryable, charId: number): Promise<number | null> {
    return (await memberOf(q, charId))?.corp_id ?? null;
  }
}

/** 默认挂接（见 NationHooks） */
function defaultHooks(n: NationService): NationHooks {
  const game = n.game;
  return {
    startRebellionWar: async (q, req) => {
      n.rebellionWars.push(req);
      // 外交与战争模块（任务 9）：同一事务里建战争（不要准备金和准备期），提交后 publish
      const w = await warOf(game).startRebellionWar(q, req.key, req.origin, req.at);
      return () => w.publish();
    },
    rebellionAlert: (a) => {
      n.rebellionAlerts.push(a);
      const p = game.map.planets[a.planetId];
      const sys = p ? game.map.systems[p.systemId] : null;
      n.notify({
        type: 'rebellionAlert',
        recipients: [{ kind: 'polity', key: a.origin }],
        title: '叛乱警报',
        text: `封地星球 ${p?.name ?? a.planetId}（${sys?.name ?? ''}）上开始部署势力核心，部署完成即宣布独立`,
        goto: sys ? `system:${sys.id}` : undefined,
        mergeKey: `rebellion:${a.planetId}`,
        data: { planetId: a.planetId, structureId: a.structureId, corpId: a.corpId, endsAt: a.endsAt },
      });
    },
    guardState: async (q, planetId, now) => {
      const g = await FR.guardTimes(q, planetId);
      if (g.clearedAt == null) return 'present';
      const windowMs = game.pack.siege.guards.windowDays * 86_400_000;
      if (g.respawnAt != null && g.respawnAt <= now) return 'expired';
      if (now - g.clearedAt > windowMs) return 'expired';
      return 'cleared';
    },
    fiefAction: async () => ({ code: 'INVALID_INPUT', params: { reason: 'later' } }) as Fail,
    onNationEnd: async (q, _factionId, key) => {
      const fiefs = territoryOf(game).fiefs;
      const changes: FiefChange[] = [];
      for (const id of await FR.heldFiefIdsOfFaction(q, key)) changes.push(await fiefs.releaseFief(q, id, 'revoked'));
      return () => fiefs.publish(changes);
    },
    onVassalLeave: async (q, _factionId, key, corpId) => {
      const fiefs = territoryOf(game).fiefs;
      const changes: FiefChange[] = [];
      for (const f of await fiefs.fiefsOfHolder(q, { type: 'corp', id: corpId }, true)) {
        if (f.faction_key === (key as string)) changes.push(await fiefs.releaseFief(q, f.id, 'revoked'));
      }
      return () => fiefs.publish(changes);
    },
    viewExtras: async (q, factionId) => ({ upkeepPerDay: nationUpkeepPerDay(n.cfg, (await controlOf(game).planetsOfQ(q, playerFactionKey(factionId))).length) }),
  };
}
