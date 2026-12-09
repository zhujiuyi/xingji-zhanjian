import type { GameServer } from '../game';

/**
 * NPC 势力军队模块（M6 任务 16，工程决定 15、拍板 2、3）：星球驻军值（planet_garrison）与目标、驻军参与数值结算和实时临时刷出、
 * 机动舰队与近卫舰队（fleet.owner_type = npcFaction）、NPC 指挥官（每势力 20 名）、边境据点实体与守军、讨伐舰队编组接口、
 * 补员需求（交给 NPC 经济的物资库）、开服补生成（表为空才生成一次）。事件 garrisonChanged。
 * GM 子命令写在本目录 gm.ts。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
