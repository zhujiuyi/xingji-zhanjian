import type { GameServer } from '../game';

/**
 * 经济底座模块（M2 任务 3实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：托管钱包（moveMoney）、流水代码、钱包查询（WalletQuery = 350）、修理定价（RepairQuote = 351、RepairShip 收费）、交易冻结。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
