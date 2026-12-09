import type { ModuleType } from '@xj/shared/config/types';
import { sphereEntryFraction } from '@xj/shared/formulas/tacticalSystems';
import { dist, lerp, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ShipEntity } from './entity';
import type { StarSystem } from './starSystem';

interface Field {
  entityId: number;
  pos: Vec3;
  radius: number;
  until: number;
}

const fields = new WeakMap<StarSystem, Field[]>();

export function validateField(sys: StarSystem, ship: ShipEntity): Fail | null {
  if (sys.rewardBand() === 'high') return { code: 'NO_PERMISSION', params: { reason: 'interdictionHighSecurity' } };
  return ship.shipType.roles?.includes('interdictor') ? null : { code: 'NO_PERMISSION', params: { reason: 'interdictorRequired' } };
}

export function emitField(sys: StarSystem, ship: ShipEntity, module: ModuleType): void {
  if (validateField(sys, ship)) return;
  const pos = { ...ship.pos };
  const beacon = sys.addBeacon('跃迁扰断场', 'interdictionField', pos, 0);
  const radius = module.params?.radius ?? 20_000;
  beacon.radius = radius;
  const field = { entityId: beacon.id, pos, radius, until: sys.time + (module.params?.durationS ?? 120) };
  const active = fields.get(sys);
  if (active) active.push(field);
  else fields.set(sys, [field]);
}

export function fieldInterdicts(sys: StarSystem, pos: Vec3, at = sys.time): boolean {
  return fields.get(sys)?.some((field) => field.until > at && dist(field.pos, pos) <= field.radius + 0.001) ?? false;
}

export function warpInterdicted(sys: StarSystem, ship: ShipEntity, at = sys.time): boolean {
  if (fieldInterdicts(sys, ship.pos, at)) return true;
  const incoming = ship.scrambled;
  const emergency = ship.buffs?.alignUntil != null && ship.buffs.alignUntil > at ? 1 : 0;
  return !!incoming && incoming.until > at && incoming.points > (ship.fitted.attrs.warpStability ?? 0) + emergency;
}

export function interceptWarp(sys: StarSystem, from: Vec3, to: Vec3, at = sys.time): Vec3 | null {
  let first = Infinity;
  for (const field of fields.get(sys) ?? []) {
    if (field.until <= at) continue;
    const fraction = sphereEntryFraction(from, to, field.pos, field.radius);
    if (fraction != null) first = Math.min(first, fraction);
  }
  return Number.isFinite(first) ? lerp(from, to, first) : null;
}

export function expireInterdiction(sys: StarSystem): void {
  const active = fields.get(sys);
  if (!active) return;
  let keep = 0;
  for (const field of active) {
    if (field.until <= sys.time) sys.removeEntity(field.entityId);
    else active[keep++] = field;
  }
  active.length = keep;
  if (keep === 0) fields.delete(sys);
}
