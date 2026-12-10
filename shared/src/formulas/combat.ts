import type { DamageType, DamageVector } from '../config/types';

/** 远程维修每秒对同一目标同一层的总上限，按该层最大血量计。 */
export const REMOTE_REPAIR_FRACTION_PER_SECOND = 0.04;

/** 锁定时间 = 基准锁定时间 × √(100 / 目标信号)，取值范围 [1 s, 60 s]（2.4）。 */
export function lockTime(lockTimeBase: number, targetSig: number): number {
  const t = lockTimeBase * Math.sqrt(100 / Math.max(1, targetSig));
  return Math.min(60, Math.max(1, t));
}

export interface TurretShot {
  distance: number;
  optimal: number;
  falloff: number;
  tracking: number;
  weaponSig: number;
  targetSig: number;
  /** 角速度 rad/s = 相对速度垂直于视线的分量 / 距离 */
  angularVelocity: number;
}

/** 炮塔命中率 P = P距离 × P追踪（5.4）。 */
export function turretHitChance(s: TurretShot): number {
  let pRange: number;
  if (s.distance <= s.optimal) pRange = 1;
  else if (s.distance <= s.optimal + 2 * s.falloff) pRange = 1 - (0.5 * (s.distance - s.optimal)) / s.falloff;
  else pRange = 0;
  const tEff = (s.tracking * s.targetSig) / s.weaponSig;
  const pTrack = tEff > 0 ? 1 / (1 + (s.angularVelocity / tEff) ** 2) : 0;
  return Math.max(0, pRange) * pTrack;
}

/** 导弹伤害系数 = min(1, 信号/爆炸半径) × min(1, √(爆炸速度/目标速度))；目标静止时第二项取 1（5.5）。 */
export function missileDamageFactor(
  targetSig: number,
  targetSpeed: number,
  explosionRadius: number,
  explosionVelocity: number,
): number {
  const a = Math.min(1, targetSig / explosionRadius);
  const b = targetSpeed <= 0 ? 1 : Math.min(1, Math.sqrt(explosionVelocity / targetSpeed));
  return a * b;
}

export type Layer = 'shield' | 'armor' | 'structure';
export interface LayerHp {
  shield: number;
  armor: number;
  structure: number;
}
export type Resists = Record<Layer, DamageVector>;

const DT: DamageType[] = ['kin', 'therm', 'exp', 'cor'];
const LAYERS: Layer[] = ['shield', 'armor', 'structure'];

/** 基础抗性（5.2，所有舰体相同，暂定）。 */
export const BASE_RESISTS: Resists = {
  shield: { kin: 0.1, therm: 0.2, exp: 0.3, cor: 0.5 },
  armor: { kin: 0.4, therm: 0.25, exp: 0.2, cor: 0 },
  structure: { kin: 0.15, therm: 0.15, exp: 0.15, cor: 0.15 },
};

export const scaleDamage = (d: DamageVector, k: number): DamageVector => ({
  kin: d.kin * k,
  therm: d.therm * k,
  exp: d.exp * k,
  cor: d.cor * k,
});

export const damageTotal = (d: DamageVector): number => d.kin + d.therm + d.exp + d.cor;

/**
 * 按 护盾 → 装甲 → 结构 逐层结算（5.3）。溢出时剩余的原始伤害按比例进入下一层。
 * 返回新的血量、是否击毁、实际扣除的血量合计。
 */
export function applyDamage(
  hp: LayerHp,
  resists: Resists,
  dmg: DamageVector,
): { hp: LayerHp; destroyed: boolean; dealt: number } {
  const out: LayerHp = { ...hp };
  let d = { ...dmg };
  let dealt = 0;
  for (const layer of LAYERS) {
    const eff = DT.reduce((s, k) => s + d[k] * (1 - resists[layer][k]), 0);
    if (eff <= 0) break;
    if (eff <= out[layer]) {
      out[layer] -= eff;
      dealt += eff;
      d = scaleDamage(d, 0);
      break;
    }
    const f = out[layer] / eff;
    dealt += out[layer];
    out[layer] = 0;
    d = scaleDamage(d, 1 - f);
  }
  return { hp: out, destroyed: out.structure <= 0, dealt };
}

/** 有效血量 EHP = Σ 各层血量 / (1 − 该层 4 类抗性平均值)（2.6）。 */
export function effectiveHp(hp: LayerHp, resists: Resists = BASE_RESISTS): number {
  return LAYERS.reduce((s, l) => {
    const avg = DT.reduce((a, k) => a + resists[l][k], 0) / 4;
    return s + hp[l] / (1 - avg);
  }, 0);
}
