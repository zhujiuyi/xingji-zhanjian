import type { TrainingSource } from '@xj/shared/skills/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

/**
 * 技能模块接口约定（任务 5 实现，任务 8～14 调用）。任务 5 可以追加方法，不改已有签名。
 * 实现方式同 M3：`register` 里建服务放进 WeakMap，导出 `skillsOf(game)` 取用。
 */
export interface SkillsApi {
  /** 角色某技能的已完成等级（没学为 0）。任务 8 用它替换 M2、M3 的“统一按 3 级” */
  levelOf(charId: number, skillKey: string): Promise<number>;
  /** 角色全部技能等级（key → 等级，没学的不出现） */
  levels(charId: number): Promise<Record<string, number>>;
  /**
   * 在调用方事务里给储备池加游玩训练点（写训练点流水）；计周上限的来源按周上限和储备池上限截断，返回实际入账点数。
   * 任务奖励、站点、扫描、采矿等都走这里，保证和发奖励在同一事务（`mission reward paid once`）。
   */
  grantPoints(q: Queryable, charId: number, amount: number, source: TrainingSource, ref?: { type: string; id: number }): Promise<number>;
}

/**
 * 技能模块（M4 任务 5）：技能书注入、技能队列（50 项、前置检查、暂停、排序）、现实时间训练（离线照常）、
 * 闲置时间点、储备池与手动注入、游戏币速训（S06）、技能书购买（S05）、周重置、新角色起步技能、SkillUpdate 推送。
 * 消息 SkillsQuery 400 ～ ImplantInstall 408。任务 1 只登记空壳。
 */
export function register(game: GameServer): void {
  void game;
}
