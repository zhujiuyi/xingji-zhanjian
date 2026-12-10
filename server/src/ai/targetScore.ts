import { damageTotal, effectiveHp, missileDamageFactor, turretHitChance } from '@xj/shared/formulas/combat';
import { fittedDamage } from '@xj/shared/formulas/fitting';
import { isOffensiveEwar } from '@xj/shared/formulas/tacticalSystems';
import { dist, len } from '@xj/shared/math/vec3';
import { angularVelocity } from '../space/combat';
import type { ShipEntity } from '../space/entity';
import { isRemoteRepair, maxRangeOf } from '../space/modules';

export type Priority = 'big' | 'small' | 'support';

const CLASS_INDEX: Record<string, number> = {
  frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 4, battleship: 5,
  carrier: 6, dreadnought: 6, supercarrier: 7, titan: 7,
};

/** 主武器：取装配的第一件武器（M0 足够）。 */
export function mainWeapon(ship: ShipEntity) {
  return ship.modules.find((m) => m.type.family === 'turret' || m.type.family === 'missile')?.type;
}

/** 预计命中系数：按当前距离和速度估算（6.5）。 */
export function expectedHit(shooter: ShipEntity, target: ShipEntity): number {
  const w = mainWeapon(shooter);
  if (!w) return 0;
  const d = dist(shooter.pos, target.pos);
  if (w.family === 'turret') {
    return turretHitChance({
      distance: Math.min(d, w.optimal!),
      optimal: w.optimal!,
      falloff: w.falloff!,
      tracking: w.tracking! * shooter.fitted.weaponTrackingMult[w.size],
      weaponSig: w.weaponSig!,
      targetSig: target.fitted.attrs.signature,
      angularVelocity: angularVelocity(shooter, target),
    });
  }
  const m = w.missile!;
  return missileDamageFactor(target.fitted.attrs.signature, len(target.vel), m.explosionRadius, m.explosionVelocity);
}

/** 面板 DPS（所有武器每周期伤害 / 周期）。 */
export function panelDps(ship: ShipEntity): number {
  let s = 0;
  for (const m of ship.modules) {
    const t = m.type;
    if (!t.damage || !t.cycleTime) continue;
    s += damageTotal(fittedDamage(ship.fitted, t, t.damage)) / t.cycleTime;
  }
  return s;
}

/**
 * 目标打分（《舰船装配与战斗设计》6.5）：W优先 × W击杀 × W威胁 × W距离 × 预计命中系数。
 * M0 不算威胁项（W威胁 = 1）。命中系数下限 0.05，避免全部为 0 时无从选择。
 */
export function targetScore(shooter: ShipEntity, target: ShipEntity, priority: Priority): number {
  const cls = CLASS_INDEX[target.shipType.class] ?? 1;
  const wPri = priority === 'big' ? cls : priority === 'small' ? 8 - cls
    : target.shipType.roles?.includes('logistics') || target.modules.some((module) => isRemoteRepair(module.type)) ? 3
      : target.modules.some((module) => isOffensiveEwar(module.type.family)) ? 2 : 1;
  const total = target.hpMax.shield + target.hpMax.armor + target.hpMax.structure;
  const cur = target.hp.shield + target.hp.armor + target.hp.structure;
  const wKill = 1 + (1 - cur / total);
  const w = mainWeapon(shooter);
  const range = w ? maxRangeOf(w) * 0.6 : 10_000;
  const d = dist(shooter.pos, target.pos);
  const wDist = d <= range ? 1 : d <= range * 1.5 ? 0.5 : 0.1;
  return wPri * wKill * wDist * Math.max(0.05, expectedHit(shooter, target));
}

/** 剩余有效血量。 */
export const remainingEhp = (s: ShipEntity): number => effectiveHp(s.hp, s.fitted.resists);
