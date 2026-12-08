import type { GameServer } from '../game';

/**
 * 领地模块（M5 任务 5、6、9、10、11）：星球状态与开服补生成（worldInit）、封地归属与上级链、持有当量与上限、领地仓库与设置
 * （fiefService，任务 5）；每周拍卖、出价托管、防卡秒、截止结算、NPC 贵族出价（auction*，任务 6）；每周贡赋、逐级留存、欠缴收回
 * （tribute*，任务 9）；星球开发、维持、人口税收 F07、科研数据、加成查询（planetDev*，任务 10）；NPC 贵族经营（noble*，任务 11）。
 * 消息 TerritoryQuery 470 ～ TerritorySettings 478、PlanetDevQuery 480、PlanetDevelop 481；推送 TerritoryUpdate 240。
 * 四个任务按文件前缀分开，互相只通过 fiefService 的接口调用。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
