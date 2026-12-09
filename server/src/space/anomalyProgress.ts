import type { Vec3 } from '@xj/shared/math/vec3';

/** 实例、波次及出场位置共同确定同一可领取奖励的单位。 */
export interface AnomalyUnitIdentity {
  id: number;
  wave: number;
  key: string;
}

export interface AnomalyReinforcement {
  key: string;
  npcKey: string;
  pos: Vec3;
  elite: boolean;
}

/** 一次模拟步中的持久化事实。defeats 存在时表示本波已退场。 */
export interface AnomalyProgress {
  id: number;
  wave: number;
  reinforcements: AnomalyReinforcement[];
  escaped: string[];
  defeats?: string[];
}
