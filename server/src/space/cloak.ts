import type { ModuleType } from '@xj/shared/config/types';
import { dist } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Entity, ModuleRuntime, ShipEntity } from './entity';
import type { StarSystem } from './starSystem';

interface Concealment {
  module: ModuleRuntime | null;
  revealedAt: number;
  lockAt: number;
  blockedUntil: number;
}

const concealment = new WeakMap<ShipEntity, Concealment>();

export const isCloakModule = (type: ModuleType): boolean => type.family === 'cloak' || type.family === 'coherentCloak';
export const cloaked = (ship: ShipEntity): boolean => concealment.get(ship)?.module != null;

export function canWarpCloaked(ship: ShipEntity): boolean {
  const module = concealment.get(ship)?.module;
  return !module || module.type.params?.canWarp === 1 || ship.shipType.params?.cloakWarp === 1;
}

export function cloakSpeedMultiplier(ship: ShipEntity): number {
  const params = concealment.get(ship)?.module?.type.params;
  if (!params) return 1;
  const reduction = [...ship.shipType.bonuses, ...ship.skillMods]
    .filter((bonus) => bonus.attr === 'cloakSpeedPenalty')
    .reduce((factor, bonus) => factor * Math.max(0, 1 + bonus.value * (bonus.perLevel ? ship.skillLevel : 1) / 100), 1);
  return Math.max(0.05, 1 + (params.speedPenalty ?? 0) * reduction / 100);
}

export function cloakLockDelay(ship: ShipEntity, at: number): number {
  return Math.max(0, (concealment.get(ship)?.lockAt ?? 0) - at);
}

export function postCloakLockMultiplier(ship: ShipEntity, at: number): number {
  const revealed = concealment.get(ship)?.revealedAt;
  const params = ship.shipType.params;
  return revealed != null && at < revealed + (params?.decloakWindowS ?? 0) ? 1 + (params?.decloakLockTimePct ?? 0) / 100 : 1;
}

export interface CloakCheckpoint {
  active: boolean;
  revealedAgo?: number;
  lockIn: number;
  blockedIn: number;
}

export function snapshotCloak(ship: ShipEntity, at: number): CloakCheckpoint | undefined {
  const state = concealment.get(ship);
  if (!state) return undefined;
  return { active: state.module != null, revealedAgo: Number.isFinite(state.revealedAt) ? at - state.revealedAt : undefined,
    lockIn: Math.max(0, state.lockAt - at), blockedIn: Math.max(0, state.blockedUntil - at) };
}

export function restoreCoherentCloak(sys: StarSystem, ship: ShipEntity, checkpoint: CloakCheckpoint): void {
  const module = ship.modules.find((entry) => entry.type.family === 'coherentCloak');
  if (!module) return;
  if (checkpoint.active) {
    ship.protection = null;
    module.active = true;
    module.stopping = false;
    module.cycleStart = sys.time;
    module.nextCycleAt = Infinity;
  }
  concealment.set(ship, { module: checkpoint.active ? module : null,
    revealedAt: checkpoint.revealedAgo == null ? -Infinity : sys.time - checkpoint.revealedAgo,
    lockAt: sys.time + checkpoint.lockIn, blockedUntil: sys.time + checkpoint.blockedIn });
}

function nearObject(sys: StarSystem, ship: ShipEntity, radius: number): boolean {
  for (const entity of sys.entities.values()) {
    if (entity.id === ship.id || (entity.privateTo != null && entity.privateTo !== (ship.owner ?? ship.privateTo))) continue;
    if (!physicalObstacle(entity)) continue;
    if (dist(entity.pos, ship.pos) - entity.radius - ship.radius < radius) return true;
  }
  return false;
}

function physicalObstacle(entity: Entity): boolean {
  return entity.kind === 'ship' ? !entity.destroyed && !entity.warp
    : entity.kind === 'structure' ? !entity.destroyed
    : entity.kind === 'wreck' || (entity.kind === 'celestial' && entity.celestial === 'stargate');
}

export function activateCloak(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, preview = false): Fail | null {
  if (cloaked(ship)) return null;
  const before = concealment.get(ship);
  if (before && before.blockedUntil > sys.time) return { code: 'ON_COOLDOWN', params: { until: before.blockedUntil } };
  if (ship.locks.length || ship.modules.some((candidate) => candidate.active) || sys.ships().some((target) =>
    target.locks.some((lock) => lock.targetId === ship.id && lock.doneAt <= sys.time))) {
    return { code: 'INVALID_INPUT', params: { reason: 'cloakNeedsClearShip' } };
  }
  if (nearObject(sys, ship, module.type.params?.revealRange ?? 2_000)) return { code: 'INVALID_INPUT', params: { reason: 'cloakObstructed' } };
  if (preview) return null;
  ship.protection = null;
  module.active = true;
  module.stopping = false;
  module.cycleStart = sys.time;
  module.nextCycleAt = Infinity;
  concealment.set(ship, { module, revealedAt: before?.revealedAt ?? -Infinity, lockAt: 0, blockedUntil: 0 });
  return null;
}

export function revealCloak(sys: StarSystem, ship: ShipEntity, preventCloakS = 0): void {
  const state = concealment.get(ship);
  if (!state?.module) return;
  const module = state.module;
  module.active = false;
  module.stopping = false;
  module.targetId = null;
  state.module = null;
  state.revealedAt = sys.time;
  state.lockAt = sys.time + (module.type.params?.revealLockDelayS ?? 5);
  state.blockedUntil = sys.time + preventCloakS;
}

export function detectCloaked(sys: StarSystem, source: ShipEntity, radius: number, strength: number, revealS: number): number {
  let revealed = 0;
  for (const target of sys.ships()) {
    if (!cloaked(target) || target.id === source.id || target.warp || dist(target.pos, source.pos) > radius) continue;
    if (target.privateTo != null && target.privateTo !== (source.owner ?? source.privateTo)) continue;
    const module = concealment.get(target)?.module;
    if (strength < (target.fitted.attrs.cloakStrength ?? module?.type.params?.cloakStrength ?? 0)) continue;
    revealCloak(sys, target, revealS);
    revealed++;
  }
  return revealed;
}

export function maintainCloak(sys: StarSystem): void {
  for (const ship of sys.ships()) {
    const module = concealment.get(ship)?.module;
    if (module && (!module.active || (!ship.warp && nearObject(sys, ship, module.type.params?.revealRange ?? 2_000)))) revealCloak(sys, ship);
  }
}
