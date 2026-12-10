import {
  HEAT_COOLING_PER_SECOND, HEAT_DAMAGE_RATE, HEAT_DAMAGE_THRESHOLD, HEAT_MAX, HEAT_PER_CYCLE, overloadEffect, type HeatRack,
} from '@xj/shared/combatSystems/heat';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ModuleRuntime, ShipEntity } from './entity';

const rackHeat = new WeakMap<ShipEntity, Record<HeatRack, number>>();
const racks: readonly HeatRack[] = ['weapon', 'active'];

export const heatOf = (ship: ShipEntity): Record<HeatRack, number> => rackHeat.get(ship) ?? { weapon: 0, active: 0 };
export const moduleBurned = (module: ModuleRuntime): boolean => (module.heatDamage ?? 0) >= HEAT_MAX;

export function setOverload(ship: ShipEntity, module: ModuleRuntime, enabled: boolean): Fail | null {
  const mode = overloadEffect(module.type);
  if (!mode) return { code: 'INVALID_INPUT', params: { reason: 'noOverload' } };
  if (enabled && module.heatRepairAt != null) return { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } };
  if (enabled && module.mount?.online === false) return { code: 'INVALID_INPUT', params: { reason: 'moduleOffline' } };
  if (enabled && moduleBurned(module)) return { code: 'INVALID_INPUT', params: { reason: 'moduleBurned' } };
  if (enabled && heatOf(ship)[mode.rack] >= HEAT_MAX) return { code: 'ON_COOLDOWN', params: { reason: 'rackOverheated' } };
  module.overloadRequested = enabled;
  return null;
}

export function overloadMultiplier(module: ModuleRuntime, effect: NonNullable<ReturnType<typeof overloadEffect>>['effect'], nextCycle = false): number {
  if (!(nextCycle ? module.overloadRequested : module.overloaded)) return 1;
  const mode = overloadEffect(module.type);
  return mode?.effect === effect ? mode.multiplier : 1;
}

export function coolRacks(ship: ShipEntity, dt: number): void {
  const heat = rackHeat.get(ship);
  if (!heat) return;
  for (const rack of racks) {
    if (heat[rack] > 0 && !ship.modules.some((m) => m.type.slotType === rack && m.active && (m.overloaded || m.overloadRequested))) {
      heat[rack] = Math.max(0, heat[rack] - dt * HEAT_COOLING_PER_SECOND);
    }
  }
}

/** 只在实际完成一个超载周期后加热。返回本周期烧毁、需要立即停机的模块。 */
export function finishOverloadedCycle(ship: ShipEntity, module: ModuleRuntime): ModuleRuntime[] {
  const mode = module.overloaded ? overloadEffect(module.type) : undefined;
  if (!mode) return [];
  const heat = heatOf(ship);
  const bonus = mode.effect === 'weapon'
    ? ship.skillMods.reduce((n, mod) => mod.attr === 'weaponHeat' && mod.op === 'pct' ? n * (1 + mod.value / 100) : n, 1) : 1;
  const amount = Math.min(HEAT_MAX, heat[mode.rack] + HEAT_PER_CYCLE * bonus);
  heat[mode.rack] = amount;
  rackHeat.set(ship, heat);
  const stepDamage = Math.max(0, amount - HEAT_DAMAGE_THRESHOLD) * HEAT_DAMAGE_RATE;
  const burned: ModuleRuntime[] = [];
  for (const neighbor of ship.modules) {
    if (neighbor.type.slotType !== mode.rack) continue;
    if (amount >= HEAT_MAX) neighbor.overloadRequested = false;
    if (stepDamage <= 0 || moduleBurned(neighbor) || Math.abs((neighbor.rackIndex ?? neighbor.slot) - (module.rackIndex ?? module.slot)) > 1) continue;
    neighbor.heatDamage = Math.min(HEAT_MAX, (neighbor.heatDamage ?? 0) + stepDamage);
    if (neighbor.mount) {
      neighbor.mount.heatDamage = neighbor.heatDamage;
      neighbor.mount.heatDamageDirty = true;
    }
    if (moduleBurned(neighbor)) {
      neighbor.overloadRequested = false;
      burned.push(neighbor);
    }
  }
  return burned;
}
