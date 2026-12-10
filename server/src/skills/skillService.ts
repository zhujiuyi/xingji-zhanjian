import type { FactionKey } from '@xj/shared/config/types';
import {
  checkSkillQueue,
  cumulativePoints,
  DAY_MS,
  idleCapOf,
  newbieBoostUntil,
  purchaseCost,
  skillEffectTable,
  skillEffectValue,
  starterPointsFor,
  starterPoolAllows,
  trainingDayStart,
  trainingWeekStart,
  weeklyEarnCapOf,
} from '@xj/shared/formulas/skills';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import {
  TRAINING_CAP_EXEMPT,
  type SkillQueueEntry,
  type SkillUpdatePayload,
  type SkillsView,
  type TrainingLedgerPage,
  type TrainingPoolView,
  type TrainingPurchaseResult,
  type TrainingSource,
} from '@xj/shared/skills/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { AssetError, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { ItemRow } from '../db/rows';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { KeyedQueue } from '../util/keyedQueue';
import {
  activeTotals,
  bodyImplants,
  charInfo,
  consumeOne,
  deleteImplants,
  dueFinishes,
  earliestCharacterAt,
  insertImplant,
  insertLedger,
  insertPool,
  ledgerPage,
  lockPool,
  lockSkillRows,
  poolOf,
  queueRows,
  rankRecordOf,
  replaceQueue,
  savePool,
  serverStateGet,
  serverStateSet,
  skillRows,
  sourceSumSince,
  upsertSkill,
  weeklyReset,
  type CharInfoRow,
  type ImplantRow,
  type PoolRow,
} from './skillsRepo';
import {
  baseSpeed,
  headRemaining,
  injectIntoHead,
  levelsOf,
  nextFinishAt,
  normalizeHead,
  queueTimeline,
  settle,
  type SkillState,
  type TrainCtx,
  type TrainState,
} from './training';

/** 物品流水代码：注入技能书、安装植入体（M4 任务 5 新增，需补进 economy/ledgerCodes.ts 的物品代码清单） */
export const ITEM_CODE_SKILL_INJECT = 'SKILL_INJECT';
export const ITEM_CODE_IMPLANT = 'IMPLANT';
/** 「神经适配」：植入体档位需求（基础 1、精制 3、卓越 5，2.1） */
export const NEURAL_SKILL = 'neural_adaptation';
/** 学识类植入体的效果 stat（2.1） */
export const TRAINING_SPEED_STAT = 'training.speed';
/** server_state 键：开服时刻（后来者起步点按开服天数算）、上次做每周结算的周起点 */
export const OPENED_AT_KEY = 'server_opened_at';
export const WEEK_SETTLED_KEY = 'training_week_settled';
/** “近期活跃”= 最近 14 天上过线（1.10 低于中位数放宽的统计范围，暂定） */
export const ACTIVE_WINDOW_MS = 14 * DAY_MS;
/** 不能经 grantPoints 发放的来源（由技能模块自己产生） */
const INTERNAL_SOURCES: readonly TrainingSource[] = ['realtime', 'purchase', 'apply', 'idleApply'];

class SkillError extends Error {
  constructor(readonly fail: Fail) {
    super(fail.code);
  }
}
const bail = (code: Fail['code'], params?: Record<string, unknown>): never => {
  throw new SkillError(fail(code, params));
};

/** 一次操作里加载的角色训练状态。 */
interface Work {
  charId: number;
  now: number;
  info: CharInfoRow;
  ctx: TrainCtx;
  st: TrainState;
  pool: PoolRow;
  implants: ImplantRow[];
  /** 加载时的快照（落库时比对） */
  before: { skills: Map<string, SkillState>; queue: string };
}

/** 爵位查询（任务 6 的 FactionApi.rankOf 就绪后用 setRankLookup 替换）：返回角色在 faction 的爵位级。 */
export type RankLookup = (q: Queryable, charId: number, faction: FactionKey) => Promise<number>;

/**
 * 技能服务（M4 任务 5）。每个操作按角色串行、一个事务、先锁 training_pool 行；进来先把现实时间训练结算到现在，
 * 做完操作再结算一次（排上队时自动注入闲置时间点），然后落库、写训练点流水；提交后发 skillTrained 事件和 SkillUpdate 推送。
 */
export class SkillService {
  readonly queue = new KeyedQueue();
  private rankLookup: RankLookup = (q, charId, faction) => rankRecordOf(q, charId, faction);
  /** 开服时刻（开服任务里读出或写入） */
  openedAt: number | null = null;

  constructor(private readonly game: GameServer) {}

  private get t() {
    return this.game.pack.training;
  }

  /**
   * GM / 测试：把技能直接设到指定等级（训练点按 1.2 公式补齐或扣回，写 gm 流水，审计照常平衡）。
   * 不检查前置和爵位；队列里已经达到的项在下次结算时自动跳过。
   */
  async gmSetLevels(charId: number, levels: Record<string, number>): Promise<null | Fail> {
    return this.op(charId, async (_q, w) => {
      const t = this.t;
      for (const [key, level] of Object.entries(levels)) {
        const def = this.game.pack.skills[key];
        if (!def || !Number.isInteger(level) || level < 0 || level > 5) bail('INVALID_INPUT', { field: key });
        const sk = w.st.skills.get(key) ?? { level: 0, points: 0 };
        w.st.skills.set(key, sk);
        const target = level === 0 ? 0 : cumulativePoints(t, def.difficulty, level);
        if (target !== sk.points) w.st.ledger.push({ account: 'skill', delta: target - sk.points, balanceAfter: target, source: 'gm', skillKey: key, countsCap: false, at: w.now });
        sk.points = target;
        sk.level = level;
      }
      return null;
    });
  }

  /** 替换爵位查询（主会话接入任务 6：`setRankLookup((q, c) => factionOf(game).rankOf(c))`）。 */
  setRankLookup(fn: RankLookup): void {
    this.rankLookup = fn;
  }

  // ———————————————— 加载与落库 ————————————————

  private loyaltyOf(info: CharInfoRow): FactionKey | null {
    if (info.loyalty) return info.loyalty as FactionKey;
    // 约定（0013）：loyalty 为空且 loyalty_changed_at 也为空 = 还没初始化的新角色，视为效忠出身势力
    return info.loyalty_changed_at == null ? (info.origin_faction as FactionKey) : null;
  }

  private implantPct(implants: ImplantRow[]): number {
    let pct = 0;
    for (const im of implants) {
      for (const e of this.game.pack.items[im.type_key]?.implant?.effects ?? []) if (e.stat === TRAINING_SPEED_STAT) pct += e.value;
    }
    return pct;
  }

  private defaultPool(charId: number, now: number): PoolRow {
    return {
      character_id: charId,
      reserve_points: 0,
      starter_points: 0,
      idle_points: 0,
      week_start: trainingWeekStart(now),
      week_earned: 0,
      week_purchased: 0,
      catchup: false,
      paused: false,
      settled_at: now,
      starter_granted: false,
      next_finish_at: null,
      last_online_at: null,
      created_at: now,
      updated_at: now,
    };
  }

  /** 周计数跨周重置（懒执行；每周结算也会批量做）。 */
  private rollWeek(pool: PoolRow, now: number): void {
    const ws = trainingWeekStart(now);
    if (pool.week_start < ws) {
      pool.week_start = ws;
      pool.week_earned = 0;
      pool.week_purchased = 0;
    }
  }

  private async load(q: Queryable, charId: number, now: number, lock: boolean): Promise<Work | null> {
    const info = await charInfo(q, charId);
    if (!info) return null;
    let pool: PoolRow | null;
    if (lock) {
      await insertPool(q, charId, trainingWeekStart(now), now);
      pool = await lockPool(q, charId);
    } else pool = await poolOf(q, charId);
    pool = pool ? { ...pool } : this.defaultPool(charId, now);
    this.rollWeek(pool, now);
    const rows = lock ? await lockSkillRows(q, charId) : await skillRows(q, charId);
    const queue = await queueRows(q, charId);
    const implants = await bodyImplants(q, charId);
    const skills = new Map<string, SkillState>(rows.map((r) => [r.skill_key, { level: r.level, points: Number(r.points) }]));
    const st: TrainState = {
      settledAt: Math.min(pool.settled_at, now),
      paused: pool.paused,
      idle: pool.idle_points,
      skills,
      queue: queue.map((r) => ({ skillKey: r.skill_key, targetLevel: r.target_level, startedAt: r.started_at })),
      ledger: [],
      completed: [],
    };
    const ctx: TrainCtx = { t: this.t, skills: this.game.pack.skills, createdAt: info.created_at, implantPct: this.implantPct(implants), loyalty: this.loyaltyOf(info) };
    return {
      charId,
      now,
      info,
      ctx,
      st,
      pool,
      implants,
      before: { skills: new Map([...skills].map(([k, v]) => [k, { ...v }])), queue: JSON.stringify(st.queue) },
    };
  }

  private async persist(q: Queryable, w: Work): Promise<void> {
    const { st, pool, now, charId } = w;
    for (const [k, v] of st.skills) {
      const b = w.before.skills.get(k);
      if (!b || b.level !== v.level || b.points !== v.points) await upsertSkill(q, charId, k, v.level, v.points, now);
    }
    if (JSON.stringify(st.queue) !== w.before.queue) await replaceQueue(q, charId, st.queue);
    pool.idle_points = st.idle;
    pool.paused = st.paused;
    pool.settled_at = st.settledAt;
    pool.next_finish_at = nextFinishAt(w.ctx, st);
    await savePool(q, pool, now);
    await insertLedger(q, charId, st.ledger);
  }

  /**
   * 执行一个技能操作：串行、事务、锁账户、结算 → fn → 结算 → 落库；fn 返回 Fail 或抛 SkillError / AssetError 时整体回滚。
   * 提交后：练完的等级发 skillTrained、在线时推 SkillUpdate；push = 额外通知客户端刷新的数据种类。
   * 加锁顺序：pre（钱包、物品）→ training_pool → character_skill，与其他模块“先锁钱包和物品、最后调 grantPoints”一致，避免死锁。
   */
  private async op<T, P = undefined>(
    charId: number,
    fn: (q: Queryable, w: Work, pre: P) => Promise<T>,
    push: ('skills' | 'wallet' | 'inventory')[] = ['skills'],
    pre?: (q: Queryable) => Promise<P>,
  ): Promise<T | Fail> {
    const res = await this.queue.run(charId, async () => {
      try {
        return await this.game.db.tx(async (q) => {
          const p = pre ? await pre(q) : (undefined as P);
          const now = this.game.now();
          const w = await this.load(q, charId, now, true);
          if (!w) bail('INVALID_INPUT', { reason: 'noCharacter' });
          settle(w!.ctx, w!.st, now);
          const r = await fn(q, w!, p);
          normalizeHead(w!.ctx, w!.st, now);
          settle(w!.ctx, w!.st, now);
          await this.persist(q, w!);
          return { r, w: w! };
        });
      } catch (e) {
        if (e instanceof SkillError || e instanceof AssetError) return { fail: e.fail };
        throw e;
      }
    });
    if ('fail' in res) return res.fail;
    this.afterCommit(res.w, push);
    return res.r;
  }

  /** 在同一事务结清原躯体的训练，并按新植入体状态重算队首进度。 */
  withBodyChange<T, P = undefined>(
    charId: number,
    change: (q: Queryable, now: number, prepared: P) => Promise<T>,
    pre?: (q: Queryable) => Promise<P>,
  ): Promise<T | Fail> {
    return this.op(charId, async (q, w, prepared) => {
      const result = await change(q, w.now, prepared);
      w.implants = await bodyImplants(q, charId);
      w.ctx.implantPct = this.implantPct(w.implants);
      return result;
    }, ['skills'], pre);
  }

  /** 最近一次操作后的技能等级（角色 → 技能 → 等级）；实时模拟这类同步代码读它（例如战术指挥等级） */
  readonly levelCache = new Map<number, Record<string, number>>();
  readonly installedCache = new Map<number, string[]>();

  private cacheFittingContext(w: Work): void {
    this.levelCache.set(w.charId, levelsOf(w.st));
    this.installedCache.set(w.charId, w.implants.map((implant) => implant.type_key));
  }

  /** 恢复座舰时读取实时装配上下文，和角色上线结算独立。 */
  async loadFittingContext(charId: number): Promise<void> {
    if (this.levelCache.has(charId) && this.installedCache.has(charId)) return;
    const w = await this.peek(charId);
    if (w && (!this.levelCache.has(charId) || !this.installedCache.has(charId))) this.cacheFittingContext(w);
  }

  private afterCommit(w: Work, push: ('skills' | 'wallet' | 'inventory')[]): void {
    this.cacheFittingContext(w);
    for (const c of w.st.completed) void this.game.events.emit('skillTrained', { charId: w.charId, skillKey: c.skillKey, level: c.level });
    if (w.st.completed.length || push.length) this.game.sendTo(w.charId, MsgType.SkillUpdate, this.updatePayload(w));
    if (push.length) this.game.push(w.charId, push);
  }

  // ———————————————— 视图 ————————————————

  private poolView(pool: PoolRow, idle: number): TrainingPoolView {
    const t = this.t;
    return {
      reserve: pool.reserve_points,
      reserveCap: t.reserveCap,
      starter: pool.starter_points,
      idle,
      idleCap: idleCapOf(t),
      weekStart: pool.week_start,
      weekEarned: pool.week_earned,
      weekEarnedCap: weeklyEarnCapOf(t, pool.catchup),
      weekPurchased: pool.week_purchased,
      weekPurchaseCap: t.purchase.weeklyCap,
      catchup: pool.catchup,
    };
  }

  private updatePayload(w: Work): SkillUpdatePayload {
    const [h] = queueTimeline(w.ctx, w.st);
    return {
      head: h ? { skillKey: h.skillKey, targetLevel: h.targetLevel, needed: h.needed, done: h.done, finishAt: h.finishAt, startedAt: h.startedAt ?? w.st.settledAt } : null,
      ...(w.st.completed.length ? { completed: w.st.completed.map((c) => ({ skillKey: c.skillKey, level: c.level })) } : {}),
      pool: this.poolView(w.pool, w.st.idle),
      paused: w.st.paused,
    };
  }

  private viewOf(w: Work): SkillsView {
    const until = newbieBoostUntil(this.t, w.info.created_at);
    return {
      skills: [...w.st.skills].map(([key, v]) => ({ key, level: v.level, points: v.points })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      queue: queueTimeline(w.ctx, w.st).map((x) => ({ skillKey: x.skillKey, targetLevel: x.targetLevel, needed: x.needed, done: x.done, finishAt: x.finishAt })),
      paused: w.st.paused,
      pool: this.poolView(w.pool, w.st.idle),
      speedPerHour: baseSpeed(w.ctx),
      newbieBoostUntil: until > w.now ? until : null,
    };
  }

  /** 只读：结算到现在（不落库）后的状态。 */
  private async peek(charId: number, q: Queryable = this.game.db): Promise<Work | null> {
    const now = this.game.now();
    const w = await this.load(q, charId, now, false);
    if (!w) return null;
    settle(w.ctx, w.st, now);
    return w;
  }

  /** SkillsQuery。 */
  async view(charId: number): Promise<SkillsView | Fail> {
    const w = await this.peek(charId);
    return w ? this.viewOf(w) : fail('INVALID_INPUT');
  }

  /** 已完成等级（按现在结算后的状态，不落库）。 */
  async levels(charId: number, q?: Queryable): Promise<Record<string, number>> {
    const w = await this.peek(charId, q);
    if (!w) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of w.st.skills) if (v.level > 0) out[k] = v.level;
    return out;
  }

  async levelOf(charId: number, skillKey: string, q?: Queryable): Promise<number> {
    return (await this.levels(charId, q))[skillKey] ?? 0;
  }

  async effectValue(charId: number, stat: string, when?: string): Promise<number> {
    return skillEffectValue(this.game.pack.skills, await this.levels(charId), stat, when);
  }

  async effectTable(charId: number): Promise<Record<string, number>> {
    return skillEffectTable(this.game.pack.skills, await this.levels(charId));
  }

  /** 给在线角色推一次 SkillUpdate（发训练点的模块在提交后调用）。 */
  async pushUpdate(charId: number): Promise<void> {
    if (!this.game.sessions.has(charId)) return;
    const w = await this.peek(charId);
    if (w) this.game.sendTo(charId, MsgType.SkillUpdate, this.updatePayload(w));
    this.game.push(charId, ['skills']);
  }

  async ledgerPage(charId: number, beforeId: number | null): Promise<TrainingLedgerPage> {
    const LIMIT = 50;
    const rows = await ledgerPage(this.game.db, charId, beforeId, LIMIT + 1);
    return {
      entries: rows.slice(0, LIMIT).map((r) => ({
        id: r.id,
        account: r.account,
        delta: r.delta,
        balanceAfter: r.balance_after,
        source: r.source,
        ...(r.skill_key ? { skillKey: r.skill_key } : {}),
        countsCap: r.counts_cap,
        at: r.at,
      })),
      more: rows.length > LIMIT,
    };
  }

  // ———————————————— 训练点发放（在调用方事务里） ————————————————

  /**
   * 在调用方事务里给储备池（starter 来源进起步池）加训练点并写流水。计周上限的来源按 本周游玩上限、储备池上限、单项每日上限 截断；
   * 不计周上限的来源（教程、成就、导师、第一次完成模板、GM）全额入账，也不受储备池上限截断。返回实际入账点数。
   */
  async grantPoints(q: Queryable, charId: number, amount: number, source: TrainingSource, ref?: { type: string; id: number }): Promise<number> {
    if (INTERNAL_SOURCES.includes(source)) throw new Error(`训练点来源 ${source} 不能经 grantPoints 发放`);
    const n = Math.floor(amount);
    if (!(n > 0)) return 0;
    const now = this.game.now();
    await insertPool(q, charId, trainingWeekStart(now), now);
    const pool = (await lockPool(q, charId))!;
    this.rollWeek(pool, now);
    let credited = n;
    if (source === 'starter') {
      pool.starter_points += n;
      await insertLedger(q, charId, [{ account: 'starter', delta: n, balanceAfter: pool.starter_points, source, countsCap: false, ref, at: now }]);
    } else if (TRAINING_CAP_EXEMPT.includes(source)) {
      pool.reserve_points += n;
      await insertLedger(q, charId, [{ account: 'reserve', delta: n, balanceAfter: pool.reserve_points, source, countsCap: false, ref, at: now }]);
    } else {
      const t = this.t;
      credited = Math.min(n, weeklyEarnCapOf(t, pool.catchup) - pool.week_earned, t.reserveCap - pool.reserve_points);
      const dailyCap = t.sources[source]?.dailyCap;
      if (dailyCap != null) credited = Math.min(credited, dailyCap - (await sourceSumSince(q, charId, source, trainingDayStart(now))));
      if (credited <= 0) return 0;
      pool.reserve_points += credited;
      pool.week_earned += credited;
      await insertLedger(q, charId, [{ account: 'reserve', delta: credited, balanceAfter: pool.reserve_points, source, countsCap: true, ref, at: now }]);
    }
    await savePool(q, pool, now);
    return credited;
  }

  // ———————————————— 新角色起步 ————————————————

  /**
   * 上线时懒初始化（只做一次，按 training_pool.starter_granted）：起步技能（6.1：共有 + 按背景）、推荐队列（跳过已达到的项，
   * 队列里用到的技能免费注入为 0 级）、后来者起步点（开服天数 × 12,000，1.10）。之后每次上线记 last_online_at 并结算。
   */
  ensureStarted(charId: number): Promise<boolean | Fail> {
    return this.op(
      charId,
      async (_q, w) => {
        w.pool.last_online_at = w.now;
        if (w.pool.starter_granted) return false;
        this.grantStarter(w);
        return true;
      },
      [],
    );
  }

  private grantStarter(w: Work): void {
    const t = this.t;
    const { st, now } = w;
    const want = new Map<string, number>();
    for (const x of [...t.starterSkills.common, ...(t.starterSkills.byBackground[w.info.background] ?? [])]) {
      want.set(x.skill, Math.max(want.get(x.skill) ?? 0, x.level));
    }
    for (const [key, level] of want) {
      const def = this.game.pack.skills[key];
      if (!def) {
        this.game.log(`起步技能 ${key} 不在技能表里，跳过`);
        continue;
      }
      const sk = st.skills.get(key) ?? { level: 0, points: 0 };
      st.skills.set(key, sk);
      if (sk.level >= level) continue;
      const target = cumulativePoints(t, def.difficulty, level);
      if (target > sk.points) {
        st.ledger.push({ account: 'skill', delta: target - sk.points, balanceAfter: target, source: 'starter', skillKey: key, countsCap: false, at: now });
        sk.points = target;
      }
      sk.level = level;
    }
    for (const item of t.starterQueue ?? []) {
      const entry: SkillQueueEntry = { skillKey: item.skill, targetLevel: item.level };
      const lv = levelsOf(st);
      if (!(item.skill in lv)) lv[item.skill] = 0;
      const queued = st.queue.map((e) => ({ skillKey: e.skillKey, targetLevel: e.targetLevel }));
      const reached = Math.max(lv[item.skill], ...queued.filter((e) => e.skillKey === item.skill).map((e) => e.targetLevel));
      if (reached >= item.level) continue;
      if (checkSkillQueue(this.game.pack.skills, lv, [...queued, entry], { max: t.queueMax, loyalty: w.ctx.loyalty })) continue;
      if (!st.skills.has(item.skill)) st.skills.set(item.skill, { level: 0, points: 0 });
      st.queue.push({ ...entry, startedAt: null });
    }
    const opened = this.openedAt ?? w.info.created_at;
    // 开服天数按角色创建时刻算（取不晚于现在：character.created_at 是真实时间，测试时钟可能更早）
    const pts = starterPointsFor(t, Math.floor((Math.min(w.info.created_at, now) - opened) / DAY_MS));
    if (pts > 0) {
      w.pool.starter_points += pts;
      st.ledger.push({ account: 'starter', delta: pts, balanceAfter: w.pool.starter_points, source: 'starter', countsCap: false, at: now });
    }
    w.pool.starter_granted = true;
    st.settledAt = now;
  }

  // ———————————————— 玩家操作 ————————————————

  /** SkillInject：注入背包或机库里的一本技能书（需停靠；路线技能要效忠该势力且爵位够）。 */
  inject(charId: number, itemId: number): Promise<{ skillKey: string } | Fail> {
    return this.op<{ skillKey: string }, ItemRow>(
      charId,
      async (q, w, it) => {
        const book = this.game.pack.skillBooks[it.type_key];
        if (!book || this.game.pack.items[it.type_key]?.category !== 'skillbook') bail('INVALID_INPUT', { reason: 'notSkillbook' });
        const def = this.game.pack.skills[book!.skill];
        if (!def) bail('INVALID_INPUT', { reason: 'unknownSkill' });
        if (w.st.skills.has(def!.key)) bail('INVALID_INPUT', { reason: 'alreadyKnown', skill: def!.key });
        if (def!.faction) {
          if (w.ctx.loyalty !== def!.faction) bail('NO_PERMISSION', { reason: 'faction', faction: def!.faction });
          const need = def!.minRank ?? 0;
          if ((await this.rankLookup(q, charId, def!.faction!)) < need) bail('RANK_REQUIRED', { rank: need });
        }
        await consumeOne(q, it, ITEM_CODE_SKILL_INJECT, `skill:${def!.key}`, w.now);
        w.st.skills.set(def!.key, { level: 0, points: 0 });
        return { skillKey: def!.key };
      },
      ['skills', 'inventory'],
      (q) => this.lockDockedItem(q, charId, itemId),
    );
  }

  /** SkillQueueEdit：整表替换队列（1.6 前置检查、50 项上限、逐级排）。 */
  editQueue(charId: number, entries: SkillQueueEntry[]): Promise<null | Fail> {
    return this.op(charId, async (_q, w) => {
      const problem = checkSkillQueue(this.game.pack.skills, levelsOf(w.st), entries, { max: this.t.queueMax, loyalty: w.ctx.loyalty });
      if (problem) bail(problem.reason === 'prerequisite' ? 'SKILL_REQUIRED' : 'INVALID_INPUT', { ...problem });
      const old = w.st.queue[0];
      w.st.queue = entries.map((e, i) => ({
        skillKey: e.skillKey,
        targetLevel: e.targetLevel,
        startedAt: i === 0 && old && old.skillKey === e.skillKey && old.targetLevel === e.targetLevel ? old.startedAt : null,
      }));
      normalizeHead(w.ctx, w.st, w.now);
      return null;
    });
  }

  /** SkillQueuePause：暂停 / 继续（暂停时队首进度保留）。 */
  pause(charId: number, paused: boolean): Promise<null | Fail> {
    return this.op(charId, async (_q, w) => {
      w.st.paused = paused;
      if (paused) for (const e of w.st.queue) e.startedAt = null;
      else w.st.settledAt = w.now;
      normalizeHead(w.ctx, w.st, w.now);
      return null;
    });
  }

  /** TrainingPointsApply：从储备池或起步池注入队首（一次最多到本级完成，剩余留在池里）。 */
  apply(charId: number, from: 'reserve' | 'starter', amount: number): Promise<{ applied: number } | Fail> {
    return this.op(charId, async (_q, w) => {
      const h = w.st.queue[0];
      if (!h) bail('INVALID_INPUT', { reason: 'emptyQueue' });
      if (from === 'starter') {
        const d = this.game.pack.skills[h!.skillKey]?.difficulty ?? 99;
        if (!starterPoolAllows(this.t, d, h!.targetLevel)) bail('INVALID_INPUT', { reason: 'starterLimit' });
      }
      const field = from === 'reserve' ? 'reserve_points' : 'starter_points';
      const avail = w.pool[field];
      const used = injectIntoHead(w.ctx, w.st, Math.min(Math.floor(amount), avail), 'apply', w.now);
      if (used <= 0) bail('INVALID_INPUT', { reason: avail <= 0 ? 'poolEmpty' : 'nothingToApply' });
      w.pool[field] -= used;
      w.st.ledger.push({ account: from, delta: -used, balanceAfter: w.pool[field], source: 'apply', countsCap: false, at: w.now });
      return { applied: used };
    });
  }

  /** TrainingPurchase：游戏币速训（S06），买到的点直接注入队首（最多到本级完成；周上限 5 万，阶梯价）。 */
  purchase(charId: number, points: number): Promise<TrainingPurchaseResult | Fail> {
    return this.op(
      charId,
      async (q, w) => {
        if (!w.st.queue.length) bail('INVALID_INPUT', { reason: 'emptyQueue' });
        const left = this.t.purchase.weeklyCap - w.pool.week_purchased;
        if (left <= 0) bail('INVALID_INPUT', { reason: 'weeklyCap' });
        const n = Math.min(Math.floor(points), left, headRemaining(w.ctx, w.st));
        if (!(n > 0)) bail('INVALID_INPUT', { reason: 'points' });
        const cost = purchaseCost(this.t, w.pool.week_purchased, n, w.pool.catchup);
        const bal = await addBalance(q, 'character', charId, -cost, 'S06', undefined, w.now);
        if (bal == null) bail('NOT_ENOUGH_MONEY', { cost });
        injectIntoHead(w.ctx, w.st, n, 'purchase', w.now);
        w.pool.week_purchased += n;
        return { points: n, cost };
      },
      ['skills', 'wallet'],
      (q) => lockWallets(q, [{ ownerType: 'character', ownerId: charId }]),
    );
  }

  /** SkillBookBuy：在停靠空间站的 NPC 商店买技能书（S05）。势力商店的（贡献价）不在这里卖。不碰训练状态，不锁训练点账户。 */
  async buyBook(charId: number, skillKey: string, quantity = 1): Promise<{ itemId: number; cost: number } | Fail> {
    const book = Object.values(this.game.pack.skillBooks).find((b) => b.skill === skillKey);
    if (!book) return fail('INVALID_INPUT', { reason: 'unknownSkill' });
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) return fail('INVALID_INPUT', { field: 'quantity' });
    if (book.currency !== 'coins' || book.sale === 'factionShop') return fail('INVALID_INPUT', { reason: 'factionShop' });
    const res = await this.queue.run(charId, async () => {
      try {
        return await this.game.db.tx(async (q) => {
          const now = this.game.now();
          await lockWallets(q, [{ ownerType: 'character', ownerId: charId }]);
          const pos = await whereIs(q, charId);
          if (pos.docked == null) bail('NOT_DOCKED');
          const zone = this.zoneOfStation(pos.docked!);
          if (book.sale === 'coreAndWanxiang' && zone !== 'core' && zone !== 'wanxiang') bail('INVALID_INPUT', { reason: 'notSoldHere', sale: book.sale });
          if (book.sale === 'factionShopOrWanxiang' && zone !== 'wanxiang') bail('INVALID_INPUT', { reason: 'notSoldHere', sale: book.sale });
          if (book.minRank) {
            const info = await charInfo(q, charId);
            const loyalty = info ? this.loyaltyOf(info) : null;
            const rank = loyalty ? await this.rankLookup(q, charId, loyalty) : 0;
            if (rank < book.minRank) bail('RANK_REQUIRED', { rank: book.minRank });
          }
          const cost = book.price * quantity;
          const bal = await addBalance(q, 'character', charId, -cost, 'S05', undefined, now);
          if (bal == null) bail('NOT_ENOUGH_MONEY', { cost });
          const itemId = await this.game.assets.putInto(q, charId, { type_key: book.key, packaged: false, bound: false }, quantity, { kind: 'hangar', stationId: pos.docked! }, 'CREATE', null);
          return { itemId, cost };
        });
      } catch (e) {
        if (e instanceof SkillError || e instanceof AssetError) return e.fail;
        throw e;
      }
    });
    if (!('code' in res)) this.game.push(charId, ['wallet', 'inventory']);
    return res;
  }

  /** 停靠时锁住自己的一件物品（本站机库或停在本站的自有舰船货舱）。 */
  private async lockDockedItem(q: Queryable, charId: number, itemId: number) {
    const pos = await whereIs(q, charId);
    if (pos.docked == null) bail('NOT_DOCKED');
    return this.game.assets.lockOwnItem(q, charId, pos.docked!, itemId);
  }

  private zoneOfStation(stationId: number): string | null {
    const st = this.game.map.stations[stationId];
    const sys = st ? this.game.map.systems[st.systemId] : null;
    return sys ? (this.game.map.regions[sys.regionId]?.zone ?? null) : null;
  }

  // ———————————————— 植入体（M4 只做学识类效果和死亡丢失） ————————————————

  /** ImplantInstall：在空间站安装植入体（需神经适配等级、势力套装限效忠者）；槽位已有的被替换并销毁（拆下即销毁，2.1）。 */
  installImplant(charId: number, itemId: number): Promise<{ slot: number; replaced: string | null } | Fail> {
    return this.op<{ slot: number; replaced: string | null }, ItemRow>(
      charId,
      async (q, w, it) => {
        const type = this.game.pack.items[it.type_key];
        const spec = type?.implant;
        if (!spec || type.category !== 'implant') bail('INVALID_INPUT', { reason: 'notImplant' });
        const neural = w.st.skills.get(NEURAL_SKILL)?.level ?? 0;
        if (neural < spec!.neuralLevel) bail('SKILL_REQUIRED', { skill: NEURAL_SKILL, level: spec!.neuralLevel });
        if (type!.faction && type!.faction !== w.ctx.loyalty) bail('NO_PERMISSION', { reason: 'faction', faction: type!.faction });
        const old = w.implants.find((x) => x.slot === spec!.slot);
        if (old) await deleteImplants(q, [old.id]);
        await consumeOne(q, it, ITEM_CODE_IMPLANT, `implant:${charId}`, w.now);
        const bound = it.bound || !spec!.lostOnDeath;
        const id = await insertImplant(q, charId, spec!.slot, it.type_key, bound, w.now);
        w.implants = [...w.implants.filter((x) => x !== old), { id, character_id: charId, clone_id: null, slot: spec!.slot, type_key: it.type_key, bound, installed_at: w.now }];
        // 已按旧速度结算到现在，之后按新速度
        w.ctx.implantPct = this.implantPct(w.implants);
        return { slot: spec!.slot, replaced: old?.type_key ?? null };
      },
      ['skills', 'inventory'],
      (q) => this.lockDockedItem(q, charId, itemId),
    );
  }

  /** 当前躯体上的植入体（type key 按槽位）。 */
  async implantsOf(charId: number): Promise<{ slot: number; typeKey: string; bound: boolean }[]> {
    return (await bodyImplants(this.game.db, charId)).map((r) => ({ slot: r.slot, typeKey: r.type_key, bound: r.bound }));
  }

  /**
   * 逃生舱被毁时的植入体丢失（2.3）：高安（新手星系、核心区、万象港）全部保留；其余全部销毁（新手套件 / 不会丢失的除外），
   * 每件按 dropChance 完整掉进残骸。返回销毁和掉落的 type key（掉落物由调用方放进残骸）。
   */
  implantDeathLoss(charId: number, systemId: number, rng: () => number = Math.random): Promise<{ destroyed: string[]; dropped: string[] } | Fail> {
    return this.op(charId, async (q, w) => {
      const band = this.game.map.systems[systemId]?.band ?? 'null';
      if (band === 'high') return { destroyed: [], dropped: [] };
      const lose = w.implants.filter((im) => !im.bound && (this.game.pack.items[im.type_key]?.implant?.lostOnDeath ?? true));
      await deleteImplants(
        q,
        lose.map((x) => x.id),
      );
      const dropped = lose.filter((im) => rng() < (this.game.pack.items[im.type_key]?.implant?.dropChance ?? 0)).map((x) => x.type_key);
      w.implants = w.implants.filter((x) => !lose.includes(x));
      w.ctx.implantPct = this.implantPct(w.implants);
      return { destroyed: lose.map((x) => x.type_key), dropped };
    });
  }

  // ———————————————— 定时任务 ————————————————

  /** 结算所有到了预计完成时刻的角色（练完一级推 SkillUpdate、发 skillTrained）。返回结算的角色数。 */
  async settleDue(now: number): Promise<number> {
    const ids = await dueFinishes(this.game.db, now);
    for (const id of ids) {
      const r = await this.op(id, async () => null, []);
      if (r && typeof r === 'object' && 'code' in r) this.game.log(`技能结算失败（角色 ${id}）：${r.code}`);
    }
    return ids.length;
  }

  /** 结算一个角色（重启后、测试用）。 */
  settleOne(charId: number): Promise<null | Fail> {
    return this.op(charId, async () => null, []);
  }

  /**
   * 每周结算（1.7 周重置、1.10 低于中位数放宽）：本周还没做过就做一次——近期活跃角色总训练点低于中位数 × medianRatio 的，
   * 本周游玩上限 ×1.5、速训单价 ×0.5；全部角色的周计数清零。返回放宽名单；已做过返回 null。
   */
  async weeklySettleIfDue(now: number): Promise<number[] | null> {
    const ws = trainingWeekStart(now);
    return this.game.db.tx(async (q) => {
      const last = await serverStateGet(q, WEEK_SETTLED_KEY);
      if (last != null && last >= ws) return null;
      const totals = await activeTotals(q, now - ACTIVE_WINDOW_MS);
      const sorted = totals.map((x) => x.total).sort((a, b) => a - b);
      let ids: number[] = [];
      if (sorted.length) {
        const m = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
        const line = m * this.t.catchup.medianRatio;
        ids = totals.filter((x) => x.total < line).map((x) => x.character_id);
      }
      await weeklyReset(q, ws, ids, now);
      await serverStateSet(q, WEEK_SETTLED_KEY, ws);
      return ids;
    });
  }

  /** 开服：记下开服时刻（只第一次写；已有角色时取最早的角色创建时刻）。 */
  async bootOpenedAt(now: number): Promise<void> {
    let at = await serverStateGet(this.game.db, OPENED_AT_KEY);
    if (at == null) {
      at = (await earliestCharacterAt(this.game.db)) ?? now;
      await serverStateSet(this.game.db, OPENED_AT_KEY, at, true);
    }
    this.openedAt = at;
  }
}

