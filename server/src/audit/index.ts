import type { GameServer } from '../game';

/**
 * 审计与每日维护模块（M2 任务 9实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：daily 05:00 UTC 每日维护（发 daily 事件 → 审计 → 写 last_daily_day）。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
