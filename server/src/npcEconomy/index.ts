import type { GameServer } from '../game';

/**
 * NPC 经济模块（M6 任务 17，工程决定 19、拍板 7）：经济大类与物品映射、每个 NPC 势力每个星域一个物资库与目标库存、
 * 每小时结算 6 步（矿业、工厂、消耗、物流与商船队、短缺率、采购合同）、战争消耗与战损补充、经济事件（补给危机、海盗封锁）、
 * NPC 商人按 5.6 接入短缺率和库存（market/npcTrader.ts 的接入点）、物价指数、国力物资项。
 * 消息 PriceIndexQuery 532、ProcurementQuery 533；事件 economyHourly。GM 子命令写在本目录 gm.ts。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
