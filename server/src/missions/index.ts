import type { GameServer } from '../game';

/**
 * 任务模块（M4 任务 9 核心、任务 12 模板与故事线、任务 14 教程链）：代理人、任务实例（存库，重启恢复）、
 * 接 / 拒 / 放弃 / 失败 / 自动完成、时限、押金、奖励（F02 游戏币、贡献、训练点、物品、部门声望，只发一次）、
 * 每日委托与每周军令、首次指引、追踪器、MissionUpdate 推送。
 * 消息 MissionsQuery 420 ～ TutorialEvent 431。任务 1 只登记空壳。
 *
 * 目录约定：核心放本目录；14 种模板放 `templates/`（任务 12）；故事线 `storyline*.ts`（任务 12）；教程 `tutorial*.ts`（任务 14）。
 */
export function register(game: GameServer): void {
  void game;
}
