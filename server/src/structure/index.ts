import type { Fail } from '@xj/shared/protocol/errors';
import type { StructureQueryRequest } from '@xj/shared/structure/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { listeningAlert } from './listeningAlerts';
import { registerPlayerStations } from '../universe/playerStations';
import { attachHost, StructureService } from './structureService';

export { StructureService, structurePermsOf, defaultRules, defaultSettings, STRUCTURE_MINING_LOC, type StructurePerms, type PlayerStationInfo, type StructureDeployCtx, type StructureDeployHook } from './structureService';

const mods = new WeakMap<GameServer, StructureService>();

/** 取建筑服务（测试、GM 命令、其他模块用） */
export function structuresOf(game: GameServer): StructureService {
  const m = mods.get(game);
  if (!m) throw new Error('建筑模块未登记');
  return m;
}

const reply = <T>(r: Fail | T): Reply =>
  r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string' ? { err: r as Fail } : { err: null, payload: r ?? {} };

/**
 * 玩家建筑模块（M5 任务 8）：部署读条与设施位、部署中受击与被毁、燃料扣减与低功率、7 天自毁、拆除与转让、
 * 建筑实体进实时模拟（血量、炮台自动交战、交战规则）、监听站视野接口、采矿设施产出。
 * 玩家空间站服务（停靠、市场、工程中心、精炼厂等）由任务 12 挂接到现有模块（接口见 StructureService.playerStations / canDock）。
 * 消息 StructureQuery 490 ～ StructureMiningTake 497；推送 StructureUpdate 241。
 */
export function register(game: GameServer): void {
  const s = new StructureService(game);
  mods.set(game, s);
  attachHost(game, s);

  game.registerHandler(MsgType.StructureQuery, async (ss, p) => {
    const req = (p ?? {}) as StructureQueryRequest;
    if (req.grantorId != null) return reply(await s.delegatedList(ss.characterId, req.grantorId, req.structureId));
    return reply(await s.query(ss.characterId, req));
  }, { readOnly: true });
  game.registerHandler(MsgType.StructureSlotsQuery, async (ss, p) => reply(await s.slots(ss.characterId, Number((p as { planetId?: number })?.planetId))), { readOnly: true });
  game.registerHandler(MsgType.StructureDeploy, async (ss, p) => reply(await s.deploy(ss.characterId, p as never)));
  game.registerHandler(MsgType.StructureManage, async (ss, p) => reply(await s.manage(ss.characterId, p as never)));
  game.registerHandler(MsgType.StructureFuel, async (ss, p) => reply(await s.fuel(ss.characterId, p as never)));
  game.registerHandler(MsgType.StructureUnanchor, async (ss, p) => reply(await s.unanchor(ss.characterId, Number((p as { structureId?: number })?.structureId))));
  game.registerHandler(MsgType.StructureTransfer, async (ss, p) => reply(await s.transfer(ss.characterId, p as never)));
  game.registerHandler(MsgType.StructureMiningTake, async (ss, p) => reply(await s.miningTake(ss.characterId, p as never)));

  // 开服：读缓存、补算停机期间的燃料与读条、给已激活的星系补摆建筑
  game.onBoot('structureBoot', () => s.boot());
  // 任务 12：玩家空间站登记进空间站表（停靠、市场、工业、办公室），开服在 structureBoot 之后登记
  registerPlayerStations(game, s);
  // 每 10 s 结算到期的建筑（部署 / 拆除完成、每 60 s 燃烧、采矿、自毁）
  game.scheduler.every('structureTick', 10_000, () => s.settleDue(game.now()));
  game.events.on('fleetArrived', (arrival) => listeningAlert(game, s, arrival));
  // 星系卸载前把模拟里的血量写库
  const prevUnload = game.universe.onBeforeUnload;
  game.universe.onBeforeUnload = async (sys) => {
    if (prevUnload) await prevUnload(sys);
    await s.flushHp(sys);
  };
  // 成员、声望标记变化：刷新炮台交战规则用的关系缓存
  game.events.on('corpChanged', () => s.reloadRelations());
  game.events.on('contactChanged', () => s.reloadRelations());
}
