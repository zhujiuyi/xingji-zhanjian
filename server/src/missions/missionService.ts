import type { FactionKey } from '@xj/shared/config/types';
import type { AgentDept } from '@xj/shared/faction/types';
import { LEARNING_EXERCISES, TUTORIAL_EXERCISES, type LearningExercise } from '@xj/shared/missions/learning';
import {
  MISSION_CATEGORY_OF,
  type AgentView,
  type AgentsView,
  type DailyView,
  type GuideCardView,
  type MissionRewards,
  type MissionsView,
  type MissionTemplateKey,
  type MissionLocation,
  type MissionTier,
  type MissionView,
  type WeeklyView,
} from '@xj/shared/missions/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { isNpcFactionKey } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { createItem, lockItems } from '../db/repos/itemRepo';
import { addBalance, balanceOf } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import type { PoliticalWork } from '../governance/politics';
import { skillsOf } from '../skills/index';
import { controlOf } from '../territory/control';
import { isLearningExercise, planExercise } from './exercises';
import { mentoredMissionMultiplier } from './learning';
import { atRookieStep, recordRookieActivity } from './rookieRoutes';
import {
  agentById,
  agentPlayer,
  agentsAt,
  cloneStationOf,
  countActiveAgentTasks,
  firstFlag,
  firstFlagsOf,
  insertAgent,
  insertTask,
  lockAgentTaskSlots,
  openTaskOfAgent,
  periodic,
  savePeriodic,
  taskById,
  tasksExpired,
  tasksOf,
  updateTask,
  upsertAgentPlayer,
  upsertFirstFlag,
  type AgentRow,
  type PeriodicRow,
  type TaskRow,
} from './repo';
import { implOf, type TemplateCreated, type TemplateOutcome } from './templates/index';

const DAY_MS = 86_400_000;
/** 失败、放弃、拒绝（超出免罚次数）扣的部门声望（《NPC 与任务清单》4.1） */
export const FAIL_STANDING = -0.1;
/** 完成一个任务加的部门声望（暂定，M4 工程决定 8） */
export const COMPLETE_STANDING = 0.05;

/** 种子随机数（代理人按空间站编号固定生成） */
function rngOf(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(list: readonly T[], rng: () => number): T => list[Math.floor(rng() * list.length)];
const fill = (text: string, vars: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
/** 一周从周一 00:00 UTC 开始 */
const weekStartOf = (at: number) => {
  const d = Math.floor(at / DAY_MS);
  return (d - ((d + 3) % 7)) * DAY_MS;
};

/**
 * 任务核心（M4 任务 9）：代理人、任务实例、奖励、每日委托、每周军令、首次指引。
 * 所有写操作按角色串行（资产队列）、一个事务；推送在提交后发。模板的具体目标判定由 templates/（任务 12）提供。
 */
export class MissionService {
  constructor(private readonly game: GameServer) {}

  /** 任务结束（完成、失败、放弃、超时）后的回调（任务巡视清理任务地点） */
  onEnded: ((t: TaskRow) => void) | null = null;
  onGovernanceMissionCompleted?: (q: Queryable, task: TaskRow, work: PoliticalWork | undefined, now: number) => Promise<void>;
  /** 新手教程链（index 登记） */
  tutorial: import('./tutorial').Tutorial | null = null;
  /** 故事线（index 登记） */
  story: import('./storyline').Storyline | null = null;
  /** 任务巡视（index 登记，测试直接调 tick） */
  watch: import('./templates/impls').MissionWatch | null = null;

  /** 用模板函数推进一个进行中的任务（部署等），结果走 applyOutcome */
  async runTemplate(charId: number, missionId: number, fn: (q: Queryable, t: TaskRow) => Promise<TemplateOutcome>): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.character_id !== charId || t.status !== 'active') bail('INVALID_INPUT', { field: 'missionId' });
      return this.applyOutcomeIn(q, fx, t!, await fn(q, t!), now);
    });
  }

  private get k() {
    return this.game.pack.missionConstants;
  }

  /** 给 index、故事线用的串行事务入口 */
  runOp<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    return this.op(charId, fn);
  }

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

  // ———————————————— 代理人 ————————————————

  /** 万象港的空间站（中枢站、外关站）：只有万象商会的中立代理人 */
  private isWanxiangStation(stationId: number): boolean {
    const st = this.game.map.stations[stationId];
    return !!st && this.game.pack.stations[st.stationType]?.owner === 'wanxiang';
  }

  /** 空间站所在地的代理人阶（新手星系、首都、核心区、封地区；万象港为中立代理人的阶；无主区没有代理人；星系不归 NPC 势力控制时没有代理人） */
  areaTiers(stationId: number): MissionTier[] {
    if (this.isWanxiangStation(stationId)) return this.game.pack.agentRules.wanxiang.tiers;
    const st = this.game.map.stations[stationId];
    const sys = st ? this.game.map.systems[st.systemId] : null;
    if (!sys?.faction || !controlOf(this.game).npcControllerOfSystem(sys.id)) return [];
    const zone = this.game.map.regions[sys.regionId]?.zone;
    const t = this.game.pack.agentRules.tiersByArea;
    if (sys.isNewbie) return t.newbie;
    if (sys.isCapital) return t.capital;
    if (zone === 'core') return t.core;
    if (zone === 'fief') return t.fief;
    return [];
  }

  /** 第一次有人查询某空间站时按编号固定生成代理人（名字全局唯一） */
  async ensureAgents(q: Queryable, stationId: number): Promise<AgentRow[]> {
    const tiers = this.areaTiers(stationId);
    if (!tiers.length) return [];
    const st = this.game.map.stations[stationId];
    const wanxiang = this.isWanxiangStation(stationId);
    // 代理人属于星系的当前控制者（M6 领土控制层）；易主后原势力的代理人不再出现，新控制者的代理人按需生成
    const faction: FactionKey | 'wanxiang' = wanxiang ? 'wanxiang' : controlOf(this.game).npcControllerOfSystem(st.systemId)!;
    const have = (await agentsAt(q, stationId)).filter((a) => a.faction_key === faction);
    if (have.length) return have;
    const r = this.game.pack.agentRules;
    const rng = rngOf(stationId * 7919 + 17);
    const n = r.perStation.min + Math.floor(rng() * (r.perStation.max - r.perStation.min + 1));
    const used = new Set((await q.query<{ name: string }>(`select name from agent`)).map((x) => x.name));
    const depts = Object.entries(wanxiang ? r.wanxiang.deptWeights : r.deptWeights) as [AgentDept, number][];
    const total = depts.reduce((s, [, w]) => s + w, 0);
    const out: AgentRow[] = [];
    for (let i = 0; i < n; i++) {
      let x = rng() * total;
      const dept = depts.find(([, w]) => (x -= w) < 0)?.[0] ?? depts[0][0];
      const tier = (i === 0 ? tiers[0] : pick(tiers, rng)) as MissionTier;
      let name = '';
      for (let tries = 0; tries < 50 && (!name || used.has(name)); tries++) name = this.agentName(faction, rng);
      if (used.has(name)) name = `${name}·${stationId}${i}`;
      used.add(name);
      out.push(
        await insertAgent(q, { station_id: stationId, faction_key: faction, dept, tier, name,
          intro: pick((faction === 'wanxiang' ? r.wanxiang.intros : r.intros[faction]) ?? [''], rng), story_key: null, created_at: this.game.now() }),
      );
    }
    return out;
  }

  private agentName(faction: FactionKey | 'wanxiang', rng: () => number): string {
    const rules = this.game.pack.agentRules;
    const rule = faction === 'wanxiang' ? rules.wanxiang.names : rules.names[faction];
    const vars: Record<string, string> = {
      title: rule.titles?.length ? pick(rule.titles, rng) : '',
      family: rule.family?.length ? pick(rule.family, rng) : '',
      given: rule.given?.length ? pick(rule.given, rng) : '',
      node: String(1000 + Math.floor(rng() * 9000)),
    };
    for (const [k, list] of Object.entries(rule.extra ?? {})) vars[k] = pick(list, rng);
    return fill(rule.format, vars).trim();
  }

  /** 能接的阶（按爵位，5.4）；自由人为空 */
  private async tiersFor(q: Queryable, charId: number): Promise<{ rank: number; tiers: MissionTier[]; faction: FactionKey | null }> {
    const f = factionOf(this.game);
    const faction = await f.loyaltyOf(charId, q);
    const rank = faction ? await f.rankOf(charId, q) : -1;
    return { rank, faction, tiers: rank >= 0 ? (this.k.tiersByRank[Math.min(rank, this.k.tiersByRank.length - 1)] ?? []) : [] };
  }

  /** 某空间站的代理人，以及给我的任务（没有就生成一份 offered） */
  async agents(charId: number, stationId?: number): Promise<Fail | AgentsView> {
    return this.op(charId, async (q, fx, now) => {
      const sid = stationId ?? (await whereIs(q, charId)).docked;
      if (sid == null) bail('NOT_DOCKED');
      const list = await this.ensureAgents(q, sid!);
      const me = await this.tiersFor(q, charId);
      const active = await countActiveAgentTasks(q, charId, now);
      const agents: AgentView[] = [];
      for (const a of list) {
        const ap = await agentPlayer(q, a.id, charId);
        const cooling = ap?.cooldown_until != null && ap.cooldown_until > now;
        let blocked: string | null = null;
        if (a.faction_key === 'wanxiang') {
          const need = this.wanxiangStandingFor(a.tier as MissionTier);
          if (await factionOf(this.game).factionStandingOf(charId, 'wanxiang', q) < need) blocked = `需要万象商会声望 ${need}`;
        } else if (!me.faction) blocked = '自由人不能接势力任务';
        else if (me.faction !== a.faction_key) blocked = '不是本势力的代理人';
        else if (!me.tiers.includes(a.tier as MissionTier)) blocked = '爵位不够';
        let open = await openTaskOfAgent(q, charId, a.id);
        if (!open && !blocked && !cooling && !a.story_key) open = await this.offer(q, charId, a, now);
        if (open?.status === 'active') blocked = '已经接了这个代理人的任务';
        else if (!blocked && active >= this.k.maxAgentMissions) blocked = `同时最多 ${this.k.maxAgentMissions} 个代理人任务`;
        agents.push({
          id: a.id,
          name: a.name,
          faction: a.faction_key as FactionKey | 'wanxiang',
          dept: a.dept as AgentDept,
          tier: a.tier as MissionTier,
          stationId: a.station_id,
          minRank: a.faction_key === 'wanxiang' ? 0 : this.k.tiersByRank.findIndex((t) => t.includes(a.tier as MissionTier)),
          offer: open && open.status === 'offered' ? this.offerView(open, a) : null,
          cooldownUntil: cooling ? ap!.cooldown_until : null,
          blocked,
        });
      }
      void fx;
      return { stationId: sid!, agents };
    });
  }

  /** 接万象港中立代理人某阶任务需要的万象商会声望（5.9） */
  private wanxiangStandingFor(tier: MissionTier): number {
    return this.game.pack.agentRules.wanxiang.standingByTier[tier - 1] ?? Infinity;
  }

  /** 代理人给某角色生成一份任务（status = offered） */
  private async offer(q: Queryable, charId: number, a: AgentRow, now: number): Promise<TaskRow | null> {
    const rules = this.game.pack.agentRules;
    const templates = a.faction_key === 'wanxiang' ? rules.wanxiang.deptTemplates : rules.deptTemplates;
    const pool = (templates[a.dept as AgentDept] ?? []).filter((t) => {
      const def = this.game.pack.missionTemplates[t];
      return def && !def.later && def.tiers.includes(a.tier as MissionTier);
    });
    if (!pool.length) return null;
    const rng = rngOf(charId * 31 + a.id * 131 + Math.floor(now / 60_000));
    const template = pick(pool, rng);
    return this.createTask(q, { charId, template, tier: a.tier as MissionTier, source: 'agent', agent: a, stationId: a.station_id, rng, now });
  }

  /** 生成一个任务实例（代理人、每日委托共用；故事线在任务 12 复用） */
  async createTask(
    q: Queryable,
    o: {
      charId: number;
      template: MissionTemplateKey;
      tier: MissionTier;
      source: TaskRow['source'];
      agent: AgentRow | null;
      stationId: number;
      rng: () => number;
      now: number;
      faction?: FactionKey;
      story?: { key: string; index: number; params?: Record<string, unknown>; location?: MissionLocation };
      political?: { title: string; work: PoliticalWork };
      exercise?: { key: LearningExercise; task: TemplateCreated; steps: string[] };
      status?: 'offered' | 'active';
    },
  ): Promise<TaskRow> {
    const def = this.game.pack.missionTemplates[o.template];
    const flag = await firstFlag(q, o.charId, o.template);
    // 第一次接到这种模板（4.2）：固定一阶（或能接的最低阶），时限 ×2，失败不罚
    const firstTime = !flag && o.source !== 'story' && o.source !== 'tutorial';
    const tier = firstTime ? (Math.min(o.tier, def.tiers[0]) as MissionTier) : o.tier;
    const systemId = this.game.map.stations[o.stationId].systemId;
    const impl = implOf(o.template);
    const made = o.exercise?.task ?? await impl.create({ game: this.game, q, charId: o.charId, template: o.template, tier, stationId: o.stationId, systemId, rng: o.rng, storyParams: o.story?.params, storyLocation: o.story?.location });
    // 故事线脚本里的波次、目标名覆盖模板默认值
    if (o.story?.params?.waves != null) made.params.waves = o.story.params.waves;
    if (typeof o.story?.params?.targetName === 'string') made.target = o.story.params.targetName;
    if (o.story?.params?.stayS != null) made.params.stayS = o.story.params.stayS;
    const faction = o.faction ?? ((o.agent?.faction_key as FactionKey) || ((await factionOf(this.game).loyaltyOf(o.charId, q)) as FactionKey));
    // 万象港中立任务没有部门声望（只给游戏币、训练点和物品，5.7）
    const dept = faction === ('wanxiang' as string) ? null : ((o.agent?.dept as AgentDept) ?? null);
    const rewards: MissionRewards = o.exercise
      ? { coins: o.template === 'supply' ? this.k.rewards[0].coins : 0, contribution: 0, trainingPoints: 0, items: [], deptStanding: 0, factionStanding: 0 }
      : await this.rewardsFor(q, o.charId, o.template, tier, faction, dept, o.story ? (made.location?.systemId ?? systemId) : systemId);
    const vars = this.textVars(made.target, made.params, made.location, o.agent?.name ?? '');
    const baseTitle = fill(pick(def.titles, o.rng), vars);
    const title = o.exercise ? LEARNING_EXERCISES[o.exercise.key].name : o.political ? `${o.political.title} · ${baseTitle}` : baseTitle;
    const steps = o.exercise?.steps ?? def.steps.map((s) => fill(s, vars));
    return insertTask(q, {
      character_id: o.charId,
      template: o.story ? 'story' : o.template,
      tier,
      source: o.source,
      agent_id: o.agent?.id ?? null,
      faction_key: faction,
      dept,
      status: o.status ?? 'offered',
      params: { ...made.params, baseTemplate: o.template, title, steps, target: made.target,
        ...(o.exercise ? { learningExercise: o.exercise.key } : {}), ...(o.political ? { political: o.political.work } : {}) },
      step: 0,
      progress: {},
      location: (made.location as Record<string, unknown> | null) ?? null,
      deposit: made.deposit ?? 0,
      rewards: rewards as unknown as Record<string, unknown>,
      first_time: firstTime,
      tracked: true,
      story_key: o.story?.key ?? null,
      story_index: o.story?.index ?? null,
      accepted_at: null,
      expires_at: null,
      ended_at: null,
      reward_paid_at: null,
      created_at: o.now,
    });
  }

  /** 奖励（5.3 每阶 × 5.2 类型系数 × 部门声望加成；贡献、训练点不打折；无主区加成） */
  private async rewardsFor(q: Queryable, charId: number, template: MissionTemplateKey, tier: MissionTier, faction: FactionKey, dept: AgentDept | null, systemId: number): Promise<MissionRewards> {
    const base = this.k.rewards[tier - 1];
    const cat = MISSION_CATEGORY_OF[template];
    const deptMult = dept ? await factionOf(this.game).deptRewardMultOf(charId, faction, dept, q) : 1;
    const nullsec = this.game.map.systems[systemId]?.band === 'null';
    const { keyItem, missionKey } = this.game.pack.raid;
    const items = tier >= missionKey.minTier && this.game.universe.rng() < missionKey.chance ? [{ typeKey: keyItem, quantity: 1 }] : [];
    return {
      coins: Math.round(base.coins * (this.k.typeMult[cat] ?? 1) * deptMult * (nullsec ? 1 + this.k.nullsecCoinBonus : 1)),
      // 万象港中立任务不给贡献（5.7）
      contribution: faction === ('wanxiang' as string) ? 0 : Math.round(base.contribution * (nullsec ? 1 + this.k.nullsecContributionBonus : 1)),
      trainingPoints: base.trainingPoints,
      items,
      deptStanding: dept ? COMPLETE_STANDING : 0,
      factionStanding: 0,
    };
  }

  /** 任务文本的占位（MISSION_PLACEHOLDERS）：对象、星系、空间站、波次、物品、数量、代理人 */
  textVars(target: string, params: Record<string, unknown>, location: { systemId?: number; stationId?: number } | null, agent: string): Record<string, string | number> {
    const item = (params.cargoName as string) ?? (params.kitName as string) ?? (params.item as string) ?? (params.cargo as string) ?? (params.kit as string);
    return {
      target,
      system: location?.systemId != null ? (this.game.map.systems[location.systemId]?.name ?? '') : '',
      station: location?.stationId != null ? (this.game.map.stations[location.stationId]?.name ?? '') : '',
      waves: (params.waves as number) ?? '',
      item: item ? (this.game.pack.names[item] ?? item) : '',
      // 采集交付的文本写“立方米”
      quantity: (params.m3 as number) ?? (params.quantity as number) ?? 1,
      count: (params.quantity as number) ?? 1,
      agent,
      jumps: '',
      time: '',
    };
  }

  private offerView(t: TaskRow, a: AgentRow | null) {
    const def = this.game.pack.missionTemplates[(t.params.baseTemplate as string) ?? t.template];
    const goal = def?.briefing?.goal?.[0];
    const caution = def?.briefing?.caution?.[0];
    const vars = this.textVars(t.params.target as string, t.params, t.location as { systemId?: number; stationId?: number } | null, a?.name ?? '');
    return {
      missionId: t.id,
      template: t.template as MissionTemplateKey,
      tier: t.tier as MissionTier,
      title: t.params.title as string,
      lines: [a?.intro ?? '', goal ? fill(goal, vars) : '', caution ? fill(caution, vars) : ''].filter(Boolean).slice(0, 3),
      rewards: t.rewards as unknown as MissionRewards,
      timeLimitS: this.timeLimitS(t),
      deposit: t.deposit,
      location: (t.location as MissionView['location']) ?? null,
      jumps: 0,
      lowsec: false,
      firstTime: t.first_time,
    };
  }

  private timeLimitS(t: TaskRow): number {
    const def = this.game.pack.missionTemplates[(t.params.baseTemplate as string) ?? t.template];
    return Math.round(this.k.timeLimitS[t.tier - 1] * (def?.timeLimitMult ?? 1) * (t.first_time ? this.k.firstTime.timeLimitMult : 1));
  }

  // ———————————————— 接、拒、放弃、失败、完成 ————————————————

  async accept(charId: number, missionId: number): Promise<Fail | MissionView> {
    return this.op(charId, async (q, fx, now) => {
      await lockAgentTaskSlots(q, charId);
      const t = await taskById(q, missionId, true);
      if (!t || t.character_id !== charId || t.status !== 'offered') bail('INVALID_INPUT', { field: 'missionId' });
      if (t!.source === 'agent' && t!.faction_key === 'wanxiang') {
        const need = this.wanxiangStandingFor(t!.tier as MissionTier);
        if (!t!.first_time && await factionOf(this.game).factionStandingOf(charId, 'wanxiang', q) < need) bail('NO_PERMISSION', { reason: 'wanxiangStanding', need });
        if ((await countActiveAgentTasks(q, charId, now)) >= this.k.maxAgentMissions) bail('INVALID_INPUT', { reason: 'agentLimit', max: this.k.maxAgentMissions });
      } else if (t!.source === 'agent') {
        const me = await this.tiersFor(q, charId);
        if (!me.tiers.includes(t!.tier as MissionTier) && !t!.first_time) bail('NO_PERMISSION', { reason: 'rank' });
        if ((await countActiveAgentTasks(q, charId, now)) >= this.k.maxAgentMissions) bail('INVALID_INPUT', { reason: 'agentLimit', max: this.k.maxAgentMissions });
      }
      if (t!.deposit > 0 && (await balanceOf(q, 'character', charId)) < t!.deposit) bail('NOT_ENOUGH_MONEY', { need: t!.deposit });
      await this.activateIn(q, fx, t!, now, true);
      return this.view(t!);
    });
  }

  async startExercise(charId: number, key: unknown): Promise<Fail | MissionView> {
    if (!isLearningExercise(key)) return { code: 'INVALID_INPUT' };
    return this.op(charId, async (q, fx, now) => {
      const existing = (await tasksOf(q, charId, ['active'])).find((task) => task.params.learningExercise === key);
      if (existing) return this.view(existing);
      const step = TUTORIAL_EXERCISES[key];
      const eligible = key === 'rangeLesson' || key === 'firstFight' || key === 'courierLesson'
        ? step != null && await this.tutorial?.atStep(q, charId, step, now)
        : await atRookieStep(this.game, q, charId, key);
      if (!eligible) return bail('NO_PERMISSION', { reason: 'learningStep' });
      const plan = await planExercise(this.game, q, charId, key);
      const task = await this.createTask(q, {
        charId, template: LEARNING_EXERCISES[key].template, tier: 1, source: 'tutorial', agent: null,
        stationId: plan.stationId, rng: rngOf(charId), now, exercise: { key, task: plan.task, steps: plan.steps },
      });
      await this.activateIn(q, fx, task, now, false);
      return this.view(task);
    });
  }

  /** 进入进行中：时限（故事线没有）、模板的接任务动作（发货箱、套件）、第一次的指引卡 */
  async activateIn(q: Queryable, fx: Effects, t: TaskRow, now: number, withTimeLimit: boolean): Promise<void> {
    const patch = { status: 'active', accepted_at: now, expires_at: withTimeLimit ? now + this.timeLimitS(t) * 1000 : null };
    Object.assign(t, patch);
    const base = (t.params.baseTemplate as string) ?? t.template;
    const extra = (await implOf(base).onAccept?.(this.game, q, t)) ?? {};
    Object.assign(t, extra);
    await updateTask(q, t.id, { ...patch, ...extra }, now);
    // 第一次接到这种模板：打开指引卡（4.2）
    if (t.first_time && !(await firstFlag(q, t.character_id, base))) await upsertFirstFlag(q, { character_id: t.character_id, template: base, guide_state: 'active', guide_step: 0, first_completed_at: null }, now);
    this.notifyChanged(fx, t.character_id);
  }

  async decline(charId: number, missionId: number): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.character_id !== charId || t.status !== 'offered' || t.agent_id == null) bail('INVALID_INPUT', { field: 'missionId' });
      await updateTask(q, t!.id, { status: 'abandoned', ended_at: now }, now);
      const ap = (await agentPlayer(q, t!.agent_id!, charId)) ?? { agent_id: t!.agent_id!, character_id: charId, cooldown_until: null, free_decline_at: null };
      // 每 4 小时第一次拒绝不扣部门声望（5.1）
      const free = ap.free_decline_at == null || now - ap.free_decline_at >= this.k.freeDeclineWindowS * 1000;
      if (!free && t!.dept) await factionOf(this.game).addDeptStanding(q, charId, t!.faction_key as FactionKey, t!.dept as AgentDept, FAIL_STANDING);
      await upsertAgentPlayer(q, { ...ap, cooldown_until: now + this.k.declineCooldownS * 1000, free_decline_at: free ? now : ap.free_decline_at });
      this.notifyChanged(fx, charId);
      return null;
    });
  }

  async abandon(charId: number, missionId: number): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.character_id !== charId || t.status !== 'active') bail('INVALID_INPUT', { field: 'missionId' });
      await this.endFailed(q, fx, t!, 'abandoned', now);
      return null;
    });
  }

  /** 失败 / 放弃：运输类扣押金（S19），其余部门声望 −0.1；第一次做的不罚（4.2） */
  private async endFailed(q: Queryable, fx: Effects, t: TaskRow, status: 'failed' | 'abandoned' | 'expired', now: number): Promise<void> {
    await updateTask(q, t.id, { status, ended_at: now }, now);
    if (t.source === 'story') await this.story?.closeSignals(q, fx, t);
    if (typeof t.params.exerciseCargoId === 'number') {
      const [item] = await lockItems(q, [t.params.exerciseCargoId]);
      if (item?.owner_type === 'character' && item.owner_id === t.character_id) {
        await this.game.assets.takeFrom(q, item, 1, 'MISSION_CARGO', null, { type: 'mission', id: t.id });
        fx.push(t.character_id, 'inventory');
      }
    }
    if (!t.first_time) {
      if (t.deposit > 0) {
        const have = await balanceOf(q, 'character', t.character_id);
        const take = Math.min(have, t.deposit);
        if (take > 0) await addBalance(q, 'character', t.character_id, -take, 'S19', { type: 'mission', id: t.id }, now);
        fx.push(t.character_id, 'wallet');
      } else if (t.dept) await factionOf(this.game).addDeptStanding(q, t.character_id, t.faction_key as FactionKey, t.dept as AgentDept, FAIL_STANDING);
    }
    const impl = implOf((t.params.baseTemplate as string) ?? t.template);
    fx.after(() => {
      void impl.onEnd?.(this.game, t);
      this.onEnded?.(t);
    });
    this.notifyChanged(fx, t.character_id, { missionId: t.id, title: t.params.title as string, result: status, rewards: null });
  }

  /** 失败（模板判定或超时） */
  async fail(charId: number, missionId: number, reason: string): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.status !== 'active') return null;
      t.progress = { ...t.progress, failReason: reason };
      await updateTask(q, t.id, { progress: t.progress }, now);
      await this.endFailed(q, fx, t, reason === 'timeout' ? 'expired' : 'failed', now);
      return null;
    });
  }

  /** 完成并发奖励（只发一次：reward_paid_at 非空即跳过） */
  async complete(charId: number, missionId: number): Promise<Fail | MissionRewards | null> {
    return this.op(charId, async (q, fx, now) => this.completeIn(q, fx, missionId, now));
  }

  async completeIn(
    q: Queryable, fx: Effects, missionId: number, now: number, completionProgress?: Record<string, unknown>,
  ): Promise<MissionRewards | null> {
    const t = await taskById(q, missionId, true);
    if (!t || t.status !== 'active' || t.reward_paid_at != null) return null;
    const charId = t.character_id;
    if (t.source === 'story') await this.story?.assertBranchChosen(q, t);
    const r = { ...(t.rewards as unknown as MissionRewards) };
    const exercise = t.params.learningExercise;
    if (isLearningExercise(exercise)) {
      const advanced = exercise === 'rangeLesson' || exercise === 'firstFight' || exercise === 'courierLesson'
        ? await this.tutorial?.onEvent(q, fx, charId, TUTORIAL_EXERCISES[exercise]!, now, 'exercise')
        : await recordRookieActivity(this.game, q, charId, exercise, `exercise:${t.id}`);
      if (!advanced) r.coins = 0;
    }
    // 限时完成另 +10%（5.3）：用时不超过时限一半（M4 工程决定 8）
    if (t.accepted_at != null && t.expires_at != null && now - t.accepted_at <= (t.expires_at - t.accepted_at) / 2) r.coins = Math.round(r.coins * (1 + this.k.onTimeBonus));
    const ref = { type: 'mission', id: t.id };
    if (r.coins > 0) {
      await addBalance(q, 'character', charId, r.coins, 'F02', ref, now);
      await this.game.incomeTax?.(q, charId, r.coins);
    }
    const f = factionOf(this.game);
    if (r.contribution > 0) await f.grantContribution(q, charId, r.contribution, 'mission', ref);
    if (!exercise && (isNpcFactionKey(t.faction_key) || t.faction_key === 'wanxiang')) {
      r.factionStanding = this.game.pack.faction.factionStanding.gainByTier[t.tier - 1] ?? 0;
      if (r.factionStanding > 0) await f.addFactionStanding(q, charId, t.faction_key, r.factionStanding);
    }
    const sk = skillsOf(this.game);
    if (r.trainingPoints > 0 && t.source !== 'tutorial') r.trainingPoints = Math.floor(r.trainingPoints * await mentoredMissionMultiplier(this.game, q, charId));
    if (r.trainingPoints > 0) await sk.grantPoints(q, charId, r.trainingPoints, 'mission', ref);
    if (r.deptStanding && t.dept) await f.addDeptStanding(q, charId, t.faction_key as FactionKey, t.dept as AgentDept, r.deptStanding);
    const station = (t.location?.stationId as number) ?? (await cloneStationOf(q, charId));
    for (const it of r.items) await createItem(q, { typeKey: it.typeKey, quantity: it.quantity, ownerId: charId, locationType: 'hangar', locationId: station }, 'MISSION', now);
    // 第一次完成某种模板：训练点 1,000（不计周上限，4.2）
    const base = (t.params.baseTemplate as string) ?? t.template;
    const flag = await firstFlag(q, charId, base);
    if (t.source !== 'story' && t.source !== 'tutorial' && !flag?.first_completed_at) {
      await sk.grantPoints(q, charId, this.k.firstTime.trainingPoints, 'firstTemplate', ref);
      await upsertFirstFlag(q, { character_id: charId, template: base, guide_state: flag?.guide_state ?? 'done', guide_step: flag?.guide_step ?? 0, first_completed_at: now }, now);
    }
    if (completionProgress) t.progress = { ...t.progress, ...completionProgress };
    await updateTask(q, t.id, {
      status: 'completed', ended_at: now, reward_paid_at: now,
      step: Math.max(t.step, ((t.params.steps as string[]) ?? []).length),
      ...(completionProgress && { progress: t.progress }),
    }, now);
    if (t.source !== 'tutorial') await this.onGovernanceMissionCompleted?.(q, t, t.params.political as PoliticalWork | undefined, now);
    await this.onCompletedPeriodic(q, fx, t, now);
    if (t.source === 'story') await this.story?.onTaskDone(q, fx, t, now);
    const impl = implOf(base);
    fx.after(() => {
      void impl.onEnd?.(this.game, t);
      this.onEnded?.(t);
    });
    fx.after(() => void sk.pushUpdate(charId));
    fx.push(charId, 'wallet', 'faction', 'inventory');
    this.notifyChanged(fx, charId, { missionId: t.id, title: t.params.title as string, result: 'completed', rewards: r });
    return r;
  }

  /** 模板推进的统一入口（任务 12 的模板实现返回 TemplateOutcome 后调用） */
  async applyOutcome(charId: number, missionId: number, o: TemplateOutcome): Promise<Fail | null> {
    if (o.result === 'none') return o.code ? { code: o.code as Fail['code'] } : null;
    if (o.result === 'fail') return this.fail(charId, missionId, o.reason);
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.status !== 'active') return null;
      return this.applyOutcomeIn(q, fx, t, o, now);
    });
  }

  private async applyOutcomeIn(q: Queryable, fx: Effects, t: TaskRow, o: TemplateOutcome, now: number): Promise<Fail | null> {
    if (o.result === 'none') return o.code ? { code: o.code as Fail['code'] } : null;
    if (o.result === 'progress') {
      await updateTask(q, t.id, { progress: { ...t.progress, ...o.progress }, ...(o.step != null ? { step: o.step } : {}) }, now);
      this.notifyChanged(fx, t.character_id);
    } else if (o.result === 'fail') {
      await updateTask(q, t.id, { progress: { ...t.progress, failReason: o.reason } }, now);
      await this.endFailed(q, fx, t, o.reason === 'timeout' ? 'expired' : 'failed', now);
    } else await this.completeIn(q, fx, t.id, now, o.progress);
    return null;
  }

  /** 在空间站点“交付”（运输、采集交付、交付制造品；模板实现判定） */
  async deliver(charId: number, missionId: number): Promise<Fail | null> {
    return this.runTemplate(charId, missionId, async (q, task) => {
      const impl = implOf((task.params.baseTemplate as string) ?? task.template);
      if (!impl.onDeliver) return bail('INVALID_INPUT', { reason: 'noDeliver' });
      return impl.onDeliver(this.game, q, task);
    });
  }

  async track(charId: number, missionId: number, tracked: boolean): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const t = await taskById(q, missionId, true);
      if (!t || t.character_id !== charId) bail('INVALID_INPUT', { field: 'missionId' });
      await updateTask(q, t!.id, { tracked: !!tracked }, now);
      this.notifyChanged(fx, charId);
      return null;
    });
  }

  /** 时限扫描：到时限的进行中任务失败（timeout） */
  async expireDue(): Promise<number> {
    const due = await tasksExpired(this.game.db, this.game.now());
    for (const t of due) await this.fail(t.character_id, t.id, 'timeout');
    return due.length;
  }

  // ———————————————— 每日委托、每周军令 ————————————————

  private async dailyRow(q: Queryable, charId: number, now: number): Promise<PeriodicRow | null> {
    const me = await this.tiersFor(q, charId);
    if (!me.faction || !me.tiers.length) return null;
    const day = Math.floor(now / DAY_MS) * DAY_MS;
    const row = await periodic(q, charId, 'daily', true);
    if (row && row.period_start === day) return row;
    // 新的一天：按爵位从任务池抽 3 个（5.1）
    const rng = rngOf(charId * 97 + day / DAY_MS);
    const pool = Object.values(this.game.pack.missionTemplates).filter((d) => !d.later && d.key !== 'story' && d.tiers.some((t) => me.tiers.includes(t)));
    const tasks = Array.from({ length: this.k.daily.count }, () => {
      const d = pick(pool, rng);
      const tiers = d.tiers.filter((t) => me.tiers.includes(t));
      return { template: d.key, tier: pick(tiers, rng), missionId: null as number | null, done: false };
    });
    const next: PeriodicRow = { character_id: charId, kind: 'daily', period_start: day, data: { tasks, rank: me.rank }, count: 0, claimed_at: null };
    await savePeriodic(q, next, now);
    return next;
  }

  private async weeklyRow(q: Queryable, charId: number, now: number): Promise<PeriodicRow> {
    const ws = weekStartOf(now);
    const row = await periodic(q, charId, 'weekly', true);
    if (row && row.period_start === ws) return row;
    const next: PeriodicRow = { character_id: charId, kind: 'weekly', period_start: ws, data: {}, count: 0, claimed_at: null };
    await savePeriodic(q, next, now);
    return next;
  }

  /** 从任务追踪器接每日委托的第 i 个（在当前或克隆空间站生成） */
  async takeDaily(charId: number, index: number): Promise<Fail | MissionView> {
    return this.op(charId, async (q, fx, now) => {
      const row = await this.dailyRow(q, charId, now);
      const tasks = (row?.data.tasks as DailyView['tasks']) ?? [];
      const d = tasks[index];
      if (!row || !d || d.missionId != null) bail('INVALID_INPUT', { field: 'index' });
      const pos = await whereIs(q, charId);
      const stationId = pos.docked ?? (await cloneStationOf(q, charId));
      const t = await this.createTask(q, { charId, template: d!.template, tier: d!.tier, source: 'daily', agent: null, stationId, rng: rngOf(charId + now), now, status: 'offered' });
      d!.missionId = t.id;
      await savePeriodic(q, row!, now);
      this.notifyChanged(fx, charId);
      return this.view(t);
    });
  }

  /** 任务完成后：每周军令计数、每日委托打勾，满了自动发奖励 */
  private async onCompletedPeriodic(q: Queryable, fx: Effects, t: TaskRow, now: number): Promise<void> {
    if (t.source === 'tutorial') return;
    const charId = t.character_id;
    const f = factionOf(this.game);
    const sk = skillsOf(this.game);
    const rank = Math.max(0, await f.rankOf(charId, q));
    const w = await this.weeklyRow(q, charId, now);
    w.count++;
    if (w.count >= this.k.weekly.count && w.claimed_at == null) {
      w.claimed_at = now;
      await sk.grantPoints(q, charId, this.k.weekly.trainingPoints, 'weekly', { type: 'weekly', id: charId });
      const c = this.k.weekly.contributionByRank[Math.min(rank, this.k.weekly.contributionByRank.length - 1)] ?? 0;
      if (c > 0) await f.grantContribution(q, charId, c, 'weekly', { type: 'weekly', id: charId });
      fx.note(charId, 'normal', `每周军令完成：训练点 +${this.k.weekly.trainingPoints.toLocaleString()}${c ? `，贡献 +${c}` : ''}`);
    }
    await savePeriodic(q, w, now);
    if (t.source !== 'daily') return;
    const d = await this.dailyRow(q, charId, now);
    const tasks = (d?.data.tasks as DailyView['tasks']) ?? [];
    const hit = tasks.find((x) => x.missionId === t.id);
    if (!d || !hit) return;
    hit.done = true;
    d.count = tasks.filter((x) => x.done).length;
    if (d.count >= tasks.length && d.claimed_at == null) {
      d.claimed_at = now;
      await sk.grantPoints(q, charId, this.k.daily.trainingPoints, 'daily', { type: 'daily', id: charId });
      const c = this.k.daily.contributionPerRank * (rank + 1);
      await f.grantContribution(q, charId, c, 'daily', { type: 'daily', id: charId });
      fx.note(charId, 'normal', `每日委托全部完成：训练点 +${this.k.daily.trainingPoints.toLocaleString()}，贡献 +${c}`);
    }
    await savePeriodic(q, d, now);
  }

  // ———————————————— 指引卡 ————————————————

  private guideView(flags: { template: string; guide_state: string; guide_step: number }[], missions: TaskRow[], tutorialStep: number): GuideCardView | null {
    const f = flags.find((x) => x.guide_state === 'active');
    if (!f) return null;
    const def = this.game.pack.missionTemplates[f.template];
    if (!def?.guide?.length) return null;
    const m = missions.find((t) => ((t.params.baseTemplate as string) ?? t.template) === f.template && t.status === 'active');
    return {
      template: f.template as MissionTemplateKey,
      missionId: m?.id ?? null,
      steps: def.guide.map((g) => ({ text: g.text, highlight: g.highlight, folded: g.tutorialStep != null && tutorialStep > g.tutorialStep })),
      current: Math.min(f.guide_step, def.guide.length - 1),
      state: 'active',
    };
  }

  async guideAction(charId: number, template: MissionTemplateKey, action: 'next' | 'skip' | 'replay'): Promise<Fail | null> {
    return this.op(charId, async (q, fx, now) => {
      const def = this.game.pack.missionTemplates[template];
      const f = await firstFlag(q, charId, template);
      if (!def || !f) bail('INVALID_INPUT', { field: 'template' });
      let { guide_state: state, guide_step: step } = f!;
      if (action === 'replay') [state, step] = ['active', 0];
      else if (action === 'skip') state = 'skipped';
      else if (++step >= def!.guide.length) state = 'done';
      await upsertFirstFlag(q, { ...f!, guide_state: state, guide_step: step }, now);
      this.notifyChanged(fx, charId);
      return null;
    });
  }

  // ———————————————— 查询与推送 ————————————————

  view(t: TaskRow): MissionView {
    const base = ((t.params.baseTemplate as string) ?? t.template) as MissionTemplateKey;
    const texts = (t.params.steps as string[]) ?? this.game.pack.missionTemplates[base]?.steps ?? [];
    const agent = t.params.agentName as string | undefined;
    const location = t.location as MissionLocation | null;
    const storyEscort = t.params.storyEscort === true;
    const assembling = storyEscort && t.progress.conveying !== true;
    const escorting = storyEscort && !assembling && t.progress.convoyArrived !== true;
    return {
      id: t.id,
      template: t.template as MissionTemplateKey,
      baseTemplate: t.template === 'story' ? (base as Exclude<MissionTemplateKey, 'story'>) : undefined,
      tier: t.tier as MissionTier,
      source: t.source as MissionView['source'],
      title: (t.params.title as string) ?? base,
      faction: t.faction_key as FactionKey,
      agentId: t.agent_id,
      agentName: agent ?? null,
      storyLine: t.params.line as string | undefined,
      learningExercise: isLearningExercise(t.params.learningExercise) ? t.params.learningExercise : undefined,
      canDeliver: t.params.storyHandover ? t.progress.storyRecordId != null : undefined,
      dept: (t.dept as AgentDept) ?? null,
      status: t.status as MissionView['status'],
      steps: implOf(base).steps(t, texts),
      step: t.step,
      location: location ? {
        ...location,
        systemId: assembling ? location.originSystemId ?? location.systemId : location.systemId,
        stationId: assembling ? location.originStationId : escorting ? undefined : location.stationId,
        pos: location.pos ?? (t.progress.sitePos as MissionLocation['pos']),
        entityId: storyEscort ? this.watch?.escortAmbushBeacon(t.id, t.character_id)
          : (t.progress.entityId as number | undefined) ?? location.entityId,
        targetEntityId: (t.progress.targetEntityId as number | undefined) ?? location.targetEntityId,
      } : null,
      acceptedAt: t.accepted_at,
      expiresAt: t.expires_at,
      deposit: t.deposit,
      rewards: t.rewards as unknown as MissionRewards,
      firstTime: t.first_time,
      tracked: t.tracked,
      lowsec: false,
      guardedHp: t.progress.guardedHp as number | undefined,
      story: t.story_key ? { faction: t.faction_key as FactionKey, chapter: Number(String(t.story_key).split('_')[1] ?? 1), index: t.story_index ?? 0 } : undefined,
    };
  }

  async missions(charId: number): Promise<Fail | MissionsView> {
    return this.op(charId, async (q, _fx, now) => this.missionsIn(q, charId, now));
  }

  private async missionsIn(q: Queryable, charId: number, now: number): Promise<MissionsView> {
    const list = await tasksOf(q, charId, ['active']);
    const d = await this.dailyRow(q, charId, now);
    const w = await this.weeklyRow(q, charId, now);
    const rank = Math.max(0, await factionOf(this.game).rankOf(charId, q));
    const daily: DailyView | null = d
      ? {
          day: Math.floor(d.period_start / DAY_MS),
          tasks: d.data.tasks as DailyView['tasks'],
          reward: { trainingPoints: this.k.daily.trainingPoints, contribution: this.k.daily.contributionPerRank * (rank + 1) },
          claimed: d.claimed_at != null,
        }
      : null;
    const weekly: WeeklyView = {
      weekStart: w.period_start,
      count: w.count,
      target: this.k.weekly.count,
      reward: { trainingPoints: this.k.weekly.trainingPoints, contribution: this.k.weekly.contributionByRank[Math.min(rank, 7)] ?? 0 },
      claimed: w.claimed_at != null,
    };
    const tr = await periodic(q, charId, 'tutorial');
    const tutorialStep = Number(tr?.data.step ?? 1);
    return {
      missions: list.map((t) => this.view(t)),
      daily,
      weekly,
      guide: this.guideView(await firstFlagsOf(q, charId), list, tutorialStep),
      tutorial: this.tutorial && this.game.pack.tutorial?.length ? await this.tutorial.view(q, tr ?? { character_id: charId, kind: 'tutorial', period_start: 0, data: { step: 1, done: false }, count: 0, claimed_at: null }) : null,
      agentActive: list.filter((t) => t.source === 'agent').length,
      agentMax: this.k.maxAgentMissions,
    };
  }

  /** 提交后推 MissionUpdate（整份任务视图）和 DataChanged missions */
  notifyChanged(fx: Effects, charId: number, ended?: NonNullable<import('@xj/shared/missions/types').MissionUpdatePayload['ended']>[number]): void {
    fx.push(charId, 'missions');
    fx.after(() => {
      if (!this.game.sessions.has(charId)) return;
      void this.game.track(
        (async () => {
          const v = await this.missionsIn(this.game.db, charId, this.game.now());
          this.game.sendTo(charId, MsgType.MissionUpdate, { missions: v.missions, daily: v.daily ?? undefined, weekly: v.weekly ?? undefined, guide: v.guide, ended: ended ? [ended] : undefined });
        })(),
      );
    });
  }

  /** 测试、GM 用：代理人行 */
  agentRow(id: number) {
    return agentById(this.game.db, id);
  }
}
