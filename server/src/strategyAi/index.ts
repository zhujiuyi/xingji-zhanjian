import type { GameServer } from '../game';

/**
 * 战略 AI 模块（M6 任务 18，工程决定 16～18、拍板 5）：世界快照、国力与战争储备（npc_faction_state）、实力评分快照（strength_snapshot）、
 * 候选行动与打分（紧迫度 × 价值 × 性格 × 派系 × 议会恒 1）、兵力分配与调动、防守增援、收复失地、补员、边境战役、讨伐（规模、频率、预警集结、
 * 难度递增）、主动宣战、和谈与招安的重大决策、开拓无主区、全面战争、迁都、亡国与复国、贵族被攻灭与补充、日志与 GM 暂停。
 * 随机一律用“势力 + 轮次”做种子。GM 子命令（ai-report、ai-pause 等）写在本目录 gm.ts。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
