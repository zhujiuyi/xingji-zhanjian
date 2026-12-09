import type { GameServer } from '../game';

/**
 * 星球攻占模块（M6 任务 7）：行星护盾与发生器、轨道炮台（实时实体与数值结算里的“静态中队”）、回充与重建、守方加成、
 * 占领装置部署与推进、随军装置与“围攻”指令、进度衰减、易主事务（只执行一次）、首府连带、无主星球原住守卫与 7 天窗口、开疆拓土、
 * 停机暂停顺延（工程决定 8、9）。消息 SiegeQuery 520、CaptureDeviceDeploy 521；推送 SiegeUpdate 252；事件 captureProgress
 * （易主通过任务 4 的控制层发 controlChanged）。GM 子命令写在本目录 gm.ts。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
