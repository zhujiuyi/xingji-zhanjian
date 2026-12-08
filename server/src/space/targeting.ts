import { lockTime } from '@xj/shared/formulas/combat';
import { dist } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ShipEntity } from './entity';
import type { StarSystem } from './starSystem';

/**
 * 锁定（《操作与界面设计》2.1，《舰船装配与战斗设计》2.4）。
 * 实际上限 = min(舰船上限, 技能上限)，技能上限 = 2 +「目标锁定」+「高级目标锁定」，M0 两项都按技能等级算。
 */
export function maxLocksOf(ship: ShipEntity): number {
  return Math.min(ship.fitted.attrs.maxLocks, 2 + 2 * ship.skillLevel, 12);
}

export function isLocked(sys: StarSystem, ship: ShipEntity, targetId: number): boolean {
  return ship.locks.some((l) => l.targetId === targetId && l.doneAt <= sys.time);
}

export function lock(sys: StarSystem, shipId: number, targetId: number): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  if (ship.warp) return { code: 'INVALID_INPUT', params: { reason: 'warping' } };
  const target = sys.ship(targetId);
  if (!target || target.id === ship.id || target.warp) return { code: 'ILLEGAL_TARGET' };
  if (target.protection || target.transit) return { code: 'ILLEGAL_TARGET', params: { reason: 'protected' } };
  if (ship.locks.some((l) => l.targetId === targetId)) return null;
  if (ship.locks.length >= maxLocksOf(ship)) {
    return { code: 'INVALID_INPUT', params: { reason: 'maxLocks', max: maxLocksOf(ship) } };
  }
  const d = dist(ship.pos, target.pos);
  const range = ship.fitted.attrs.lockRange;
  if (d > range) return { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: range } };
  const t = lockTime(ship.fitted.attrs.lockTimeBase, target.fitted.attrs.signature);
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
      const t = sys.ship(l.targetId);
      if (!t || t.warp || t.transit || dist(ship.pos, t.pos) > ship.fitted.attrs.lockRange) {
        dropLock(ship, l.targetId);
        continue;
      }
      if (l.doneAt <= sys.time && ship.activeTarget == null) ship.activeTarget = l.targetId;
    }
    if (ship.activeTarget != null && !isLocked(sys, ship, ship.activeTarget)) {
      ship.activeTarget = ship.locks.find((l) => l.doneAt <= sys.time)?.targetId ?? null;
    }
  }
}
