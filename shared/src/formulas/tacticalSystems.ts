import type { ModuleType, RouteKey, ShipClassKey, ShipType } from '../config/types';
import { dot, len, scale, sub, type Vec3 } from '../math/vec3';

export const ENGAGE_RADIUS = 100_000;
export const AMBUSH_REVEAL_RANGE = 25_000;
export const AMBUSH_APPROACH_RANGE = 21_000;

/** 《舰船装配与战斗设计》5.9：旗舰抗干扰，超级旗舰免疫锁定干扰、减速和入侵。 */
export function ewarEffectScale(cls: ShipClassKey, family: ModuleType['family']): number {
  if (cls === 'supercarrier' || cls === 'titan') {
    return family === 'ecm' || family === 'webifier' || family === 'intrusionLink' ? 0 : 1;
  }
  return cls === 'carrier' || cls === 'dreadnought' || cls === 'miningCapital' ? 0.5 : 1;
}

/** 7.3：按敌方可用电子战舰的战力折算干扰，最多减去 35% 有效输出。 */
export function numericEwarMultiplier(enemyEwarPower: number, ownPower: number): number {
  if (ownPower <= 0 || enemyEwarPower <= 0) return 1;
  return 1 - Math.min(0.35, (2 * enemyEwarPower) / ownPower);
}

export function isOffensiveEwar(family: ModuleType['family']): boolean {
  return family === 'ecm' || family === 'sensorDampener' || family === 'trackingDisruptor'
    || family === 'targetPainter' || family === 'intrusionLink';
}

const COUNTERS: Record<RouteKey, readonly RouteKey[]> = {
  tiebi: ['huoti', 'zhixie'],
  yinglei: ['xiangwei', 'chongqun'],
  huidun: ['huoti', 'yinglei'],
  xiangwei: ['tiebi', 'zhixie'],
  huoti: ['xiangwei', 'qianwang'],
  chongqun: ['tiebi', 'huidun'],
  qianwang: ['huidun', 'yinglei', 'chongqun'],
  zhixie: ['yinglei', 'qianwang'],
};

export function routeHasAdvantage(attacker: RouteKey | undefined, target: RouteKey | undefined): boolean {
  return attacker != null && target != null && COUNTERS[attacker].includes(target);
}

/** 4.3 和 7.3：数值回合的路线克制折算。 */
export function routeCounterMultiplier(attacker: RouteKey | undefined, target: RouteKey | undefined): number {
  if (routeHasAdvantage(attacker, target)) return 1.1;
  return routeHasAdvantage(target, attacker) ? 0.91 : 1;
}

/** 4.2.7：入侵基准时长及舰体抗入侵修正。 */
export function intrusionDuration(target: ShipType, scanStrength: number, intrusionStrength: number): number {
  const base = Math.max(8, Math.min(40, (20 * scanStrength) / Math.max(1, intrusionStrength)));
  const adapted = ewarEffectScale(target.class, 'intrusionLink') < 1 || target.route === 'huoti' || target.route === 'zhixie';
  return adapted ? base * 2 : base;
}

/** 沿跃迁轨迹与球体的第一次交点占比。先投影再求垂距，避免天文单位下大数相减。 */
export function sphereEntryFraction(from: Vec3, to: Vec3, centre: Vec3, radius: number): number | null {
  const relative = sub(centre, from);
  if (dot(relative, relative) <= radius * radius) return 0;
  const segment = sub(to, from);
  const distance = len(segment);
  if (distance === 0) return null;
  const dir = scale(segment, 1 / distance);
  const projection = dot(relative, dir);
  if (projection <= 0) return null;
  const normal = sub(relative, scale(dir, projection));
  const margin = radius * radius - dot(normal, normal);
  if (margin < 0) return null;
  const entry = projection - Math.sqrt(margin);
  return entry <= distance ? Math.max(0, entry / distance) : null;
}
