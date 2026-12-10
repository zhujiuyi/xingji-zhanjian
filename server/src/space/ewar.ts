import type { ModuleType } from '@xj/shared/config/types';
import { stackedMultiplier } from '@xj/shared/formulas/fitting';
import { ewarEffectScale } from '@xj/shared/formulas/tacticalSystems';
import { dist } from '@xj/shared/math/vec3';
import type { ModuleRuntime, ShipEntity } from './entity';
import { overloadMultiplier } from './heat';
import { siegeEwarScale } from './siegeWeapons';
import type { StarSystem } from './starSystem';
import { dropAllLocks } from './targeting';

type EffectAttr = 'speed' | 'lockRange' | 'lockTime' | 'signature' | 'tracking' | 'weaponRange' | 'explosionRadius';
type Effects = Partial<Record<EffectAttr, number>>;
type Effect = { until: number; values: Effects };
type Scrambler = { until: number; points: number; short: boolean };
type EwarState = {
  effects: Map<string, Effect>;
  jammedBy: Map<number, number>;
  scrambledBy: Map<string, Scrambler>;
};

const active = new WeakMap<ShipEntity, EwarState>();
const familyMode = new WeakMap<ModuleRuntime, 'tracking' | 'range'>();

function effectState(ship: ShipEntity): EwarState {
  const stored = active.get(ship);
  if (stored) return stored;
  const created: EwarState = { effects: new Map(), jammedBy: new Map(), scrambledBy: new Map() };
  active.set(ship, created);
  return created;
}

export function shipBonusMultiplier(ship: ShipEntity, attr: string): number {
  const bonuses = [...ship.shipType.bonuses, ...ship.skillMods];
  let result = 1;
  for (const bonus of bonuses) {
    if (bonus.attr !== attr || bonus.op !== 'pct') continue;
    result *= 1 + bonus.value * (bonus.perLevel ? ship.skillLevel : 1) / 100;
  }
  return Math.max(0, result);
}

export function ewarMultiplier(ship: ShipEntity, attr: EffectAttr, at: number): number {
  const state = active.get(ship);
  if (!state?.effects.size) return 1;
  const pcts: number[] = [];
  for (const effect of state.effects.values()) {
    const value = effect.values[attr];
    if (effect.until > at && value != null) pcts.push(value);
  }
  return Math.max(0.05, stackedMultiplier(pcts));
}

export const combatSignature = (ship: ShipEntity, at: number): number => ship.fitted.attrs.signature * ewarMultiplier(ship, 'signature', at);
export const combatLockRange = (ship: ShipEntity, at: number): number => ship.fitted.attrs.lockRange * ewarMultiplier(ship, 'lockRange', at);

export function combatWeapon(ship: ShipEntity, type: ModuleType, at: number): ModuleType {
  if (!active.get(ship)?.effects.size) return type;
  const range = ewarMultiplier(ship, 'weaponRange', at);
  const tracking = ewarMultiplier(ship, 'tracking', at);
  if (type.family === 'turret' && (range !== 1 || tracking !== 1)) {
    return { ...type, optimal: (type.optimal ?? 0) * range, falloff: (type.falloff ?? 0) * range, tracking: (type.tracking ?? 0) * tracking };
  }
  if (type.family === 'missile' && type.missile) {
    const radius = ewarMultiplier(ship, 'explosionRadius', at);
    if (range !== 1 || radius !== 1) return {
      ...type,
      missile: { ...type.missile, flightTime: type.missile.flightTime * range, explosionRadius: type.missile.explosionRadius * radius },
    };
  }
  return type;
}

export function canLockWhileJammed(ship: ShipEntity, targetId: number, at: number): boolean {
  const sources = active.get(ship)?.jammedBy;
  if (!sources?.size || (sources.get(targetId) ?? 0) > at) return true;
  for (const until of sources.values()) if (until > at) return false;
  return true;
}

export function jammed(ship: ShipEntity, at: number): boolean {
  for (const until of active.get(ship)?.jammedBy.values() ?? []) if (until > at) return true;
  return false;
}

interface ActiveJam { sourceId: number; remainingS: number }

export function snapshotActiveJams(ship: ShipEntity, at: number): ActiveJam[] {
  const effects: ActiveJam[] = [];
  for (const [sourceId, until] of active.get(ship)?.jammedBy ?? []) {
    if (until > at) effects.push({ sourceId, remainingS: until - at });
  }
  return effects;
}

export function restoreActiveJams(ship: ShipEntity, at: number, effects: readonly ActiveJam[]): void {
  for (const { sourceId, remainingS } of effects) {
    if (remainingS > 0) effectState(ship).jammedBy.set(sourceId, at + remainingS);
  }
}

export function shortScrambled(ship: ShipEntity, at: number): boolean {
  for (const source of active.get(ship)?.scrambledBy.values() ?? []) if (source.short && source.until > at) return true;
  return false;
}

export function electronicRangeMultiplier(ship: ShipEntity, at: number): number {
  const fleet = (ship.buffs?.ewUntil ?? 0) > at ? 1.4 : 1;
  return shipBonusMultiplier(ship, 'ewarRange') * fleet;
}

export function trackingDisruptionMode(module: ModuleRuntime, mode: 'tracking' | 'range'): void {
  familyMode.set(module, mode);
}

function updateScramble(ship: ShipEntity, state: EwarState, at: number): void {
  let points = 0;
  let until = 0;
  for (const source of state.scrambledBy.values()) if (source.until > at) {
    points += source.points;
    until = Math.max(until, source.until);
  }
  ship.scrambled = points > 0 ? { points, until } : undefined;
}

export function applyJam(sys: StarSystem, source: ShipEntity, target: ShipEntity, strength: number, duration: number): boolean {
  const sensor = target.fitted.attrs.scanStrength ?? 10;
  const chance = strength / (strength + Math.max(1, sensor)) * ewarEffectScale(target.shipType.class, 'ecm') * siegeEwarScale(target, sys.time);
  if (chance <= 0 || sys.rng() >= chance) return false;
  dropAllLocks(sys, target);
  effectState(target).jammedBy.set(source.id, sys.time + duration);
  return true;
}

/** Applies targeted electronic modules at the start of their cycle. */
export function applyElectronicCycle(sys: StarSystem, source: ShipEntity, module: ModuleRuntime, target: ShipEntity): boolean {
  const type = module.type;
  const family = type.family;
  const params = type.params ?? {};
  const at = sys.time;
  const cycle = type.cycleTime ?? 5;
  const capital = ewarEffectScale(target.shipType.class, family) * siegeEwarScale(target, at);
  const fleet = (source.buffs?.ewUntil ?? 0) > at ? 1.4 : 1;
  const overheat = overloadMultiplier(module, 'electronic');
  const strength = shipBonusMultiplier(source, 'ewarStrength') * fleet * overheat;
  const range = electronicRangeMultiplier(source, at) * overheat;
  const distance = dist(source.pos, target.pos);
  const optimal = (params.optimal ?? params.range ?? Infinity) * range;
  const falloff = (params.falloff ?? 0) * range;
  const distanceFactor = distance <= optimal ? 1 : falloff > 0 ? Math.max(0, 1 - (distance - optimal) / (2 * falloff)) : 0;
  if (family === 'ecm') {
    applyJam(sys, source, target, (params.jamStrength ?? 0) * strength * distanceFactor, cycle);
    return true;
  }
  const key = `${source.id}:${module.slot}`;
  if (family === 'warpScrambler' || family === 'warpDisruptor') {
    if (distanceFactor > 0) {
      const state = effectState(target);
      const resistance = target.isPlayerShip && target.owner != null ? sys.boosterFactor(target.owner,'warpResistance') : 1;
      state.scrambledBy.set(key, { until: at + (cycle + 1) / resistance, points: (params.strength ?? 1) * capital * overheat, short: family === 'warpScrambler' });
      updateScramble(target, state, at);
    }
    return true;
  }
  const k = capital * distanceFactor * strength;
  let values: Effects;
  if (family === 'webifier') values = { speed: (params.maxSpeed ?? 0) * k };
  else if (family === 'sensorDampener') values = { lockRange: (params.lockRange ?? 0) * k, lockTime: (params.lockTime ?? 0) * k };
  else if (family === 'targetPainter') values = { signature: (params.signature ?? 0) * k };
  else if (family === 'trackingDisruptor') values = familyMode.get(module) === 'range'
    ? { weaponRange: (params.weaponRange ?? 0) * k }
    : { tracking: (params.tracking ?? 0) * k, explosionRadius: Math.abs(params.tracking ?? 0) * k };
  else return false;
  if (k > 0) effectState(target).effects.set(key, { until: at + cycle + 1, values });
  return true;
}

export function expireEwar(sys: StarSystem): void {
  for (const ship of sys.ships()) {
    const state = active.get(ship);
    if (!state) continue;
    for (const [key, value] of state.effects) if (value.until <= sys.time) state.effects.delete(key);
    for (const [key, until] of state.jammedBy) if (until <= sys.time) state.jammedBy.delete(key);
    for (const [key, effect] of state.scrambledBy) if (effect.until <= sys.time) state.scrambledBy.delete(key);
    updateScramble(ship, state, sys.time);
    if (!state.effects.size && !state.jammedBy.size && !state.scrambledBy.size) active.delete(ship);
  }
}
