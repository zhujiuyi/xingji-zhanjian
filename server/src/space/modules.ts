import { computeShipAttributes, withFittedWeapon } from '@xj/shared/formulas/fitting';
import { motionTau } from '@xj/shared/formulas/motion';
import { dist } from '@xj/shared/math/vec3';
import type { Modifier, ModuleType } from '@xj/shared/config/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { ModuleRuntime, ShipEntity } from './entity';
import type { StarSystem } from './starSystem';
import { isLocked, structureTarget } from './targeting';
import { activateMiner } from './mining';
import { activateWreckModule, isWreckModule } from '../wreck/sim';
import { isOffensiveEwar } from '@xj/shared/formulas/tacticalSystems';
import { activateCloak, cloaked, isCloakModule, revealCloak } from './cloak';
import { combatWeapon, electronicRangeMultiplier, shortScrambled } from './ewar';
import { validateField } from './interdiction';
import { activateResonance, beginIntrusion, deployBrace, moduleDisabled, overchargeShield, phaseEvade, retractBrace, routeBlocksWeapon, routeEnergyCost, routeModuleReadyAt, routeWeapon } from './routeMechanics';
import type { IntrusionEffect } from '@xj/shared/combatSystems/types';
import { moduleBurned, overloadMultiplier } from './heat';
import { chargeSuperweapon, siegeDeployed, superweaponTarget } from './siegeWeapons';

/** 交战计时（秒，《操作与界面设计》1.4）。 */
export const COMBAT_TIMER_S = 60;
const COMMAND_ATTRIBUTE_CAP = 1.30;

export function commandDamageMultiplier(ship: ShipEntity): number {
  const link = ship.groupLinkMods?.find((mod) => mod.attr === 'weaponDamage')?.value ?? 0;
  return Math.min(COMMAND_ATTRIBUTE_CAP, (ship.fleetCommand?.damage ?? 1) * (1 + link / 100));
}

function commandFittingModifiers(ship: ShipEntity): Modifier[] {
  const commander = ship.fleetCommand;
  const links = ship.groupLinkMods ?? [];
  if (!commander) return links;
  const factor = (attr: string) => 1 + (links.find((mod) => mod.attr === attr)?.value ?? 0) / 100;
  const combined = {
    weaponDamage: commandDamageMultiplier(ship),
    shieldHp: Math.min(COMMAND_ATTRIBUTE_CAP, commander.hp * factor('shieldHp')),
    armorHp: Math.min(COMMAND_ATTRIBUTE_CAP, commander.hp * factor('armorHp')),
    structureHp: Math.min(COMMAND_ATTRIBUTE_CAP, commander.hp * factor('structureHp')),
    maxSpeed: Math.min(COMMAND_ATTRIBUTE_CAP, commander.speed * factor('maxSpeed')),
    alignTime: Math.max(2 - COMMAND_ATTRIBUTE_CAP, commander.align * factor('alignTime')),
  };
  const modifiers: Modifier[] = links.filter((mod) => !(mod.attr in combined));
  for (const [attr, multiplier] of Object.entries(combined)) {
    if (multiplier !== 1) modifiers.push({ attr, op: 'pct', value: (multiplier - 1) * 100 });
  }
  if (commander.resist) modifiers.push({ attr: 'resistAll', op: 'add', value: commander.resist * 100 });
  return modifiers;
}

/** 模块是否需要目标（采矿器的目标是小行星，M2）。 */
/** 对目标生效的辅助模块（M4 任务 4d）：远程维修、能量战、电子干扰、跃迁扰断、无人机 */
export const TARGETED_UTILITY = ['remoteShield', 'remoteArmor', 'remoteHull', 'remoteEnergy', 'energyNeutralizer', 'energyVampire', 'ecm', 'sensorDampener', 'trackingDisruptor', 'targetPainter', 'warpScrambler', 'warpDisruptor', 'webifier', 'intrusionLink', 'resonanceGland', 'drone'] as const;
/** 对友方使用、不算交战的模块 */
export const FRIENDLY_FAMILIES = ['remoteShield', 'remoteArmor', 'remoteHull', 'remoteEnergy'] as const;
export const isRemoteRepair = (type: ModuleType): boolean => type.family === 'remoteShield' || type.family === 'remoteArmor' || type.family === 'remoteHull';

export const needsTarget = (t: ModuleType): boolean =>
  t.family === 'turret' || t.family === 'missile' || t.family === 'superweapon' || t.family === 'miner' || isWreckModule(t) || (TARGETED_UTILITY as readonly string[]).includes(t.family);

/** 武器的最远有效射程：炮塔 = 最佳 + 2 × 衰减（命中率降到 0），导弹 = 飞行速度 × 飞行时间。 */
export function maxRangeOf(t: ModuleType): number {
  if (t.family === 'superweapon') return Infinity; // 受实时锁定距离约束。
  if (t.family === 'turret') return (t.optimal ?? 0) + 2 * (t.falloff ?? 0);
  if (t.family === 'missile' && t.missile) return t.missile.speed * t.missile.flightTime;
  if (t.family === 'miner' && t.harvest) return t.harvest.range;
  const p = t.params ?? {};
  if (p.optimal != null) return p.optimal + 2 * (p.falloff ?? 0);
  if (p.range != null) return p.range;
  if (t.family === 'drone') return 40_000;
  if (t.family === 'resonanceGland') return 60_000;
  return 0;
}

/** 能打建筑的模块（M5）：炮塔、导弹、带伤害的无人机 */
export const isStructureWeapon = (t: ModuleType): boolean => t.family === 'turret' || t.family === 'missile' || t.family === 'superweapon' || (t.family === 'drone' && !!t.damage);

export function liveModuleType(sys: StarSystem, ship: ShipEntity, type: ModuleType): ModuleType {
  return combatWeapon(ship, routeWeapon(ship, type, sys.time), sys.time);
}

export function liveModuleRange(sys: StarSystem, ship: ShipEntity, type: ModuleType): number {
  const range = maxRangeOf(liveModuleType(sys, ship, type));
  if (isOffensiveEwar(type.family) && type.family !== 'intrusionLink' || type.family === 'warpScrambler' || type.family === 'warpDisruptor' || type.family === 'webifier') {
    return range * electronicRangeMultiplier(ship, sys.time);
  }
  return range;
}

export function moduleAt(ship: ShipEntity, slot: number): ModuleRuntime | undefined {
  return ship.modules.find((m) => m.slot === slot);
}

/** 激活模块（《操作与界面设计》2.2 激活规则）。周期在下一个模拟步开始结算。 */
export function activate(
  sys: StarSystem,
  shipId: number,
  slot: number,
  targetId: number | null,
  once: boolean,
  options: { authorizedPvp?: boolean; preview?: boolean; intrusionEffect?: IntrusionEffect } = {},
): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  if (ship.warp) return { code: 'INVALID_INPUT', params: { reason: 'warping' } };
  if (ship.transit) return { code: 'INVALID_INPUT', params: { reason: ship.state } };
  const m = moduleAt(ship, slot);
  if (!m) return { code: 'INVALID_INPUT', params: { field: 'slot' } };
  if (m.mount?.online === false) return { code: 'INVALID_INPUT', params: { reason: 'moduleOffline' } };
  if (m.heatRepairAt != null) return { code: 'ON_COOLDOWN', params: { reason: 'moduleRepairing' } };
  if (moduleBurned(m)) return { code: 'INVALID_INPUT', params: { reason: 'moduleBurned' } };
  const family = m.type.family;
  if (moduleDisabled(ship, slot, sys.time)) return { code: 'ON_COOLDOWN', params: { reason: 'moduleDisabled' } };
  if (isCloakModule(m.type)) return activateCloak(sys, ship, m, options.preview);
  if (cloaked(ship)) return { code: 'INVALID_INPUT', params: { reason: 'cloaked' } };
  if (family === 'microwarpdrive' && shortScrambled(ship, sys.time)) return { code: 'WARP_SCRAMBLED' };
  if ((m.type.damage || family === 'superweapon') && routeBlocksWeapon(ship, sys.time)) return { code: 'ON_COOLDOWN', params: { reason: 'phaseWeaponDelay' } };
  if (m.type.params?.siegeOnly && !siegeDeployed(ship, sys.time)) return { code: 'INVALID_INPUT', params: { reason: 'siegeStance' } };
  if (family === 'superweapon' && ship.shipType.class !== 'titan') return { code: 'INVALID_INPUT', params: { reason: 'superWeaponHull' } };
  if (family === 'superweapon' && (m.superReadyAt ?? 0) > sys.time) return { code: 'ON_COOLDOWN', params: { reason: 'superWeaponCooldown' } };
  if (family === 'phaseBlink') return { code: 'INVALID_INPUT', params: { reason: 'phaseDirectionRequired' } };
  if (family === 'interdictionField') {
    const error = validateField(sys, ship);
    if (error) return error;
  }
  if (m.active) {
    // 循环中再次激活：取消“待停止”
    if (!options.preview) m.stopping = false;
    return null;
  }
  if (m.type.family === 'miner') return activateMiner(sys, ship, m, targetId, once);
  if (isWreckModule(m.type)) return activateWreckModule(sys, ship, m, sys.wreck(targetId ?? ship.activeTarget), once);
  let tid: number | null = null;
  let startsCombat = false;
  if (needsTarget(m.type)) {
    tid = targetId ?? ship.activeTarget;
    if (tid == null || !isLocked(sys, ship, tid)) return { code: 'ILLEGAL_TARGET', params: { reason: 'notLocked' } };
    // 玩家建筑（M5）：只有武器（炮塔、导弹、带伤害的无人机）能打；距离按到外壳；算交战
    const structure = structureTarget(sys, tid);
    if (structure) {
      const repair = isRemoteRepair(m.type);
      if (repair ? !sys.siege.canRepairDevice(structure, ship) : !isStructureWeapon(m.type)) return { code: 'ILLEGAL_TARGET' };
      startsCombat = !repair && ship.owner != null;
      const ds = Math.max(0, dist(ship.pos, structure.pos) - structure.radius);
      const rs = liveModuleRange(sys, ship, m.type);
      if (ds > rs) return { code: 'OUT_OF_RANGE', params: { distance: Math.round(ds), required: Math.round(rs) } };
    }
    const target = structure ? null : sys.ship(tid);
    if (!structure && !target) return { code: 'ILLEGAL_TARGET' };
    if (family === 'superweapon' && !superweaponTarget(sys, (structure ?? target)!)) return { code: 'ILLEGAL_TARGET', params: { reason: 'superWeaponTarget' } };
    if (target) {
      const friendly = (FRIENDLY_FAMILIES as readonly string[]).includes(m.type.family);
      const pvp = !friendly && ship.owner != null && target.owner != null && target.owner !== ship.owner && target.isPlayerShip;
      if (pvp && sys.layout.band === 'high' && !options.authorizedPvp) return { code: 'ILLEGAL_TARGET', params: { reason: 'highsecNoPvp' } };
      startsCombat = pvp;
      const d = dist(ship.pos, target.pos);
      const range = liveModuleRange(sys, ship, m.type) * overloadMultiplier(m, 'electronic', true);
      if (d > range) return { code: 'OUT_OF_RANGE', params: { distance: Math.round(d), required: Math.round(range) } };
    }
  }
  const cost = routeEnergyCost(ship, m.type);
  if (cost > ship.energy) {
    return { code: 'NOT_ENOUGH_ENERGY', params: { need: cost, have: Math.floor(ship.energy) } };
  }
  if (options.preview) return null;
  if (family === 'anchorBrace') return deployBrace(sys, ship, m);
  if (family === 'resonanceGland') {
    const target = sys.ship(tid);
    return target ? activateResonance(sys, ship, m, target) : { code: 'ILLEGAL_TARGET' };
  }
  if (family === 'intrusionLink') {
    const target = sys.ship(tid);
    if (!target) return { code: 'ILLEGAL_TARGET' };
    const error = beginIntrusion(sys, ship, m, target, options.intrusionEffect ?? 'disableModules');
    if (!error) {
      if (startsCombat) ship.combatTimerUntil = sys.time + COMBAT_TIMER_S;
      if (ship.protection?.kind !== 'ejection') ship.protection = null;
    }
    return error;
  }
  if (family === 'shieldOvercharger' || family === 'phaseEvade') {
    const error = family === 'shieldOvercharger' ? overchargeShield(sys, ship, m.type) : phaseEvade(sys, ship, m.type);
    if (error) return error;
    m.active = true;
    m.stopping = false;
    m.once = true;
    m.cycleStart = sys.time;
    m.nextCycleAt = routeModuleReadyAt(ship, family);
    return null;
  }
  if (ship.protection?.kind !== 'ejection') ship.protection = null;
  if (startsCombat) ship.combatTimerUntil = sys.time + COMBAT_TIMER_S;
  if (family === 'superweapon') {
    chargeSuperweapon(sys, ship, m, tid!);
    return null;
  }
  m.active = true;
  m.stopping = false;
  m.once = once;
  m.pendingRemoteRepair = undefined;
  m.targetId = tid;
  m.cycleStart = sys.time;
  m.nextCycleAt = sys.time; // 下一个模拟步开始第一个周期
  return null;
}

/** 停止模块：本轮结束后停止（不能中途取消）。 */
export function deactivate(sys: StarSystem, shipId: number, slot: number): Fail | null {
  const ship = sys.ship(shipId);
  if (!ship) return { code: 'INVALID_INPUT', params: { field: 'shipId' } };
  const m = moduleAt(ship, slot);
  if (!m) return { code: 'INVALID_INPUT', params: { field: 'slot' } };
  if (isCloakModule(m.type)) { revealCloak(sys, ship); return null; }
  if (m.type.family === 'anchorBrace') { retractBrace(sys, ship); return null; }
  if (m.type.family === 'superweapon') {
    m.active = false;
    m.stopping = false;
    m.targetId = null;
    return null;
  }
  if (m.active) {
    // 还没开始第一个周期的直接停
    if (m.nextCycleAt <= sys.time && m.cycleStart === m.nextCycleAt) {
      m.active = false;
      m.stopping = false;
    } else m.stopping = true;
  }
  return null;
}

/** 进入跃迁时，需要目标的模块立即停止。 */
export function stopTargetedModules(ship: ShipEntity): void {
  for (const m of ship.modules) {
    if (m.active && needsTarget(m.type)) {
      m.active = false;
      m.stopping = false;
      m.targetId = null;
    }
  }
}

/** 主动模块状态变化后重算属性（推进加力器影响最大速度）。保持当前血量不变。 */
export function refreshFitted(ship: ShipEntity): void {
  const active = ship.modules.filter((m) => m.active && !needsTarget(m.type)).map((m) => {
    const scale = overloadMultiplier(m, 'propulsion');
    if (scale === 1) return m.type;
    return { ...m.type, modifiers: m.type.modifiers?.map((mod) => mod.attr === 'maxSpeed' && mod.value > 0 ? { ...mod, value: mod.value * scale } : mod) };
  });
  const previous = ship.fitted;
  const fitted = computeShipAttributes(ship.shipType, ship.modulesFitted, ship.skillLevel, active, [...ship.skillMods, ...commandFittingModifiers(ship)]);
  ship.fitted = fitted;
  if (fitted.weaponRangeMult !== previous.weaponRangeMult || fitted.missileFlightTimeMult !== previous.missileFlightTimeMult
    || fitted.missileExplosionVelocityMult !== previous.missileExplosionVelocityMult) {
    for (const module of ship.modules) {
      if (module.unfittedWeapon) module.type = withFittedWeapon(module.unfittedWeapon, fitted);
    }
  }
  const a = fitted.attrs;
  ship.tau = motionTau(a.alignTime, a.mass / ship.baseMass, a.agility);
}
