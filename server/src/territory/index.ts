import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import type { FiefReturnRequest, PlanetInfoQueryRequest, TerritoryMapQueryRequest, TerritorySettingsRequest } from '@xj/shared/territory/types';
import type { GameServer, Reply } from '../game';
import { registerAuction, type AuctionService } from './auction';
import { registerControl, type ControlService } from './control';
import { FiefService } from './fiefService';
import { registerNobles, type NobleService } from './nobleService';
import { registerPlanetDev, type PlanetDevService } from './planetDevService';
import { registerTribute, type TributeService } from './tributeService';

export { FiefService, TerritoryIndex, planetsUnder, type CorpCtx, type FiefChange, type FiefHolder, type FiefAssignReason, type FiefReleaseReason } from './fiefService';
export type { FiefRow, NobleRow, PlanetStateRow, TerritorySettingsRow } from './repo';
export { planWorldInit, type WorldInitReport } from './worldInit';
export { PlanetDevService, PLANET_DEV_DUE_SCAN_MS, PLANET_TAX_SETTLE_MS, type PlanetDevChange } from './planetDevService';
export { AUCTION_TICK_MS, AuctionService, ESCROW_OWNER, checkAuctionEscrow, type AuctionEscrowAlert } from './auction';
export { NOBLE_TICK_MS, NobleService, type NobleOrderView, type NoblePlanView, type NoblePromotionReport, type NobleTickReport } from './nobleService';
export { NOBLE_NPC_TIER } from './nobleRepo';
export { controlOf, ControlService, SECURITY_RESTORE_SCAN_MS, type ControlChangedEvent, type ControlUpdate } from './control';
export { tributeOf, chainFromIndex, type TributeFlow, type TributeLord, type TributeWeekReport } from './tributeService';

/** 领地模块对外提供的服务（任务 5 建；任务 6、9、10、11 往这里挂自己的服务，只追加字段） */
export interface TerritoryModule {
  /** 封地归属、层级、持有上限、星球信息、领地仓库与设置（任务 5） */
  fiefs: FiefService;
  /** 确认开服补生成已完成（没完成就现在生成）。weekly / onBoot 监听在读封地、星球状态前先 await；不能在事务里调用 */
  ensureInitialized(): Promise<void>;
  /** 封地竞拍、托管、贵族出价（任务 6） */
  auction?: AuctionService;
  /** 贡赋、层级与收回（任务 9） */
  tribute?: TributeService;
  /** 星球开发、维持、人口税收、科研数据、加成与防御查询（任务 10） */
  planetDev?: PlanetDevService;
  /** NPC 贵族经营：开发采购单、升降级、虚拟贡献（任务 11） */
  nobles?: NobleService;
  /** M6 领土控制层与安全等级（M6 任务 4；同 controlOf(game)） */
  control?: ControlService;
}

const mods = new WeakMap<GameServer, TerritoryModule>();

/** 取领地模块（其他模块、测试、GM 命令用） */
export function territoryOf(game: GameServer): TerritoryModule {
  const m = mods.get(game);
  if (!m) throw new Error('领地模块还没有登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 领地模块（M5 任务 5、6、9、10、11）：星球状态与开服补生成（worldInit）、封地归属与上级链、持有当量与上限、领地仓库与设置
 * （fiefService，任务 5）；每周拍卖、出价托管、防卡秒、截止结算、NPC 贵族出价（auction*，任务 6）；每周贡赋、逐级留存、欠缴收回
 * （tribute*，任务 9）；星球开发、维持、人口税收 F07、科研数据、加成查询（planetDev*，任务 10）；NPC 贵族经营（noble*，任务 11）。
 * 消息 TerritoryQuery 470 ～ TerritorySettings 478、PlanetDevQuery 480、PlanetDevelop 481；推送 TerritoryUpdate 240。
 * 四个任务按文件前缀分开，互相只通过 fiefService 的接口调用。
 *
 * 开服补生成：登记在审计之后，审计的开服补跑维护可能先发 weekly；所以 weekly 等监听先 `await territoryOf(game).ensureInitialized()`。
 */
export function register(game: GameServer): void {
  const fiefs = new FiefService(game);
  const mod: TerritoryModule = { fiefs, ensureInitialized: () => fiefs.ensureInitialized() };
  mods.set(game, mod);

  // —— 任务 5：开服补生成、查询、设置、退还 ——
  game.onBoot('territoryWorldInit', () => fiefs.ensureInitialized());
  // —— M6 任务 4：领土控制层（开服补生成之后补写控制者；ensureInitialized 一并确认） ——
  mod.control = registerControl(game, () => fiefs.ensureInitialized());
  mod.ensureInitialized = () => mod.control!.ensureInitialized();
  game.registerHandler(
    MsgType.TerritoryQuery,
    async (ss) => {
      await fiefs.ensureInitialized();
      return reply(await fiefs.territoryView(game.db, ss.characterId));
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.PlanetInfoQuery,
    async (_ss, p) => {
      await fiefs.ensureInitialized();
      const info = await fiefs.planetInfo(game.db, Number((p as unknown as PlanetInfoQueryRequest)?.planetId));
      return info ? reply(info) : { err: { code: 'INVALID_INPUT', params: { field: 'planetId' } } };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.TerritoryMapQuery,
    async (_ss, p) => {
      await fiefs.ensureInitialized();
      const rid = (p as unknown as TerritoryMapQueryRequest)?.regionId;
      return reply(await fiefs.mapView(game.db, rid == null ? undefined : Number(rid)));
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.FiefReturn, async (ss, p) => reply(await fiefs.returnFief(ss.characterId, Number((p as unknown as FiefReturnRequest)?.fiefId))));
  game.registerHandler(MsgType.TerritorySettings, async (ss, p) => reply(await fiefs.updateSettings(ss.characterId, (p ?? {}) as unknown as TerritorySettingsRequest)));

  // —— 任务 6：AuctionQuery 473、AuctionBid 474、weekly 批次、截止扫描与贵族跟价、停机顺延 ——
  mod.auction = registerAuction(game, fiefs, { beforeWeeklyBatch: async (w) => mod.tribute?.settleWeek(w) });
  // —— 任务 9：TributeQuery 475、TributePay 476、weekly 账单 ——
  registerTribute(game, mod);
  // —— 任务 10：PlanetDevQuery 480、PlanetDevelop 481、完工扫描、每小时税收、daily 维持与科研 ——
  mod.planetDev = registerPlanetDev(game, fiefs);
  // —— 任务 11：贵族开发采购单（每分钟）、fiefChanged 降级、daily 升级、weekly 虚拟贡献 ——
  mod.nobles = registerNobles(game, mod);
}
