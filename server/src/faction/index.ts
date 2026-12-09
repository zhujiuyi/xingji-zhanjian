import type { FactionKey } from '@xj/shared/config/types';
import type {
  AgentDept,
  ContributionLedgerQueryPayload,
  ContributionSource,
  ContributionView,
  FactionDonatePayload,
  FactionJoinPayload,
  FactionShopBuyPayload,
  StandingTarget,
} from '@xj/shared/faction/types';
import type { HireLimit } from '@xj/shared/formulas/faction';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Queryable } from '../db/db';
import type { GameServer, Reply } from '../game';
import { skillsOf } from '../skills/index';
import { FactionService } from './factionService';

export { checkContributionLedger, type ContributionAuditAlert } from './audit';
export { addContribution, contributionKeyOf } from './factionRepo';
export { deptKeyOf, effectiveLoyalty, FactionService } from './factionService';

/**
 * 势力模块接口约定（任务 6 实现，任务 7、9、12、14 调用）。任务 6 可以追加方法，不改已有签名。
 * 实现方式同 M3：`register` 里建服务放进 WeakMap，导出 `factionOf(game)` 取用。
 *
 * 只读查询的最后一个参数 q 可选：在调用方事务里调用时**必须**传事务的 q（PGlite 单连接，事务内用别的连接查会互相等待）。
 * 记账方法都在调用方事务里执行；晋升通知、专属蓝图发放、contributionChanged / rankChanged 事件在提交后自动结算，
 * 调用方不用管（回滚时不会发）。
 */
export interface FactionApi {
  /** 当前效忠的势力（自由人为 null；未初始化的新角色按出身势力） */
  loyaltyOf(charId: number, q?: Queryable): Promise<FactionKey | null>;
  /** 在当前效忠势力的爵位级 0～7（自由人为 −1） */
  rankOf(charId: number, q?: Queryable): Promise<number>;
  /**
   * 在调用方事务里给当前效忠势力加贡献（累计和可用同步增加，写贡献流水，检查晋升；晋升通知在提交后发）。
   * 自由人不获得贡献，返回 0；否则返回实际入账点数。
   */
  grantContribution(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<number>;
  /** 在调用方事务里扣可用贡献（不足返回 false、不做改动），写贡献流水 */
  spendAvailable(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<boolean>;
  /** 部门声望增减（0～10 截断），在调用方事务里 */
  addDeptStanding(q: Queryable, charId: number, faction: FactionKey, dept: AgentDept, delta: number): Promise<void>;
  /** 势力声望增减（−10～+10 截断；效忠期间对本势力不低于 0），在调用方事务里 */
  addFactionStanding(q: Queryable, charId: number, target: FactionKey | 'wanxiang', delta: number): Promise<void>;
  // —— 任务 6 追加 ——
  /** 当前效忠势力的两个贡献账户（自由人全为 0） */
  contributionOf(charId: number, q?: Queryable): Promise<ContributionView & { faction: FactionKey | null }>;
  /** 部门声望 0～10（没有记录为 0） */
  deptStandingOf(charId: number, faction: FactionKey, dept: AgentDept, q?: Queryable): Promise<number>;
  /** 部门声望对该部门任务奖励的倍数 = 1 + 0.02 × 级（5.1），任务 9 乘在游戏币、贡献、训练点上 */
  deptRewardMultOf(charId: number, faction: FactionKey, dept: AgentDept, q?: Queryable): Promise<number>;
  /** 势力声望 −10～+10（出身势力没有记录时为初始 +2） */
  factionStandingOf(charId: number, target: StandingTarget, q?: Queryable): Promise<number>;
  /** 按爵位的 NPC 雇佣上限（military 模块招募、补员、模板用） */
  hireLimitOf(charId: number, q?: Queryable): Promise<HireLimit>;
  /** 等提交后的结算全部做完（测试、GM 用） */
  idle(): Promise<void>;
}

/** 势力模块对外提供的服务 */
export interface FactionModule extends FactionApi {
  service: FactionService;
}

const mods = new WeakMap<GameServer, FactionModule>();

/** 取势力模块（其他 M4 模块、测试、GM 命令用）。 */
export function factionOf(game: GameServer): FactionModule {
  const m = mods.get(game);
  if (!m) throw new Error('势力模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 势力模块（M4 任务 6）：效忠、转投与退籍（30 天冷却、冻结与恢复）、贡献两个账户和流水、爵位自动晋升、
 * 势力商店（扣可用贡献 + S07）、物资捐献（周上限、估价取低）、部门声望与势力声望、按爵位的雇佣上限、专属舰蓝图发放。
 * 消息 FactionQuery 410 ～ FactionLeave 417。上线时懒初始化效忠；每日维护时低于 0 的势力声望回升。
 */
export function register(game: GameServer): void {
  const s = new FactionService(game);
  const api: FactionModule = {
    service: s,
    loyaltyOf: (c, q) => s.loyaltyOf(c, q),
    rankOf: (c, q) => s.rankOf(c, q),
    grantContribution: (q, c, a, src, ref) => s.grantContribution(q, c, a, src, ref),
    spendAvailable: (q, c, a, src, ref) => s.spendAvailable(q, c, a, src, ref),
    addDeptStanding: (q, c, f, d, delta) => s.addDeptStanding(q, c, f, d, delta),
    addFactionStanding: (q, c, t, delta) => s.addFactionStanding(q, c, t, delta),
    contributionOf: (c, q) => s.contributionOf(c, q),
    deptStandingOf: (c, f, d, q) => s.deptStandingOf(c, f, d, q),
    deptRewardMultOf: (c, f, d, q) => s.deptRewardMultOf(c, f, d, q),
    factionStandingOf: (c, t, q) => s.factionStandingOf(c, t, q),
    hireLimitOf: (c, q) => s.hireLimitOf(c, q),
    idle: () => s.idle(),
  };
  mods.set(game, api);
  // 技能的爵位查询（路线技能要效忠该势力且爵位够）：只认当前效忠势力的爵位，冻结的旧势力爵位不算
  skillsOf(game).setRankLookup(async (q, c, faction) => ((await s.loyaltyOf(c, q)) === faction ? s.rankOf(c, q) : -1));
  game.fitting.loyaltyOf = (q, charId) => s.loyaltyOf(charId, q);

  game.registerHandler(MsgType.FactionQuery, async (ss) => reply(await s.view(ss.characterId)), { readOnly: true });
  game.registerHandler(
    MsgType.ContributionLedgerQuery,
    async (ss, p) => reply(await s.ledger(ss.characterId, (p as unknown as ContributionLedgerQueryPayload)?.beforeId)),
    { readOnly: true },
  );
  game.registerHandler(MsgType.FactionShopQuery, async (ss) => reply(await s.shop(ss.characterId)), { readOnly: true });
  game.registerHandler(MsgType.FactionShopBuy, async (ss, p) => reply(await s.buy(ss.characterId, p as unknown as FactionShopBuyPayload)));
  game.registerHandler(MsgType.FactionDonateQuote, async (ss, p) => reply(await s.donate(ss.characterId, p as unknown as FactionDonatePayload, false)), {
    readOnly: true,
  });
  game.registerHandler(MsgType.FactionDonate, async (ss, p) => reply(await s.donate(ss.characterId, p as unknown as FactionDonatePayload, true)));
  game.registerHandler(MsgType.FactionJoin, async (ss, p) => reply(await s.join(ss.characterId, (p as unknown as FactionJoinPayload)?.faction)));
  game.registerHandler(MsgType.FactionLeave, async (ss) => reply(await s.leave(ss.characterId)));

  game.events.on('characterOnline', ({ charId }) => s.onOnline(charId));
  game.events.on('daily', async () => {
    await s.recoverStandings();
  });
}
