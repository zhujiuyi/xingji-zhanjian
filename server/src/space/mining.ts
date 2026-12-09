import { harvestUnits, minerYieldM3 } from '@xj/shared/formulas/mining';
import { dist } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import type { AsteroidEntity, ModuleRuntime, ShipEntity } from './entity';
import type { StarSystem } from './starSystem';
import { isLocked } from './targeting';

/**
 * 采矿（M2 计划任务 4；工程决定 7、9）。采矿器在循环**结束**时出矿：
 * 单位数 = ⌊(本循环 m³ + 余数) ÷ 矿石体积⌋，再受小行星剩余量和舱位剩余容量限制；
 * 舱满则本循环装能装的部分后停止全部采矿器（mining 模块通知“矿舱已满”）；小行星采空则移除，对它的采矿器停止、锁定丢失。
 */

/** 每个采矿器不足 1 单位的余数（m³），挂在模块运行时上（舰船重新放进模拟时清零）。 */
const carry = new WeakMap<ModuleRuntime, number>();
const miningSkillByShip = new WeakMap<ShipEntity, () => number>();

/** 真实角色在每次采矿循环读取驾驶员当前的采矿学等级。 */
export function bindMiningSkill(ship: ShipEntity, levelOf: () => number): void {
  miningSkillByShip.set(ship, levelOf);
}

/** 采矿距离：舰船外壳到小行星外壳（工程决定 7 的射程按外壳计）。 */
export function miningDistance(ship: ShipEntity, a: AsteroidEntity): number {
  return Math.max(0, dist(ship.pos, a.pos) - a.radius - ship.radius);
}

/** 矿石进哪个舱：有矿舱进矿舱，没有进货舱（工程决定 9）。容量取舰型配置（与资产服务的校验一致）。 */
export function holdOf(ship: ShipEntity): { kind: 'ore' | 'cargo'; cap: number; used: number } {
  const ore = ship.shipType.holds?.ore ?? 0;
  if (ore > 0) return { kind: 'ore', cap: ore, used: ship.holdUsed.ore };
  return { kind: 'cargo', cap: ship.fitted.attrs.cargo, used: ship.holdUsed.cargo };
}

/** 舱里还能装多少单位某种体积的矿石。 */
export function holdRoomUnits(ship: ShipEntity, unitVolume: number): number {
  const h = holdOf(ship);
  return Math.max(0, Math.floor((h.cap - h.used) / unitVolume + 1e-9));
}

const oreVolume = (sys: StarSystem, ore: string): number => sys.pack.items[ore]?.volume ?? 1;

function stopMiner(m: ModuleRuntime): void {
  m.active = false;
  m.stopping = false;
  m.targetId = null;
}

/** 激活采矿器：只能对已锁定的小行星，外壳距离 ≤ 射程；舱已满回 CARGO_FULL。 */
export function activateMiner(sys: StarSystem, ship: ShipEntity, m: ModuleRuntime, targetId: number | null, once: boolean): Fail | null {
  const tid = targetId ?? ship.activeTarget;
  if (tid == null || !isLocked(sys, ship, tid)) return { code: 'ILLEGAL_TARGET', params: { reason: 'notLocked' } };
  const a = sys.asteroid(tid);
  if (!a) return { code: 'ILLEGAL_TARGET', params: { reason: 'notAsteroid' } };
  const range = m.type.harvest?.range ?? 0;
  const d = miningDistance(ship, a);
  if (d > range) return { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: range } };
  if (!sys.holdsLoading.has(ship.id) && holdRoomUnits(ship, oreVolume(sys, a.ore)) < 1) {
    return { code: 'CARGO_FULL', params: { reason: holdOf(ship).kind === 'ore' ? 'oreHold' : 'cargo' } };
  }
  ship.protection = null; // 激活任何模块立即解除保护（1.4）
  m.active = true;
  m.stopping = false;
  m.once = once;
  m.targetId = a.id;
  m.cycleStart = sys.time;
  m.nextCycleAt = sys.time; // 下一个模拟步开始第一个周期
  return null;
}

/** 一个循环结束：按产量出矿，写进本步的 harvests。 */
function yieldCycle(sys: StarSystem, ship: ShipEntity, m: ModuleRuntime, a: AsteroidEntity): void {
  if (sys.holdsLoading.has(ship.id)) return; // 舱位用量还没从库里读完：本循环不出矿
  const vol = oreVolume(sys, a.ore);
  const miningLevel = miningSkillByShip.get(ship)?.();
  const m3 = minerYieldM3(m.type, ship.shipType, ship.skillLevel, miningLevel) * sys.resourceYieldMultiplier();
  const r = harvestUnits(m3, carry.get(m) ?? 0, vol, Math.min(a.remaining, holdRoomUnits(ship, vol)));
  carry.set(m, r.carry);
  const units = r.units;
  a.remaining -= units;
  if (holdOf(ship).kind === 'ore') ship.holdUsed.ore += units * vol;
  else ship.holdUsed.cargo += units * vol;
  const full = holdRoomUnits(ship, vol) < 1;
  if (units > 0 || full) {
    sys.harvests.push({
      shipId: ship.id,
      slot: m.slot,
      asteroidId: a.id,
      beltId: a.beltId,
      idx: a.idx,
      typeKey: a.ore,
      units,
      ...(full ? { holdFull: true } : {}),
    });
  }
  if (a.remaining <= 0) sys.removeAsteroid(a.id);
  if (full) for (const x of ship.modules) if (x.active && x.type.family === 'miner') stopMiner(x);
}

/** 采矿器的周期结算（由 combat.ts 的 runCycle 按 family 分派）。 */
export function harvestCycle(sys: StarSystem, ship: ShipEntity, m: ModuleRuntime): void {
  if (!m.active) return; // 本步早些时候已被停止（同一小行星被采空、舱满）
  const first = m.cycleStart === m.nextCycleAt;
  const a = sys.asteroid(m.targetId);
  const valid = !!a && isLocked(sys, ship, a.id) && miningDistance(ship, a) <= (m.type.harvest?.range ?? 0);
  if (!valid) return stopMiner(m); // 目标消失、失锁或飞出射程：本轮不出矿
  if (!first) {
    yieldCycle(sys, ship, m, a!);
    if (!m.active) return;
    if (m.stopping || m.once) return stopMiner(m);
  }
  const cost = m.type.energyCost ?? 0;
  if (ship.energy < cost) return stopMiner(m);
  ship.energy -= cost;
  m.cycleStart = sys.time;
  m.nextCycleAt = sys.time + (m.type.cycleTime ?? 60);
}
