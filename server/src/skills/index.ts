import type {
  ImplantInstallPayload,
  SkillBookBuyPayload,
  SkillInjectPayload,
  SkillQueueEditPayload,
  SkillQueuePausePayload,
  TrainingLedgerQueryPayload,
  TrainingPointsApplyPayload,
  TrainingPurchasePayload,
  TrainingSource,
} from '@xj/shared/skills/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import { shipSkillContext } from '@xj/shared/formulas/skills';
import { NpcAi } from '../ai/npcAi';
import type { GameServer, Reply } from '../game';
import { checkTrainingLedger, type TrainingAuditAlert } from './audit';
import { SkillService, type RankLookup } from './skillService';

export { checkTrainingLedger, type TrainingAuditAlert } from './audit';
export { SkillService, type RankLookup, ITEM_CODE_IMPLANT, ITEM_CODE_SKILL_INJECT } from './skillService';

/** 训练结算扫描间隔：到了队首预计完成时刻的角色在这之内结算并推送。 */
export const SKILL_SETTLE_EVERY_MS = 15_000;

/**
 * 技能模块接口约定（任务 5 实现，任务 8～14 调用）。任务 5 可以追加方法，不改已有签名。
 * 实现方式同 M3：`register` 里建服务放进 WeakMap，导出 `skillsOf(game)` 取用。
 */
export interface SkillsApi {
  /** 角色某技能的已完成等级（没学为 0）。任务 8 用它替换 M2、M3 的“统一按 3 级”。按“结算到现在”的状态算（不落库） */
  levelOf(charId: number, skillKey: string, q?: Queryable): Promise<number>;
  /** 角色全部技能等级（key → 等级，没学的或 0 级的不出现） */
  levels(charId: number): Promise<Record<string, number>>;
  /**
   * 在调用方事务里给储备池加游玩训练点（写训练点流水）；计周上限的来源按周上限和储备池上限截断，返回实际入账点数。
   * 任务奖励、站点、扫描、采矿等都走这里，保证和发奖励在同一事务（`mission reward paid once`）。
   */
  grantPoints(q: Queryable, charId: number, amount: number, source: TrainingSource, ref?: { type: string; id: number }): Promise<number>;

  // —— 任务 5 追加 ——
  /**
   * 技能效果合计 Σ value × 等级（《技能与配方全表》第 1 章）。stat 为“组.名”（如 `market.orderLimit`、`industry.time`）
   * 或舰船属性（如 `maxSpeed`、`weaponDamage:S`）；when 不传只算没有 when 的效果，传了只算 when 相同的（如 `ship.pilot` + `cruiser`）。
   */
  effectValue(charId: number, stat: string, when?: string): Promise<number>;
  /** 全部效果合计表：键 `stat` 或 `stat|when`（例如 `ship.pilot|cruiser`、`weapon.damage|kinetic`），值 Σ value × 等级 */
  effectTable(charId: number): Promise<Record<string, number>>;
  /** 发训练点的模块在事务提交后调用：给在线角色推 SkillUpdate（储备池变化）并刷新技能窗口 */
  pushUpdate(charId: number): Promise<void>;
  /** 新角色起步（上线时自动调用；幂等）。返回是否这次发放了起步技能 */
  ensureStarted(charId: number): Promise<boolean | Fail>;
  /** 逃生舱被毁时的植入体丢失（2.3；高安全保留，其余销毁、按概率掉落）。返回销毁和掉落的植入体 type key */
  implantDeathLoss(charId: number, systemId: number, rng?: () => number): Promise<{ destroyed: string[]; dropped: string[] } | Fail>;
  /** 当前躯体上的植入体 */
  implantsOf(charId: number): Promise<{ slot: number; typeKey: string; bound: boolean }[]>;
  /** 替换爵位查询（默认读 rank_record；主会话接入任务 6 的 FactionApi.rankOf） */
  setRankLookup(fn: RankLookup): void;
  /** 每日审计的训练点核对（余额 = 流水之和），返回告警列表 */
  auditTraining(q: Queryable): Promise<TrainingAuditAlert[]>;
  /** 服务实例（测试、GM 命令用） */
  service: SkillService;
}

const mods = new WeakMap<GameServer, SkillsApi>();

/** 取技能模块接口（任务 8～14、测试、GM 命令用）。 */
export function skillsOf(game: GameServer): SkillsApi {
  const m = mods.get(game);
  if (!m) throw new Error('技能模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && !Array.isArray(r) ? { err: r as Fail } : { err: null, payload: r ?? {} };
const bad: Reply = { err: { code: 'INVALID_INPUT' } };
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * 技能模块（M4 任务 5）：技能书注入、技能队列（50 项、前置检查、暂停、排序）、现实时间训练（离线照常）、
 * 闲置时间点、储备池与手动注入、游戏币速训（S06）、技能书购买（S05）、周重置、新角色起步技能、SkillUpdate 推送、学识植入体。
 * 消息 SkillsQuery 400 ～ ImplantInstall 408。
 */
export function register(game: GameServer): void {
  const svc = new SkillService(game);
  // 实时模拟里的战术技能数按“战术指挥”真实等级（M4 任务 8；缓存在每次技能操作后更新，上线时 ensureStarted 也会刷新）
  NpcAi.tacticsLevelOf = (by) => svc.levelCache.get(by)?.tactical_command ?? 0;
  // 舰船属性：驾驶员技能的舰体加成等级和属性修正器（M4 任务 8；没有缓存的角色按起步前的 0 级）
  // 装配和换乘的技能需求（M4 任务 8）
  game.fitting.skillLevelOf = (q, charId, skill) => svc.levelOf(charId, skill, q);
  game.universe.shipSkillsOf = (charId, shipKey) => {
    const ctx = shipSkillContext(game.pack, svc.levelCache.get(charId) ?? {}, shipKey);
    return { skillLevel: ctx.bonusLevel, skillMods: ctx.mods };
  };
  const api: SkillsApi = {
    levelOf: (c, k, q) => svc.levelOf(c, k, q),
    levels: (c) => svc.levels(c),
    grantPoints: (q, c, a, s, r) => svc.grantPoints(q, c, a, s, r),
    effectValue: (c, s, w) => svc.effectValue(c, s, w),
    effectTable: (c) => svc.effectTable(c),
    pushUpdate: (c) => svc.pushUpdate(c),
    ensureStarted: (c) => svc.ensureStarted(c),
    implantDeathLoss: (c, s, r) => svc.implantDeathLoss(c, s, r),
    implantsOf: (c) => svc.implantsOf(c),
    setRankLookup: (fn) => svc.setRankLookup(fn),
    auditTraining: (q) => checkTrainingLedger(q),
    service: svc,
  };
  mods.set(game, api);

  game.onBoot('skills', async ({ now }) => {
    await svc.bootOpenedAt(now);
    await svc.settleDue(now);
  });
  game.scheduler.every('skillSettle', SKILL_SETTLE_EVERY_MS, (at) => svc.settleDue(Math.max(at, game.now())).then(() => undefined));
  game.events.on('characterOnline', async ({ charId }) => {
    await svc.ensureStarted(charId);
  });
  game.events.on('daily', async () => {
    await svc.weeklySettleIfDue(game.now());
  });
  // 逃生舱被毁才按 2.3 丢植入体（舰船被毁、逃生舱逃脱不受影响）
  game.events.on('shipDestroyed', async (e) => {
    const t = game.pack.ships[e.typeKey];
    if (!t || !(t.mechanics ?? []).includes('escapePod')) return;
    const r = await svc.implantDeathLoss(e.ownerId, e.systemId);
    if (r && !('code' in r) && r.dropped.length) game.log(`角色 ${e.ownerId} 的植入体掉进残骸：${r.dropped.join('、')}（残骸放置待接入）`);
  });

  game.registerHandler(
    MsgType.SkillsQuery,
    async (s) => {
      const v = await svc.view(s.characterId);
      return reply('code' in v ? v : { ...v, implants: await svc.implantsOf(s.characterId) });
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.SkillInject, async (s, p) => {
    const x = (p ?? {}) as unknown as SkillInjectPayload;
    if (!isInt(x.itemId)) return bad;
    return reply(await svc.inject(s.characterId, x.itemId));
  });
  game.registerHandler(MsgType.SkillQueueEdit, async (s, p) => {
    const x = (p ?? {}) as unknown as SkillQueueEditPayload;
    if (!Array.isArray(x.entries) || !x.entries.every((e) => e && typeof e.skillKey === 'string' && isInt(e.targetLevel))) return bad;
    return reply(await svc.editQueue(s.characterId, x.entries.map((e) => ({ skillKey: e.skillKey, targetLevel: e.targetLevel }))));
  });
  game.registerHandler(MsgType.SkillQueuePause, async (s, p) => {
    const x = (p ?? {}) as unknown as SkillQueuePausePayload;
    if (typeof x.paused !== 'boolean') return bad;
    return reply(await svc.pause(s.characterId, x.paused));
  });
  game.registerHandler(MsgType.TrainingPointsApply, async (s, p) => {
    const x = (p ?? {}) as unknown as TrainingPointsApplyPayload;
    if ((x.from !== 'reserve' && x.from !== 'starter') || !isInt(x.amount) || x.amount <= 0) return bad;
    return reply(await svc.apply(s.characterId, x.from, x.amount));
  });
  game.registerHandler(MsgType.TrainingPurchase, async (s, p) => {
    const x = (p ?? {}) as unknown as TrainingPurchasePayload;
    if (!isInt(x.points) || x.points <= 0) return bad;
    return reply(await svc.purchase(s.characterId, x.points));
  });
  game.registerHandler(MsgType.SkillBookBuy, async (s, p) => {
    const x = (p ?? {}) as unknown as SkillBookBuyPayload;
    if (typeof x.skillKey !== 'string' || (x.quantity !== undefined && !isInt(x.quantity))) return bad;
    return reply(await svc.buyBook(s.characterId, x.skillKey, x.quantity ?? 1));
  });
  game.registerHandler(
    MsgType.TrainingLedgerQuery,
    async (s, p) => {
      const x = (p ?? {}) as unknown as TrainingLedgerQueryPayload;
      if (x?.beforeId !== undefined && !isInt(x.beforeId)) return bad;
      return reply(await svc.ledgerPage(s.characterId, x?.beforeId ?? null));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.ImplantInstall, async (s, p) => {
    const x = (p ?? {}) as unknown as ImplantInstallPayload;
    if (!isInt(x.itemId)) return bad;
    return reply(await svc.installImplant(s.characterId, x.itemId));
  });
}
