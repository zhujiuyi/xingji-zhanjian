import type { GameServer } from '../game';

/**
 * 军团模块（M4 任务 7）：创建（勋士以上、效忠势力、S15 创建费）、申请与邀请、预备役、职位与权限（8.2）、
 * 机库分部和存取权限（8.3）、钱包分部和流水（8.4）、贡献池（8.5）、招募公告（8.6）、解散（8.8）。
 * 消息 CorpQuery 450 ～ CorpDisband 459。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
