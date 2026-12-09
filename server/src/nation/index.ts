import type { GameServer } from '../game';

/**
 * 玩家势力模块（M6 任务 5、6）：建国（势力核心部署条件、带地叛乱警报、完成事务与换算）、组织（成员与附庸军团、职务、禅让、解散、瓦解与流亡）、
 * 金库与额度、公共贡献库、势力仓库与兑换（nationService、founding、org、treasury*，任务 5）；分封与 24 小时收回、贡赋费率、维持费 S11 与欠款、
 * 兵力上限与配额、借用舰队、贡献雇佣（fief、upkeep、quota、loan*，任务 6）。
 * 消息 NationQuery 500 ～ FleetLoan 507；推送 NationUpdate 250；事件 nationFounded、nationChanged。
 * 两个任务按文件前缀分开，互相只通过服务接口调用；GM 子命令写在本目录 gm.ts（tools/gmM6.ts 按前缀分派）。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
