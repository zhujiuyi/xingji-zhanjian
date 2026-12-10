import type { DamageType, DamageVector, ModuleType } from '@xj/shared/config/types';
import type { IntrusionEffect } from '@xj/shared/combatSystems/types';
import { damageTotal, scaleDamage, type Resists } from '@xj/shared/formulas/combat';
import { phaseEvasionDamageMultiplier } from '@xj/shared/formulas/deployables';
import { ewarEffectScale, intrusionDuration } from '@xj/shared/formulas/tacticalSystems';
import { add, dist, len, norm, scale, v3, type Vec3 } from '@xj/shared/math/vec3';
import type { Fail } from '@xj/shared/protocol/errors';
import { cloaked, detectCloaked } from './cloak';
import { shipBonusMultiplier, shortScrambled } from './ewar';
import type { ModuleRuntime, ShipEntity } from './entity';
import type { StarSystem } from './starSystem';
import { siegeDeployed } from './siegeWeapons';
import { isLocked } from './targeting';

const DAMAGE_TYPES: readonly DamageType[] = ['kin', 'therm', 'exp', 'cor'];

interface RouteState {
  brace: { module: ModuleRuntime; readyAt: number; retractAt: number | null } | null;
  overShield: number;
  overShieldDecay: number;
  prism: Partial<Record<DamageType, { value: number; lastHit: number }>>;
  regenAt: number;
  evasion: { until: number; multiplier: number } | null;
  phase: { position: Vec3; noFireS: number } | null;
  noFireUntil: number;
  brokenLinkUntil: number;
  energyLockUntil: number;
  inactiveUntil: Map<number, number>;
  cooldowns: Map<string, number>;
  intrusion: { module: ModuleRuntime; targetId: number; effect: IntrusionEffect; readyAt: number } | null;
  resonance: { targetId: number; until: number; multiplier: number } | null;
  corrosion: { stacks: number; until: number } | null;
  nextPulseAt: number;
}

const routes = new WeakMap<ShipEntity, RouteState>();

function routeState(ship: ShipEntity): RouteState {
  const current = routes.get(ship);
  if (current) return current;
  const created: RouteState = {
    brace: null, overShield: 0, overShieldDecay: 0, prism: {}, regenAt: 0,
    evasion: null, phase: null, noFireUntil: 0, brokenLinkUntil: 0, energyLockUntil: 0,
    inactiveUntil: new Map(), cooldowns: new Map(), intrusion: null, resonance: null, corrosion: null, nextPulseAt: 0,
  };
  routes.set(ship, created);
  return created;
}

export const craftLinkBreakRemaining = (ship: ShipEntity, at: number): number => Math.max(0, (routes.get(ship)?.brokenLinkUntil ?? 0) - at);
export const craftLinkBroken = (ship: ShipEntity, at: number): boolean => craftLinkBreakRemaining(ship, at) > 0;
export function restoreCraftLinkBreak(ship: ShipEntity, at: number, remainingS: number): void {
  if (remainingS > 0) routeState(ship).brokenLinkUntil = at + remainingS;
}
export const energyLocked = (ship: ShipEntity, at: number): boolean => (routes.get(ship)?.energyLockUntil ?? 0) > at;
export const moduleDisabled = (ship: ShipEntity, slot: number, at: number): boolean => (routes.get(ship)?.inactiveUntil.get(slot) ?? 0) > at;
export const braced = (ship: ShipEntity, at: number): boolean => (routes.get(ship)?.brace?.readyAt ?? Infinity) <= at;
export const braceBlocksTravel = (ship: ShipEntity): boolean => routes.get(ship)?.brace != null;
export const overchargeHp = (ship: ShipEntity): number => routes.get(ship)?.overShield ?? 0;

export function resonanceMultiplier(parent: ShipEntity, targetId: number, at: number): number {
  const pulse = routes.get(parent)?.resonance;
  return pulse?.targetId === targetId && pulse.until > at ? pulse.multiplier : 1;
}

export function activateResonance(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, target: ShipEntity): Fail | null {
  const state = routeState(ship);
  const params = module.type.params ?? {};
  const blocked = cooldown(state, 'resonanceGland', sys.time) ?? spendEnergy(ship, (module.type.energyCost ?? 0) / ship.fitted.attrs.energyMax);
  if (blocked) return blocked;
  state.resonance = { targetId: target.id, until: sys.time + (params.durationS ?? 30), multiplier: 1 + (params.subcraftDamage ?? 20) / 100 };
  state.cooldowns.set('resonanceGland', sys.time + (params.cooldownS ?? 60));
  markModule(sys, module);
  module.once = true;
  module.nextCycleAt = sys.time + (params.cooldownS ?? 60);
  return null;
}

export function routeBlocksWeapon(ship: ShipEntity, at: number): boolean {
  const state = routes.get(ship);
  return !!state && (state.noFireUntil > at || (state.evasion?.until ?? 0) > at);
}

export function routeBlocksLock(ship: ShipEntity, at: number): boolean {
  return (routes.get(ship)?.evasion?.until ?? 0) > at;
}

export function routeWeapon(ship: ShipEntity, type: ModuleType, at: number): ModuleType {
  if (!braced(ship, at) || type.family !== 'turret' || !type.damage?.kin) return type;
  const params = routes.get(ship)?.brace?.module.type.params;
  const range = 1 + (params?.kinRange ?? 30) / 100;
  return { ...type, optimal: (type.optimal ?? 0) * range, falloff: (type.falloff ?? 0) * range,
    damage: { ...type.damage, kin: type.damage.kin * (1 + (params?.kinDamage ?? 20) / 100) } };
}

export function routeEnergyCost(ship: ShipEntity, type: ModuleType): number {
  const base = type.energyCost ?? 0;
  if (type.family === 'commandLink') return base * shipBonusMultiplier(ship, 'commandLinkCost');
  return base > 0 && type.family === 'turret' && type.damage?.therm ? base * shipBonusMultiplier(ship, 'energyWeaponCost') : base;
}

function cooldown(state: RouteState, key: string, at: number): Fail | null {
  const until = state.cooldowns.get(key) ?? 0;
  return until > at ? { code: 'ON_COOLDOWN', params: { until } } : null;
}

function spendEnergy(ship: ShipEntity, fraction: number): Fail | null {
  const cost = ship.fitted.attrs.energyMax * fraction;
  if (ship.energy < cost) return { code: 'NOT_ENOUGH_ENERGY' };
  ship.energy -= cost;
  return null;
}

function markModule(sys: StarSystem, module: ModuleRuntime): void {
  module.active = true;
  module.stopping = false;
  module.cycleStart = sys.time;
  module.nextCycleAt = Infinity;
}

export function braceToggleTime(ship: ShipEntity, type: ModuleType): number {
  return Math.max(1, (type.params?.deployS ?? 15) + (ship.shipType.params?.anchorToggleSPerLevel ?? 0) * ship.skillLevel);
}

export function deployBrace(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime): Fail | null {
  const state = routeState(ship);
  if (state.brace || ship.transit || ship.warp || cloaked(ship)) return { code: 'INVALID_INPUT' };
  state.brace = { module, readyAt: sys.time + braceToggleTime(ship, module.type), retractAt: null };
  ship.cmd = { kind: 'stop' };
  ship.vel = v3();
  ship.state = 'idle';
  ship.protection = null;
  markModule(sys, module);
  return null;
}

export function retractBrace(sys: StarSystem, ship: ShipEntity): void {
  const brace = routes.get(ship)?.brace;
  if (!brace || brace.retractAt != null) return;
  brace.module.stopping = true;
  brace.retractAt = sys.time + braceToggleTime(ship, brace.module.type);
}

export function overchargeShield(sys: StarSystem, ship: ShipEntity, type: ModuleType): Fail | null {
  const state = routeState(ship);
  const params = type.params ?? {};
  const blocked = cooldown(state, 'shieldOvercharger', sys.time) ?? spendEnergy(ship, (params.capPct ?? 25) / 100);
  if (blocked) return blocked;
  state.overShield = ship.hpMax.shield * (params.shieldPct ?? 30) / 100;
  state.overShieldDecay = state.overShield * (params.decayPctPerS ?? 3) / 100;
  state.cooldowns.set('shieldOvercharger', sys.time + (params.cooldownS ?? 30));
  return null;
}

export function phaseBlink(sys: StarSystem, ship: ShipEntity, type: ModuleType, direction: Vec3, distanceM: number, anchored: boolean): Fail | null {
  const params = type.params ?? {};
  const range = (params.rangeKm ?? 0) * 1000;
  if (!direction || ![direction.x, direction.y, direction.z, distanceM].every(Number.isFinite) || len(direction) === 0 || distanceM <= 0) return { code: 'INVALID_INPUT' };
  if (distanceM > range) return { code: 'OUT_OF_RANGE', params: { distance: distanceM, required: range } };
  if (ship.warp || ship.transit || cloaked(ship) || anchored || shortScrambled(ship, sys.time)) return { code: 'INVALID_INPUT', params: { reason: 'phaseBlocked' } };
  const state = routeState(ship);
  const blocked = cooldown(state, 'phaseBlink', sys.time) ?? spendEnergy(ship, (params.capPct ?? 20) / 100);
  if (blocked) return blocked;
  state.phase = { position: add(ship.pos, scale(norm(direction), distanceM)), noFireS: params.noFireS ?? 2 };
  state.cooldowns.set('phaseBlink', sys.time + (params.cooldownS ?? 60) * shipBonusMultiplier(ship, 'phaseCooldown'));
  ship.protection = null;
  return null;
}

export function phaseEvade(sys: StarSystem, ship: ShipEntity, type: ModuleType | null): Fail | null {
  const params = type?.params ?? {};
  const innate = ship.shipType.params?.innatePhaseEvadeCooldownS;
  if ((!type && innate == null) || ship.warp || ship.transit || cloaked(ship)) return { code: 'INVALID_INPUT' };
  const state = routeState(ship);
  const blocked = cooldown(state, 'phaseEvade', sys.time) ?? spendEnergy(ship, (params.capPct ?? 15) / 100);
  if (blocked) return blocked;
  state.evasion = { until: sys.time + (params.durationS ?? 5), multiplier: params.damageMult ?? 0.4 };
  state.cooldowns.set('phaseEvade', sys.time + (type ? (params.cooldownS ?? 40) * shipBonusMultiplier(ship, 'phaseCooldown') : innate!));
  ship.protection = null;
  return null;
}

export function routeModuleReadyAt(ship: ShipEntity, family: 'shieldOvercharger' | 'phaseEvade'): number {
  return routes.get(ship)?.cooldowns.get(family) ?? 0;
}

export function snapshotPhaseTimers(ship: ShipEntity, realtimeAt: number, numericAt: number): import('@xj/shared/formulas/numericEngagement').PhaseTimers | undefined {
  const state = routes.get(ship);
  if (!state) return undefined;
  const blink = state.cooldowns.get('phaseBlink') ?? 0;
  const evade = state.cooldowns.get('phaseEvade') ?? 0;
  const active = state.evasion;
  if (Math.max(blink, evade, state.noFireUntil, active?.until ?? 0) <= realtimeAt) return undefined;
  const shift = numericAt - realtimeAt;
  return {
    ...(blink > realtimeAt ? { blinkAt: blink + shift } : {}),
    ...(evade > realtimeAt ? { evadeAt: evade + shift } : {}),
    ...(active && active.until > realtimeAt ? { evadeUntil: active.until + shift, evadeK: active.multiplier } : {}),
    ...(state.noFireUntil > realtimeAt ? { noFireUntil: state.noFireUntil + shift } : {}),
  };
}

export function restorePhaseTimers(ship: ShipEntity, realtimeAt: number, numericAt: number,
  timers: import('@xj/shared/formulas/numericEngagement').PhaseTimers): void {
  const { blinkAt = 0, evadeAt = 0, evadeUntil = 0, evadeK, noFireUntil = 0 } = timers;
  if (Math.max(blinkAt, evadeAt, evadeUntil, noFireUntil) <= numericAt) return;
  const state = routeState(ship);
  const shift = realtimeAt - numericAt;
  if (blinkAt > numericAt) state.cooldowns.set('phaseBlink', blinkAt + shift);
  if (evadeAt > numericAt) state.cooldowns.set('phaseEvade', evadeAt + shift);
  if (evadeUntil > numericAt && evadeK != null) state.evasion = { until: evadeUntil + shift, multiplier: evadeK };
  if (noFireUntil > numericAt) state.noFireUntil = noFireUntil + shift;
}

export function prismAndOvercharge(sys: StarSystem, ship: ShipEntity, incoming: DamageVector, anchored: boolean): {
  damage: DamageVector; resists: Resists; overShieldDamage: number; hitShield: boolean;
} {
  const state = routes.get(ship);
  if (!state && ship.shipType.route !== 'huidun') return {
    damage: incoming, resists: ship.fitted.resists, overShieldDamage: 0, hitShield: ship.hp.shield > 0,
  };
  const prism = state?.prism;
  const corrosion = state?.corrosion;
  const etch = corrosion && corrosion.until > sys.time ? corrosion.stacks * 0.03 : 0;
  const brace = braced(ship, sys.time) ? state?.brace?.module.type.params?.armorResist ?? 10 : 0;
  const siegeArmor = siegeDeployed(ship, sys.time) ? ship.shipType.params?.siegeArmorResist ?? 0 : 0;
  let resists = ship.fitted.resists;
  if (prism || brace || siegeArmor || etch) {
    resists = { ...resists, shield: { ...resists.shield }, armor: { ...resists.armor } };
    for (const key of DAMAGE_TYPES) {
      const charge = prism?.[key];
      if (charge) resists.shield[key] = Math.min(0.80, resists.shield[key] + charge.value);
      if (brace) resists.armor[key] = Math.min(0.80, 1 - (1 - resists.armor[key]) * (1 - brace / 100));
      if (siegeArmor) resists.armor[key] = Math.min(0.80, resists.armor[key] + siegeArmor / 100);
      if (etch) resists.armor[key] = Math.max(0, resists.armor[key] - etch);
    }
  }
  const evade = state?.evasion;
  const damageK = evade && evade.until > sys.time ? phaseEvasionDamageMultiplier(evade.multiplier, anchored) : 1;
  let damage = damageK === 1 ? incoming : scaleDamage(incoming, damageK);
  let overShieldDamage = 0;
  const hitShield = ship.hp.shield > 0 || (state?.overShield ?? 0) > 0;
  if (state && state.overShield > 0) {
    const effective = DAMAGE_TYPES.reduce((sum, key) => sum + damage[key] * (1 - resists.shield[key]), 0);
    if (effective > 0) {
      overShieldDamage = Math.min(state.overShield, effective);
      state.overShield -= overShieldDamage;
      damage = scaleDamage(damage, 1 - overShieldDamage / effective);
    }
  }
  return { damage, resists, overShieldDamage, hitShield };
}

type CorrosionSource = Pick<ShipEntity, 'id' | 'owner'>;

interface CorrosionTick {
  source: CorrosionSource;
  target: ShipEntity;
  remaining: number;
  due: number;
  amount: number;
}

const decay = new WeakMap<StarSystem, CorrosionTick[]>();

export interface CorrosionSnapshot {
  sourceId: number;
  sourceOwnerId: number | null;
  targetId: number;
  nextInS: number;
  remaining: number;
  amount: number;
}

export interface CorrosionEtchSnapshot {
  stacks: number;
  remainingS: number;
}

export function snapshotCorrosion(sys: StarSystem): CorrosionSnapshot[] {
  const snapshots: CorrosionSnapshot[] = [];
  for (const effect of decay.get(sys) ?? []) {
    if (sys.ship(effect.target.id) !== effect.target || effect.target.destroyed) continue;
    snapshots.push({ sourceId: effect.source.id, sourceOwnerId: effect.source.owner, targetId: effect.target.id,
      nextInS: effect.due - sys.time, remaining: effect.remaining, amount: effect.amount });
  }
  return snapshots;
}

/** 上层负责将快照的舰船编号映射到当前战场，已毁攻击者也可保留编号和所有者。 */
export function restoreCorrosion(sys: StarSystem, snapshots: readonly CorrosionSnapshot[]): void {
  const ticking = decay.get(sys) ?? [];
  for (const effect of snapshots) {
    const target = sys.ship(effect.targetId);
    if (!target || target.destroyed || effect.remaining <= 0) continue;
    ticking.push({ source: { id: effect.sourceId, owner: effect.sourceOwnerId }, target,
      due: sys.time + effect.nextInS, remaining: effect.remaining, amount: effect.amount });
  }
  if (ticking.length) decay.set(sys, ticking);
}

export function snapshotCorrosionEtch(ship: ShipEntity, at: number): CorrosionEtchSnapshot | undefined {
  const etch = routes.get(ship)?.corrosion;
  if (etch && etch.until > at) return { stacks: etch.stacks, remainingS: etch.until - at };
  return undefined;
}

export function restoreCorrosionEtch(ship: ShipEntity, at: number, etch: CorrosionEtchSnapshot | undefined): void {
  if (etch && etch.remainingS > 0) {
    routeState(ship).corrosion = { stacks: etch.stacks, until: at + etch.remainingS };
  } else {
    const state = routes.get(ship);
    if (state) state.corrosion = null;
  }
}

export function startCorrosion(sys: StarSystem, source: ShipEntity, target: ShipEntity, damage: DamageVector): DamageVector {
  if (damage.cor <= 0) return damage;
  if (target.hp.shield === 0 && overchargeHp(target) === 0) {
    const s = routeState(target);
    const previous = s.corrosion && s.corrosion.until > sys.time ? s.corrosion.stacks : 0;
    s.corrosion = { stacks: Math.min(5, previous + 1), until: sys.time + 15 };
  }
  const ticking = decay.get(sys) ?? [];
  ticking.push({ source: { id: source.id, owner: source.owner }, target, remaining: 8, due: sys.time + 1, amount: damage.cor * 0.4 / 8 });
  decay.set(sys, ticking);
  return { ...damage, cor: damage.cor * 0.6 };
}

export function stepCorrosion(sys: StarSystem, hit: (source: CorrosionSource, target: ShipEntity, amount: number) => void): void {
  const ticking = decay.get(sys);
  if (!ticking) return;
  let keep = 0;
  for (const effect of ticking) {
    if (sys.ship(effect.target.id) !== effect.target || effect.target.destroyed) continue;
    while (effect.due <= sys.time && effect.remaining > 0 && !effect.target.destroyed) {
      hit(effect.source, effect.target, effect.amount);
      effect.due++;
      effect.remaining--;
    }
    if (effect.remaining > 0 && !effect.target.destroyed) ticking[keep++] = effect;
  }
  ticking.length = keep;
  if (!keep) decay.delete(sys);
}

export function noteRouteHit(sys: StarSystem, ship: ShipEntity, original: DamageVector, dealt: number, hitShield: boolean): void {
  const params = ship.shipType.params ?? {};
  if (dealt <= 0 || damageTotal(original) <= 0) return;
  if (ship.shipType.route === 'huidun' && hitShield) {
    const prism = routeState(ship).prism;
    for (const key of DAMAGE_TYPES) if (original[key] > 0) {
      const previous = prism[key]?.value ?? 0;
      prism[key] = { value: Math.min((params.prismMaxPct ?? 20) / 100, previous + (params.prismStepPct ?? 2) / 100), lastHit: sys.time };
    }
  }
  if (ship.shipType.route === 'huoti' && dealt >= ship.hpMax.armor * (params.traumaThresholdPct ?? 8) / 100) {
    routeState(ship).regenAt = sys.time + (params.traumaPauseS ?? 6);
  }
}

export function beginIntrusion(sys: StarSystem, ship: ShipEntity, module: ModuleRuntime, target: ShipEntity, effect: IntrusionEffect): Fail | null {
  if (!isLocked(sys, ship, target.id) || module.type.family !== 'intrusionLink' || ewarEffectScale(target.shipType.class, 'intrusionLink') === 0) return { code: 'ILLEGAL_TARGET' };
  if (effect === 'breakLink' && target.shipType.route === 'zhixie') return { code: 'ILLEGAL_TARGET', params: { reason: 'immuneLink' } };
  const params = module.type.params ?? {};
  if (dist(ship.pos, target.pos) > (params.range ?? 25_000)) return { code: 'OUT_OF_RANGE' };
  const state = routeState(ship);
  if (state.intrusion) return { code: 'ALREADY_TAKEN' };
  const blocked = cooldown(state, 'intrusionLink', sys.time) ?? spendEnergy(ship, (module.type.energyCost ?? 0) / ship.fitted.attrs.energyMax);
  if (blocked) return blocked;
  const duration = intrusionDuration(target.shipType, target.fitted.attrs.scanStrength ?? 10, ship.fitted.attrs.intrusionStrength ?? 10);
  state.intrusion = { module, targetId: target.id, effect, readyAt: sys.time + duration };
  module.targetId = target.id;
  markModule(sys, module);
  return null;
}

function finishIntrusion(sys: StarSystem, state: RouteState, target: ShipEntity): void {
  const intrusion = state.intrusion!;
  const params = intrusion.module.type.params ?? {};
  const targetState = routeState(target);
  if (intrusion.effect === 'breakLink') targetState.brokenLinkUntil = sys.time + (params.linkCutS ?? 20);
  else if (intrusion.effect === 'blockEnergy') targetState.energyLockUntil = sys.time + (params.energyLockS ?? 15);
  else {
    const modules = target.modules.filter((module) => module.active);
    for (let count = 0; count < (params.disabledModules ?? 2) && modules.length; count++) {
      const [module] = modules.splice(Math.floor(sys.rng() * modules.length), 1);
      module.active = false;
      module.stopping = false;
      module.targetId = null;
      targetState.inactiveUntil.set(module.slot, sys.time + (params.disableS ?? 15));
    }
  }
}

export function stepRoutes(sys: StarSystem, dt: number): void {
  for (const ship of sys.ships()) {
    const state = routes.get(ship);
    if (ship.shipType.mechanics?.includes('distributedSensing') && !ship.warp && (state?.nextPulseAt ?? 0) <= sys.time) {
      routeState(ship).nextPulseAt = sys.time + 30;
      detectCloaked(sys, ship, 30_000, (ship.fitted.attrs.scanStrength ?? 10) * 1.5, 10);
    }
    if (state?.phase) {
      ship.pos = state.phase.position;
      state.noFireUntil = sys.time + dt + state.phase.noFireS;
      state.phase = null;
      sys.combat.missiles = sys.combat.missiles.filter((missile) => missile.dst !== ship.id);
    }
    if (state?.brace && (!state.brace.module.active || (state.brace.retractAt ?? Infinity) <= sys.time + dt)) {
      state.brace.module.active = false;
      state.brace.module.stopping = false;
      state.brace = null;
    }
    if (state?.overShield) state.overShield = Math.max(0, state.overShield - state.overShieldDecay * dt);
    if (state) for (const key of DAMAGE_TYPES) {
      const charge = state.prism[key];
      if (charge && sys.time - charge.lastHit >= 10) {
        charge.value = Math.max(0, charge.value - (ship.shipType.params?.prismStepPct ?? 2) / 100 * dt);
        if (charge.value === 0) delete state.prism[key];
      }
    }
    if (ship.shipType.route === 'huoti' && (state?.regenAt ?? 0) <= sys.time) {
      const repair = shipBonusMultiplier(ship, 'regenRate') * dt / 100;
      ship.hp.armor = Math.min(ship.hpMax.armor, ship.hp.armor + ship.hpMax.armor * (ship.shipType.params?.regenArmorPctPerS ?? 0.4) * repair);
      ship.hp.structure = Math.min(ship.hpMax.structure, ship.hp.structure + ship.hpMax.structure * (ship.shipType.params?.regenHullPctPerS ?? 0.2) * repair);
    }
    const intrusion = state?.intrusion;
    if (!state || !intrusion) continue;
    const target = sys.ship(intrusion.targetId);
    const params = intrusion.module.type.params ?? {};
    const interrupted = !intrusion.module.active || intrusion.module.stopping || !target || !isLocked(sys, ship, target.id)
      || dist(ship.pos, target.pos) > (params.range ?? 25_000) || target.warp || cloaked(target);
    if (interrupted || intrusion.readyAt <= sys.time) {
      if (target && !interrupted) finishIntrusion(sys, state, target);
      intrusion.module.active = false;
      intrusion.module.stopping = false;
      intrusion.module.targetId = null;
      state.intrusion = null;
      state.cooldowns.set('intrusionLink', sys.time + (params.cooldownS ?? 30));
    }
  }
}
