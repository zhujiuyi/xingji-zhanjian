import type { ModuleType } from '@xj/shared/config/types';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ModuleRuntime, ShipEntity } from '../space/entity';
import type { StarSystem } from '../space/starSystem';
import { isLocked } from '../space/targeting';
import type { SalvageCycle } from './wreckService';

export interface WreckTarget {
  id: number;
  wreckId: number;
  salvageable: boolean;
  pos: Vec3;
}

export interface WreckModuleCycle extends SalvageCycle {
  kind: 'salvage' | 'tractor' | 'devour';
  targetId: number;
  wreckId: number;
}

export function isWreckModule(type: ModuleType): boolean {
  return type.family === 'salvager' || type.family === 'tractorBeam' || type.family === 'devourer';
}

function targetError(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, target: WreckTarget): Fail | null {
  if (!isLocked(sys, ship, target.id)) return { code: 'ILLEGAL_TARGET', params: { reason: 'notLocked' } };
  if ((module.type.family === 'salvager' || module.type.family === 'devourer') && !target.salvageable) return { code: 'ALREADY_TAKEN' };
  const required = module.type.params?.range ?? 0;
  const distance = dist(ship.pos, target.pos);
  return distance > required ? { code: 'OUT_OF_RANGE', params: { distance: Math.round(distance), required } } : null;
}

export function activateWreckModule(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, target: WreckTarget | undefined, once: boolean): Fail | null {
  if (!target) return { code: 'ILLEGAL_TARGET', params: { reason: 'notWreck' } };
  const err = targetError(sys, ship, module, target);
  if (err) return err;
  const cost = module.type.energyCost ?? 0;
  if (ship.energy < cost) return { code: 'NOT_ENOUGH_ENERGY', params: { need: cost, have: Math.floor(ship.energy) } };
  ship.protection = null;
  module.targetId = target.id;
  module.active = true;
  module.stopping = false;
  module.once = once || module.type.family === 'devourer';
  module.cycleStart = sys.time;
  module.nextCycleAt = sys.time;
  return null;
}

export function stopWreckModule(module: ModuleRuntime): void {
  module.targetId = null;
  module.active = false;
  module.stopping = false;
}

/** 结束一个完整周期才产生打捞或牵引结算请求。 */
export function advanceWreckModule(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, target: WreckTarget | undefined): WreckModuleCycle | null {
  if (!module.active) return null;
  if (!target || ship.warp || ship.transit || targetError(sys, ship, module, target)) {
    stopWreckModule(module);
    return null;
  }
  const first = module.cycleStart === module.nextCycleAt;
  const cycle: WreckModuleCycle | null = first ? null : {
    kind: module.type.family === 'salvager' ? 'salvage' : module.type.family === 'devourer' ? 'devour' : 'tractor',
    shipId: ship.id,
    slot: module.slot,
    moduleKey: module.type.key,
    targetId: target.id,
    wreckId: target.wreckId,
    seed: (Math.imul(ship.id, 1009) ^ Math.imul(target.wreckId, 8191) ^ Math.imul(Math.round(sys.time), 131)) >>> 0,
  };
  const cost = module.type.energyCost ?? 0;
  if ((!first && (module.stopping || module.once)) || ship.energy < cost) {
    stopWreckModule(module);
  } else {
    ship.energy -= cost;
    module.cycleStart = sys.time;
    module.nextCycleAt = sys.time + (module.type.cycleTime ?? 1);
  }
  return cycle;
}
