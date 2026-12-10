import type { DamageVector } from '@xj/shared/config/types';
import { damageTotal } from '@xj/shared/formulas/combat';
import type { Fail } from '@xj/shared/protocol/errors';
import { cloaked } from './cloak';
import type { ModuleRuntime, ShipEntity, StructureEntity } from './entity';
import type { StarSystem } from './starSystem';

type Stance = { mode: 'deploying' | 'deployed' | 'retracting'; readyAt: number };
const stances = new WeakMap<ShipEntity, Stance>();

export function siegeStance(ship: ShipEntity, at: number): Stance | undefined {
  const stance = stances.get(ship);
  if (!stance || at < stance.readyAt || stance.mode === 'deployed') return stance;
  if (stance.mode === 'deploying') {
    stance.mode = 'deployed';
    return stance;
  }
  stances.delete(ship);
  return undefined;
}

export const siegeDeployed = (ship: ShipEntity, at: number): boolean => siegeStance(ship, at)?.mode === 'deployed';
export const siegeEwarScale = (ship: ShipEntity, at: number): number => siegeDeployed(ship, at) ? 0.5 : 1;

export function siegeTravelBlocked(ship: ShipEntity, at: number): boolean {
  return siegeStance(ship, at) != null || ship.shipType.class === 'titan' && ship.modules.some((module) => module.active && module.type.family === 'superweapon');
}

export function setSiegeStance(sys: StarSystem, ship: ShipEntity, enable: boolean): Fail | null {
  if (ship.shipType.class !== 'dreadnought' || ship.warp || ship.transit || cloaked(ship)) return { code: 'INVALID_INPUT', params: { reason: 'siegeStance' } };
  const current = siegeStance(ship, sys.time);
  if (current?.mode === 'deploying' || current?.mode === 'retracting') return { code: 'ON_COOLDOWN', params: { readyAt: current.readyAt } };
  if (enable === !!current) return null;
  ship.cmd = { kind: 'stop' };
  ship.state = 'idle';
  ship.warpReady = false;
  stances.set(ship, { mode: enable ? 'deploying' : 'retracting', readyAt: sys.time + (ship.shipType.params?.siegeToggleS ?? 30) });
  return null;
}

export function superweaponTarget(sys: StarSystem, target: ShipEntity | StructureEntity): boolean {
  return sys.layout.band !== 'high' && (target.kind === 'structure' || ['carrier', 'dreadnought', 'supercarrier', 'titan'].includes(target.shipType.class));
}

export function chargeSuperweapon(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, targetId: number): void {
  ship.cmd = { kind: 'stop' };
  ship.state = 'idle';
  ship.warpReady = false;
  module.active = true;
  module.stopping = false;
  module.once = true;
  module.targetId = targetId;
  module.cycleStart = sys.time;
  module.nextCycleAt = sys.time + (module.type.params?.chargeS ?? 30);
}

export function dischargeSuperweapon(sys: StarSystem, module: ModuleRuntime): void {
  const seconds = module.type.params?.cooldownS ?? 900;
  module.superReadyAt = sys.time + seconds;
  if (module.mount) {
    module.mount.superReadyAt = module.superReadyAt;
    module.mount.superReadyWallAt = Date.now() + seconds * 1000;
    module.mount.superCooldownDirty = true;
  }
}

/** 攻城主炮和超级主炮都用舰体标出的伤害类型。 */
export function hullWeaponDamage(ship: ShipEntity, damage: DamageVector): DamageVector {
  if (!ship.shipType.weaponDamageType) return damage;
  return { kin: 0, therm: 0, exp: 0, cor: 0, [ship.shipType.weaponDamageType]: damageTotal(damage) };
}
