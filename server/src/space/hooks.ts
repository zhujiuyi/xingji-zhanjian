import type { StarSystem } from './starSystem';

/** 每步挂进来的逻辑（NPC AI、异常空间）。 */
export interface AiHooks {
  /** 移动之前：AI 决策、下达移动和开火指令 */
  beforeMove?(sys: StarSystem, dt: number): void;
  /** 战斗结算之后：刷波次、计时 */
  afterCombat?(sys: StarSystem, dt: number): void;
}
