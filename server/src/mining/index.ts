import type { GameServer } from '../game';

/**
 * 采矿模块（M2 任务 4实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：订阅 harvest 事件写库（MINE）、小行星带储量 asteroid_state、daily 事件恢复储量。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
