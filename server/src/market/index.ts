import type { GameServer } from '../game';

/**
 * 市场与 NPC 商人模块（M2 任务 6、7实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：MarketQuery 等 320～326；每 10 s expireDue；NPC 每 15 分钟回补；价格历史每小时聚合、daily 收日线。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
