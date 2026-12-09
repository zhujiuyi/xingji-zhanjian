import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { bindMiningSkill } from '../space/mining';
import { worldEventOf } from '../worldEvent/index';
import { BeltState } from './beltState';
import { MiningService } from './miningService';

export { BeltState } from './beltState';
export { asteroidRef, MiningService } from './miningService';

const services = new WeakMap<GameServer, MiningService>();

/** 取采矿服务（测试、GM 命令用）。 */
export function miningOf(game: GameServer): MiningService {
  const s = services.get(game);
  if (!s) throw new Error('采矿模块还没有登记');
  return s;
}

/**
 * 采矿模块（M2 任务 4）：
 * - 星系激活时按 asteroid_state 摆放小行星（Universe.minedOf）；舰船放进模拟时读舱位用量（Universe.onShipPlaced）；
 * - harvest 事件 → 推送 AsteroidUpdate、“矿舱已满”通知，写库（MINE）；
 * - 开服读入储量记录；星系卸载时写一次储量；daily 事件恢复全部小行星带。
 */
export function register(game: GameServer): void {
  const belts = new BeltState(game.db, game.map);
  const svc = new MiningService(game, belts);
  services.set(game, svc);

  game.universe.minedOf = (beltId, idx) => belts.minedOf(beltId, idx);
  game.universe.resourceYieldOf = (systemId) => worldEventOf(game).resourceMultiplier(systemId);
  game.universe.onShipPlaced = (sys, ship, row) => {
    const pilot = row.pilot_character_id;
    if (pilot != null) bindMiningSkill(ship, () => skillsOf(game).service.levelCache.get(pilot)?.mining ?? 0);
    svc.loadHolds(sys, ship);
  };
  const prevUnload = game.universe.onBeforeUnload;
  game.universe.onBeforeUnload = async (sys) => {
    if (prevUnload) await prevUnload(sys);
    await belts.flush(sys);
  };

  game.onBoot('miningBeltState', () => svc.boot());
  game.events.on('harvest', (e) => svc.onHarvest(e));
  game.events.on('daily', () => svc.resetAll());
}
