import type { GameServer } from '../game';

/**
 * 合同与悬赏模块（M2 任务 8实现）。
 * 在 register 里向 GameServer 登记：消息处理器（game.registerHandler）、事件订阅（game.events.on）、
 * 定时任务（game.scheduler.every / daily）、开服任务（game.onBoot）。
 * 计划内容：ContractQuery 等 330～338；每 10 s settleDue；订阅 shipDestroyed 付悬赏、检查被毁货箱。
 */
export function register(game: GameServer): void {
  void game; // 任务 1 只留空壳
}
