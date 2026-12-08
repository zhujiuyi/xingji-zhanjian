import type { GameServer } from '../game';

/**
 * 精炼与制造模块（M2 任务 5实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：IndustryQuery / Start / Cancel、RefineQuote / RefineItems（340～344）；每 10 s completeDue。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
