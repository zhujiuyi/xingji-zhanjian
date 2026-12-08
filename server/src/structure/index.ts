import type { GameServer } from '../game';

/**
 * 玩家建筑模块（M5 任务 8）：部署读条与设施位、部署中受击与被毁、燃料扣减与低功率、7 天自毁、拆除与转让、
 * 建筑实体进实时模拟（血量、炮台自动交战、交战规则）、监听站视野接口、采矿设施产出。
 * 玩家空间站服务（停靠、市场、工程中心、精炼厂等）由任务 12 挂接到现有模块。
 * 消息 StructureQuery 490 ～ StructureMiningTake 497；推送 StructureUpdate 241。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
