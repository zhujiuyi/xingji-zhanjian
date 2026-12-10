import type { FactionKey } from '@xj/shared/config/types';
import { isNpcFactionKey, playerFactionIdOf } from '@xj/shared/nation/types';
import type {
  FleetLoanRequest,
  ForceQuotaApplyRequest,
  NationFoundPreviewRequest,
  NationMembershipRequest,
  NationQueryRequest,
  NationTreasuryRequest,
  NationWarehouseRequest,
  PlayerFactionActionRequest,
} from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { militaryOf } from '../military/index';
import { structuresOf } from '../structure/index';
import { territoryOf } from '../territory/index';
import { warOf } from '../war/index';
import { NationFiefs, REVOKE_SCAN_MS } from './fief';
import * as FR6 from './fiefRepo';
import { FoundingService } from './founding';
import { DATA_PER_RES_LEVEL, ReplicaService } from './replica';
import { FusionService } from './fusion';
import { reclaimFactionTechnology } from './fusionAmnesty';
import { insuranceOf } from '../insurance/index';
import { shipReplicaOf } from './replicaRepo';
import { reportById } from '../battle/battleRepo';
import { devStates } from '../territory/planetDevRepo';
import { NationLoan } from './loan';
import { NationService } from './nationService';
import { OrgService } from './org';
import { NationQuota } from './quota';
import { TreasuryService } from './treasury';
import { NationUpkeep } from './upkeep';

export { EXILE_FACTION_KEY, NationService, POOL_OWNER, TREASURY_OWNER, type FiefActionRequest, type GuardState, type NationHooks, type NationMemberCtx, type RebellionAlert, type RebellionWarRequest } from './nationService';
export { FoundingService, type MemberConversion } from './founding';
export { OrgService, polityName } from './org';
export { TreasuryService } from './treasury';
export { NationFiefs } from './fief';
export { NationUpkeep, type ForceUsage } from './upkeep';
export { NationQuota } from './quota';
export { NationLoan } from './loan';
export type { PlayerFactionRow, NationSettings } from './nationServiceRepo';
export { FACTION_HANGAR, FACTION_OWNER } from './treasuryRepo';

/** 定时扫描间隔：进行中的建国（建筑行没了 / 部署已完成）、到期的超级船坞 */
export const NATION_TICK_MS = 10_000;

/** 玩家势力模块对外提供的服务（任务 6、11、12、13 等用；只追加字段） */
export interface NationModule {
  /** 公共部分：缓存、成员上下文、金库 / 公共贡献库记账、推送、挂接 */
  service: NationService;
  founding: FoundingService;
  org: OrgService;
  treasury: TreasuryService;
  /** 任务 6：分封与贡赋、维持费与兵力、兵力配额、借用舰队 */
  fiefs: NationFiefs;
  upkeep: NationUpkeep;
  quota: NationQuota;
  loan: NationLoan;
  /** 任务 21：仿制研发 */
  replica: ReplicaService;
  fusion: FusionService;
  /** 可替换挂接（startRebellionWar、rebellionAlert、guardState、fiefAction、onNationEnd、onVassalLeave、viewExtras） */
  hooks: NationService['hooks'];
}

const mods = new WeakMap<GameServer, NationModule>();

/** 取玩家势力模块（其他模块、测试、GM 命令用） */
export function nationOf(game: GameServer): NationModule {
  const m = mods.get(game);
  if (!m) throw new Error('玩家势力模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 玩家势力模块（M6 任务 5、6）：建国（势力核心部署条件、带地叛乱警报、完成事务与换算）、组织（成员与附庸军团、职务、禅让、解散、瓦解与流亡）、
 * 金库与额度、公共贡献库、势力仓库与兑换（nationService、founding、org、treasury*，任务 5）；分封与 24 小时收回、贡赋费率、维持费 S11 与欠款、
 * 兵力上限与配额、借用舰队、贡献雇佣（fief、upkeep、quota、loan*，任务 6）。
 * 消息 NationQuery 500 ～ FleetLoan 507；推送 NationUpdate 250；事件 nationFounded、nationChanged。
 * 两个任务按文件前缀分开，互相只通过服务接口调用；GM 子命令写在本目录 gm.ts（tools/gmM6.ts 按前缀分派）。
 *
 * 任务 5 登记：消息 500～505（502 里的分封、收回、贡赋费率交给挂接 fiefAction，任务 6 接）；势力核心的部署挂接；
 * structureChanged（建国完成 / 失败、核心被毁）、controlChanged（失去全部星球即瓦解）监听；每 10 s 扫描；开服扫描（停机期间完成的部署补建国）。
 */
export function register(game: GameServer): void {
  const service = new NationService(game);
  const founding = new FoundingService(service);
  const org = new OrgService(service);
  const treasury = new TreasuryService(service);
  service.founding = founding;
  service.org = org;
  service.treasury = treasury;
  const fiefs = (service.fiefs = new NationFiefs(service));
  const upkeep = (service.upkeep = new NationUpkeep(service));
  const quota = (service.quota = new NationQuota(service));
  const loan = (service.loan = new NationLoan(service));
  const replica = new ReplicaService(game, service);
  const fusion = new FusionService(game, service, game.pack.fusion);
  mods.set(game, { service, founding, org, treasury, fiefs, upkeep, quota, loan, replica, fusion, hooks: service.hooks });
  // 任务 21：仿制型舰船只限所属玩家势力成员驾驶
  game.fitting.canBoard = async (q, charId, shipId) => replica.canUse(q, charId, await shipReplicaOf(q, shipId));
  game.fitting.canUseTechnology = (q, charId, polity) => replica.canUse(q, charId, polity);
  game.assets.canUseTechnology = (q, charId, polity) => replica.canUse(q, charId, polity);

  // —— 任务 6 挂接：分封 / 收回 / 贡赋费率、附庸退出与势力结束的清理、势力窗口补充字段 ——
  const hooks = service.hooks;
  hooks.fiefAction = (charId, req) => fiefs.action(charId, req);
  const defaultVassalLeave = hooks.onVassalLeave;
  hooks.onVassalLeave = async (q, factionId, key, corpId) => {
    const done = await defaultVassalLeave(q, factionId, key, corpId);
    await FR6.deleteQuota(q, factionId, corpId);
    await FR6.clearQuotaFleets(q, factionId, corpId, game.now());
    return () => {
      done?.();
      service.push(factionId, ['quota']);
    };
  };
  const defaultNationEnd = hooks.onNationEnd;
  hooks.onNationEnd = async (q, factionId, key, reason) => {
    const done = await defaultNationEnd(q, factionId, key, reason);
    await FR6.deleteQuotasOfFaction(q, factionId);
    await FR6.clearQuotaFleets(q, factionId, null, game.now());
    await FR6.endLoansOfFaction(q, factionId, game.now());
    return done;
  };
  hooks.viewExtras = (q, factionId) => upkeep.viewExtras(q, factionId);
  // 星球开发：势力直辖星球（税收进金库、维持物资走势力仓库、领袖 / 军需开发）、封臣游戏币贡赋随税收转金库
  const dev = territoryOf(game).planetDev;
  if (dev) {
    dev.hooks.directRule = (q) => fiefs.directRule(q);
    dev.hooks.directDeveloper = (q, charId, planetId) => fiefs.directDeveloper(q, charId, planetId);
    dev.hooks.directPlanets = (q, charId) => fiefs.directPlanets(q, charId);
    dev.hooks.spendDevelopmentPool = (q, charId, factionId, points, id) => fiefs.spendDevelopmentPool(q, charId, factionId, points, id);
    dev.hooks.onDirectDevelopmentStarted = (factionId, funded) => service.push(factionId, funded ? ['development', 'treasury', 'warehouse', 'pool'] : ['development', 'treasury', 'warehouse']);
    dev.hooks.onDevelopmentChanged = (factionId) => service.push(factionId, ['development']);
    dev.hooks.afterTax = (q, keeper, byPlanet) => fiefs.afterTax(q, keeper, byPlanet);
  }
  // 船坞招募的兵力上限（直属 = 上限 − 配额；配额招募 = 该军团的配额）
  militaryOf(game).shipyard.forceLimitOf = (q, factionId, quotaCorpId) => upkeep.limitOf(q, factionId, quotaCorpId);

  // 势力核心的建国专属条件（建筑模块已先登记）
  founding.attach();
  // 超级船坞在线时势力核心燃料 +30/小时（4.9）
  structuresOf(game).extraFuelPerHour = (row) => {
    if (row.type_key !== game.pack.nation.coreStructureType) return 0;
    const f = [...service.cache.values()].find((x) => x.status === 'active' && x.core_structure_id === row.id);
    return f?.super_shipyard_state === 'online' ? (game.pack.structureTypes[game.pack.nation.superShipyardStructureType]?.fuelPerHour ?? 0) : 0;
  };

  game.registerHandler(MsgType.NationQuery, async (ss, p) => reply(await service.view(ss.characterId, (p as NationQueryRequest | undefined)?.factionId)), { readOnly: true });
  game.registerHandler(
    MsgType.NationFoundPreview,
    async (ss, p) => {
      await territoryOf(game).ensureInitialized();
      return reply(await founding.preview(ss.characterId, Number((p as unknown as NationFoundPreviewRequest)?.planetId)));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.PlayerFactionAction, async (ss, p) => {
    // 任务 21：仿制研发（replicaList / replicaStart { shipType } / replicaInvest { projectId }）
    const r = p as unknown as PlayerFactionActionRequest | undefined;
    if (r?.action === 'replicaList') return reply(await replica.list(ss.characterId));
    if (r?.action === 'replicaStart') return reply(await replica.start(ss.characterId, String(r.shipType ?? ''), r.useContributionPool === true));
    if (r?.action === 'replicaInvest') return reply(await replica.invest(ss.characterId, Number(r.projectId)));
    if (r?.action === 'replicaRecall') return reply(await replica.recall(ss.characterId, Number(r.itemId)));
    if (r?.action === 'replicaCheckout' || r?.action === 'replicaReturn') return reply(await replica.moveTechnology(ss.characterId, Number(r.itemId), r.action === 'replicaCheckout'));
    if (r?.action === 'fusionList') return reply(await fusion.list(ss.characterId));
    if (r?.action === 'fusionResearch') return reply(await fusion.research(ss.characterId, r));
    return reply(await org.action(ss.characterId, p as unknown as PlayerFactionActionRequest));
  });
  game.registerHandler(MsgType.NationMembership, async (ss, p) => {
    const req = p as unknown as NationMembershipRequest;
    return reply(await org.membership(ss.characterId, req));
  });
  game.registerHandler(MsgType.NationTreasury, async (ss, p) => reply(await treasury.treasury(ss.characterId, p as unknown as NationTreasuryRequest)));
  game.registerHandler(MsgType.NationWarehouse, async (ss, p) => reply(await treasury.warehouse(ss.characterId, p as unknown as NationWarehouseRequest)));
  game.registerHandler(MsgType.ForceQuotaApply, async (ss, p) => reply(await quota.handle(ss.characterId, p as unknown as ForceQuotaApplyRequest)));
  game.registerHandler(MsgType.FleetLoan, async (ss, p) => reply(await loan.handle(ss.characterId, p as unknown as FleetLoanRequest)));

  game.events.on('structureChanged', (e) => service.track(founding.onStructureChanged(e)).then(() => undefined));
  // 别的模块结束了玩家势力（招安并入，任务 9）：刷新缓存
  game.events.on('nationChanged', async (e) => {
    if (e.changed.includes('status')) await service.reload();
  });
  game.events.on('controlChanged', (e) => service.track(org.onControlChanged(e)).then(() => undefined));
  // 任务 21：研究数据来源——攻占 NPC 星球（科研开发等级 × 100）、成员在战斗里击毁专属舰（兵力点 × 10），直接进势力仓库
  game.events.on('controlChanged', (e) => {
    if (e.level !== 'planet' || !e.from || !isNpcFactionKey(e.from) || !e.to) return;
    const id = playerFactionIdOf(e.to);
    if (id == null) return;
    void service.track(
      game.db.tx(async (q) => {
        const [st] = await devStates(q, [e.targetId]);
        await replica.grantData(q, id, e.from as FactionKey, (st?.levels.res ?? 0) * DATA_PER_RES_LEVEL, game.now());
      }),
    );
  });
  game.events.on('battleEnded', (e) => {
    void service.track(
      (async () => {
        const r = await reportById(game.db, e.reportId);
        if (!r) return;
        const [a, b] = r.payload.sides;
        await game.db.tx(async (q) => {
          for (const [mine, theirs] of [
            [a, b],
            [b, a],
          ] as const) {
            const data = replica.killData(theirs.losses);
            if (!data.size) continue;
            const pfs = new Set<number>();
            for (const o of mine.ownerIds) {
              if (o < 0) continue;
              const c = await service.memberCtx(q, o);
              if (c) pfs.add(c.faction.id);
            }
            for (const id of pfs) for (const [f, qty] of data) await replica.grantData(q, id, f, qty, game.now());
          }
        });
      })(),
    );
  });

  // 开服：载入缓存；停机期间完成或被毁的部署补处理（建筑模块的开服结算在前）
  game.onBoot('nationBoot', async () => {
    // 招安并入前的收尾挂到外交与战争模块（它在本模块之后登记，开服时再挂）
    warOf(game).treaty.hooks.beforeAmnesty.push((q, ctx) => reclaimFactionTechnology(game, q, {
      ...ctx, refundInsurance: (txn, ship, at) => insuranceOf(game).refundRecall(txn, ship, at),
    }));
    warOf(game).treaty.hooks.beforeAmnesty.push((q, ctx) => org.beforeAmnesty(q, ctx.nationId, ctx.at));
    await territoryOf(game).ensureInitialized();
    await service.reload();
    await replica.restoreEquipmentOriginals();
    await founding.scan();
    await org.shipyardsDue(game.now());
  });
  game.scheduler.every('nationTick', NATION_TICK_MS, async () => {
    await founding.scan();
    await org.shipyardsDue(game.now());
  });
  // 任务 6：领袖收回到期、配额周费、借用日费
  game.scheduler.every('nationFief', REVOKE_SCAN_MS, async () => {
    await fiefs.revokesDue(game.now());
    await quota.renewDue(game.now());
    await loan.renewDue(game.now());
  });
  game.events.on('daily', async ({ day }) => {
    await upkeep.settle(day);
  });
}
