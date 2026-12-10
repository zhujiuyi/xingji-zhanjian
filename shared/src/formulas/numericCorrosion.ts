import type { DamageVector } from '../config/types';

const TICKS = 8;
const MAX_ETCH_STACKS = 5;
const ETCH_DURATION_S = 15;
const ARMOR_RESIST_LOSS_PER_STACK = 0.03;

export interface NumericCorrosionHull {
  s: number;
  overShield?: number;
  corrosionEtch?: { stacks: number; until: number };
}

export interface NumericCorrosionImpact {
  /** 使用数值战斗的中队编号和舰船 battleSlot，目标在另一侧。 */
  from: number;
  to: number;
  side: 0 | 1;
  sourceOwnerId: number | null;
  sourceSlot?: number;
  targetSlot: number;
}

export interface NumericCorrosionEffect extends NumericCorrosionImpact {
  at: number;
  remaining: number;
  amount: number;
}

export interface NumericCorrosionState {
  corrosion?: NumericCorrosionEffect[];
}

/** 腐蚀炮塔命中时调用。按本次伤害结算前的护盾状态叠加蚀损。 */
export function startNumericCorrosion(state: NumericCorrosionState, hull: NumericCorrosionHull,
  impact: NumericCorrosionImpact, damage: DamageVector, at: number): DamageVector {
  if (damage.cor <= 0) return damage;
  if (hull.s === 0 && (hull.overShield ?? 0) === 0) {
    const previous = hull.corrosionEtch;
    const stacks = previous && previous.until > at ? previous.stacks : 0;
    hull.corrosionEtch = { stacks: Math.min(MAX_ETCH_STACKS, stacks + 1), until: at + ETCH_DURATION_S };
  }
  const effects = state.corrosion ??= [];
  effects.push({ ...impact, at: at + 1, remaining: TICKS, amount: damage.cor * 0.4 / TICKS });
  return { ...damage, cor: damage.cor * 0.6 };
}

/** 对已计入其他加成的单项装甲抗性应用蚀损。 */
export function resistanceAfterArmorEtch(hull: NumericCorrosionHull, armorResistance: number, at: number): number {
  const etch = hull.corrosionEtch;
  if (!etch || etch.until <= at) return armorResistance;
  return Math.max(0, armorResistance - etch.stacks * ARMOR_RESIST_LOSS_PER_STACK);
}

/** 落地到期跳伤。回调返回 false 表示该舰已离场或被摧毁，余下跳伤随即取消。 */
export function tickNumericCorrosion(state: NumericCorrosionState, at: number,
  applyTick: (effect: Readonly<NumericCorrosionEffect>, damage: DamageVector) => boolean): void {
  const effects = state.corrosion;
  if (!effects) return;
  let keep = 0;
  for (const effect of effects) {
    while (effect.at <= at && effect.remaining > 0) {
      if (!applyTick(effect, { kin: 0, therm: 0, exp: 0, cor: effect.amount })) {
        effect.remaining = 0;
        break;
      }
      effect.at++;
      effect.remaining--;
    }
    if (effect.remaining > 0) effects[keep++] = effect;
  }
  effects.length = keep;
  if (!keep) delete state.corrosion;
}
