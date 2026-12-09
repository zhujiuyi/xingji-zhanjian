import type { GameServer } from '../game';

/**
 * 外交与战争模块（M6 任务 9、19）：外交关系、宣战与准备期、战争分数与厌战度、和谈与和约执行、招安、结盟与附庸势力、军团宣战
 * （diplomacy、warState、treaty、corpWar*，任务 9）；征召令、频率限制、到场判定、免役金 S14、不响应的欠缴与声望（conscription*，任务 19）。
 * 消息 DiplomacyQuery 510 ～ CorpWarAction 514、ConscriptionQuery 525、ConscriptionRespond 479；推送 WarUpdate 251；
 * 事件 diplomacyChanged、warScored、warEnded、conscriptionIssued。
 * GM 子命令写在本目录 gm.ts（tools/gmM6.ts 按前缀分派）。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
