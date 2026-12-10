import { lockTime } from '@xj/shared/formulas/combat';
import { dist } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { ASTEROID_SIGNATURE } from './asteroids';
import { cloakLockDelay, cloaked, postCloakLockMultiplier } from './cloak';
import { canSeeEntity, isStructure, type Entity, type ShipEntity, type StructureEntity } from './entity';
import { canLockWhileJammed, combatLockRange, combatSignature, ewarMultiplier } from './ewar';
import { routeBlocksLock } from './routeMechanics';
import type { StarSystem } from './starSystem';

/** 锁定用的距离：舰船按中心距离；小行星按到外壳的距离（M2）。 */
export function lockDistance(ship: ShipEntity, target: Entity): number {
  const d = dist(ship.pos, target.pos);
  return target.kind === 'asteroid' || target.kind === 'structure' ? Math.max(0, d - target.radius) : d;
}

/**
 * 锁定（《操作与界面设计》2.1，《舰船装配与战斗设计》2.4）。
 * 实际上限 = min(舰船上限, 技能上限)，技能上限 = 2 +「目标锁定」+「高级目标锁定」，M0 两项都按技能等级算。
 */
export function maxLocksOf(ship: ShipEntity): number {
  return Math.min(ship.fitted.attrs.maxLocks, 2 + 2 * ship.skillLevel, 12);
}

/** 可以被锁定的建筑（M5）：在模拟里、没被打掉 */
export function structureTarget(sys: StarSystem, id: number | null | undefined): StructureEntity | undefined {
  const e = sys.get(id);
  return isStructure(e) && !e.destroyed ? e : undefined;
}

export function isLocked(sys: StarSystem, ship: ShipEntity, targetId: number): boolean {
  return ship.locks.some((l) => l.targetId === targetId && l.doneAt <= sys.time);
}

export function lock(sys: StarSystem, shipId: number, targetId: number): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  if (ship.warp) return { code: 'INVALID_INPUT', params: { reason: 'warping' } };
  const delay = cloakLockDelay(ship, sys.time);
  if (delay) return { code: 'ON_COOLDOWN', params: { until: sys.time + delay } };
  if (cloaked(ship) || routeBlocksLock(ship, sys.time) || !canLockWhileJammed(ship, targetId, sys.time)) return { code: 'ILLEGAL_TARGET' };
  // 小行星（M2）：可以锁定，不受保护期规则影响；信号半径固定 5,000 m
  const asteroid = sys.asteroid(targetId);
  // 玩家建筑（M5）：可以锁定，按到外壳的距离；信号半径取建筑的 signature
  const structure = asteroid ? undefined : structureTarget(sys, targetId);
  const wreck = sys.wreck(targetId);
  const target = asteroid || structure || wreck ? null : sys.ship(targetId);
  const entity = asteroid ?? structure ?? wreck ?? target;
  if (entity && !canSeeEntity(entity, ship.owner ?? ship.privateTo ?? null)) return { code: 'ILLEGAL_TARGET' };
  if (!asteroid && !structure && !wreck) {
    if (!target || target.id === ship.id || target.warp || cloaked(target)) return { code: 'ILLEGAL_TARGET' };
    if (target.securityOfficer) return { code: 'ILLEGAL_TARGET', params: { reason: 'securityOfficer' } };
    if (target.protection || target.transit) return { code: 'ILLEGAL_TARGET', params: { reason: 'protected' } };
  }
  if (ship.locks.some((l) => l.targetId === targetId)) return null;
  if (ship.locks.length >= maxLocksOf(ship)) {
    return { code: 'INVALID_INPUT', params: { reason: 'maxLocks', max: maxLocksOf(ship) } };
  }
  const d = lockDistance(ship, entity!);
  const range = combatLockRange(ship, sys.time);
  if (d > range) return { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: range } };
  const signature = asteroid ? ASTEROID_SIGNATURE : structure ? structure.signature : wreck ? Math.max(1, wreck.radius) : combatSignature(target!, sys.time);
  const t = lockTime(ship.fitted.attrs.lockTimeBase, signature) * ewarMultiplier(ship, 'lockTime', sys.time) * postCloakLockMultiplier(ship, sys.time);
  ship.locks.push({ targetId, startedAt: sys.time, doneAt: sys.time + t });
  return null;
}

export function unlock(sys: StarSystem, shipId: number, targetId: number): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  dropLock(ship, targetId);
  return null;
}

export function setActiveTarget(sys: StarSystem, shipId: number, targetId: number): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  if (!isLocked(sys, ship, targetId)) return { code: 'ILLEGAL_TARGET', params: { reason: 'notLocked' } };
  ship.activeTarget = targetId;
  return null;
}

/** 丢失锁定：作用在该目标上的模块本轮结束后停止（2.1）。 */
function dropLock(ship: ShipEntity, targetId: number): void {
  ship.locks = ship.locks.filter((l) => l.targetId !== targetId);
  if (ship.activeTarget === targetId) {
    ship.activeTarget = ship.locks.find((l) => l.doneAt <= Infinity)?.targetId ?? null;
  }
  for (const m of ship.modules) if (m.active && m.targetId === targetId) m.stopping = true;
}

export function dropAllLocks(sys: StarSystem, ship: ShipEntity): void {
  for (const l of [...ship.locks]) dropLock(ship, l.targetId);
  ship.activeTarget = null;
  void sys;
}

/** 实体消失时，所有锁定它的舰船丢失锁定。 */
export function forgetTarget(sys: StarSystem, targetId: number): void {
  for (const s of sys.ships()) if (s.locks.some((l) => l.targetId === targetId)) dropLock(s, targetId);
}

/** 每步：失锁检查、锁定完成（2.1 第 ④ 步）。 */
export function lockStep(sys: StarSystem): void {
  for (const ship of sys.ships()) {
    for (const l of [...ship.locks]) {
      if (l.sharedFrom != null) {
        if (l.ownDoneAt != null && l.ownDoneAt <= sys.time) {
          l.sharedFrom = l.ownDoneAt = undefined;
        } else {
          const source = sys.ship(l.sharedFrom);
          const valid = source && !source.warp && !source.transit && !cloaked(source) && sameSensingFleet(sys, source, ship)
            && dist(source.pos, ship.pos) <= 100_000
            && source.locks.some((entry) => entry.targetId === l.targetId && entry.sharedFrom == null && entry.doneAt <= sys.time);
          if (!valid) {
            if (l.ownDoneAt == null) { dropLock(ship, l.targetId); continue; }
            l.doneAt = l.ownDoneAt;
            l.sharedFrom = l.ownDoneAt = undefined;
          }
        }
      }
      const fixed = sys.asteroid(l.targetId) ?? structureTarget(sys, l.targetId) ?? sys.wreck(l.targetId);
      const t = fixed ? null : sys.ship(l.targetId);
      const range = combatLockRange(ship, sys.time);
      const lost = fixed ? lockDistance(ship, fixed) > range : !t || t.warp || t.transit || cloaked(t) || dist(ship.pos, t.pos) > range;
      if (lost) {
        dropLock(ship, l.targetId);
        continue;
      }
      if (l.doneAt <= sys.time && ship.activeTarget == null) ship.activeTarget = l.targetId;
    }
    if (ship.activeTarget != null && !isLocked(sys, ship, ship.activeTarget)) {
      ship.activeTarget = ship.locks.find((l) => l.doneAt <= sys.time)?.targetId ?? null;
    }
  }
  distributeLocks(sys);
}

function sameSensingFleet(sys: StarSystem, a: ShipEntity, b: ShipEntity): boolean {
  if (a.side !== b.side) return false;
  if (a.isPlayerShip && b.isPlayerShip && a.owner != null && b.owner != null) {
    const group = sys.playerGroupOf(a.owner);
    return group != null && group === sys.playerGroupOf(b.owner);
  }
  if (a.owner !== b.owner) return false;
  return a.wreckFleetId != null && a.wreckFleetId === b.wreckFleetId
    || a.squadronId != null && a.squadronId === b.squadronId;
}

function distributeLocks(sys: StarSystem): void {
  const members = sys.ships().filter((ship) => ship.shipType.route === 'zhixie' && !cloaked(ship) && !ship.warp);
  for (const source of members) {
    if (!source.shipType.mechanics?.includes('distributedSensing')) continue;
    const sightings = source.locks.filter((candidate) => candidate.doneAt <= sys.time && candidate.sharedFrom == null);
    if (!sightings.length) continue;
    for (const ally of members) {
      if (source === ally || !sameSensingFleet(sys, source, ally) || dist(source.pos, ally.pos) > 100_000) continue;
      for (const sight of sightings) {
        const pending = ally.locks.find((entry) => entry.targetId === sight.targetId);
        if (pending) {
          if (pending.doneAt > sys.time) {
            pending.ownDoneAt = pending.doneAt;
            pending.sharedFrom = source.id;
            pending.doneAt = sys.time;
          }
          continue;
        }
        if (ally.locks.length >= maxLocksOf(ally)) break;
        if (!lock(sys, ally.id, sight.targetId)) {
          const shared = ally.locks[ally.locks.length - 1];
          shared.doneAt = sys.time;
          shared.sharedFrom = source.id;
        }
      }
    }
  }
}
