import type { FactionKey } from '@xj/shared/config/types';
import type { AgentDept, ContributionSource } from '@xj/shared/faction/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

/**
 * 势力模块接口约定（任务 6 实现，任务 7、9、12、14 调用）。任务 6 可以追加方法，不改已有签名。
 * 实现方式同 M3：`register` 里建服务放进 WeakMap，导出 `factionOf(game)` 取用。
 */
export interface FactionApi {
  /** 当前效忠的势力（自由人为 null；未初始化的新角色按出身势力） */
  loyaltyOf(charId: number): Promise<FactionKey | null>;
  /** 在当前效忠势力的爵位级 0～7（自由人为 −1） */
  rankOf(charId: number): Promise<number>;
  /**
   * 在调用方事务里给当前效忠势力加贡献（累计和可用同步增加，写贡献流水，检查晋升；晋升通知在提交后发）。
   * 自由人不获得贡献，返回 0；否则返回实际入账点数。
   */
  grantContribution(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<number>;
  /** 在调用方事务里扣可用贡献（不足返回 false、不做改动），写贡献流水 */
  spendAvailable(q: Queryable, charId: number, amount: number, source: ContributionSource, ref?: { type: string; id: number }): Promise<boolean>;
  /** 部门声望增减（0～10 截断），在调用方事务里 */
  addDeptStanding(q: Queryable, charId: number, faction: FactionKey, dept: AgentDept, delta: number): Promise<void>;
  /** 势力声望增减（−10～+10 截断），在调用方事务里 */
  addFactionStanding(q: Queryable, charId: number, target: FactionKey | 'wanxiang', delta: number): Promise<void>;
}

/**
 * 势力模块（M4 任务 6）：效忠、转投与退籍（30 天冷却、冻结与恢复）、贡献两个账户和流水、爵位自动晋升、
 * 势力商店（扣可用贡献 + S07）、物资捐献（周上限、估价取低）、部门声望与势力声望、按爵位的雇佣上限、专属舰蓝图发放。
 * 消息 FactionQuery 410 ～ FactionLeave 417。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
