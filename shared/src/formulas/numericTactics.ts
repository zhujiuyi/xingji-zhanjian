import type { ConfigPack, DamageVector, ModuleType, RouteKey, ShipAttributes, ShipType } from '../config/types';
import { damageTotal, effectiveHp, scaleDamage, type Resists } from './combat';
import { computeShipAttributes, dominantWeapon, fittedDamage, withFittedWeapon } from './fitting';
import { mountedReplicaEquipment } from './fusion';
import { motionTau } from './motion';
import { PHASE_ANCHOR_KEY, pointDefenseSpec, type PointDefenseSpec } from './deployables';
import { isOffensiveEwar } from './tacticalSystems';
import { isBattleUav, npcAircraftBays, type AircraftLoadout } from './aircraft';

export interface NumericTactics {
  aircraft?:AircraftLoadout;
  route?: RouteKey;
  ewar: boolean;
  detection: boolean;
  canAmbush: boolean;
  anchor: boolean;
  tackle: number;
  fields: number;
  armorPerS: number;
  structurePerS: number;
  hatchLimit: number;
  hatchPerS: number;
  hatchDps: number;
  fighterDps: number;
  uavDps: number;
  deployments: NumericDeployment[];
  attrs: ShipAttributes;
  resists: Resists;
  defenses?: { slots: number[]; resists: Resists[] };
  modules: NumericModule[];
  mainWeapon?: NumericModule;
  radius: number;
  startRange: number;
  tau: number;
  propulsion?: { speed: number; signature: number; tau: number };
  shipClass: ShipType['class'];
  weaponDamageType?: ShipType['weaponDamageType'];
  params: Record<string, number>;
  ewarStrength: number;
  phaseCooldown: number;
  anchorDelayAdj: number;
  commandLinkCost: number;
  activeEffectiveHp?: number;
  siege?: { setupS: number; armorResist: number };
  fighters: NumericFighter[];
  uavs: NumericUav[];
}

export interface NumericFighter {
  typeKey: string;
  damage: DamageVector;
  cycleS: number;
  speed: number;
  range: number;
  tracking: number;
  signature: number;
}

export interface NumericUav {
  typeKey: string;
  speed: number;
  weapons: NumericModule[];
}

export interface NumericModule extends Pick<ModuleType,
  'key' | 'family' | 'size' | 'cycleTime' | 'missile' | 'optimal' | 'falloff' | 'weaponSig' | 'tracking' | 'params' | 'mechanics'> {
  /** 实装伤害与追踪，周期费用已含舰体减费。 */
  damage?: DamageVector;
  range: number;
  cycleS: number;
  cost: number;
}

export function numericModuleRange(type: Pick<ModuleType, 'family' | 'optimal' | 'falloff' | 'params' | 'missile'>, falloffs = 2): number {
  if (type.family === 'turret') return (type.optimal ?? 0) + falloffs * (type.falloff ?? 0);
  if (type.missile) return type.missile.speed * type.missile.flightTime;
  const p = type.params ?? {};
  if (p.optimal != null) return p.optimal + falloffs * (p.falloff ?? 0);
  return p.range ?? (type.family === 'drone' ? 40_000 : type.family === 'resonanceGland' ? 60_000 : 0);
}

export interface NumericDeployment {
  typeKey: string;
  count: number;
  shield: number;
  armor: number;
  structure: number;
  dps: number;
  deployS: number;
  optimal: number;
  tracking: number;
  weaponSig: number;
  pointDefense?: boolean;
  interception?: PointDefenseSpec;
  phaseAnchorRange?: number;
}

const dps = (type: Pick<ModuleType, 'damage' | 'cycleTime'>): number => type.damage ? damageTotal(type.damage) / (type.cycleTime ?? 1) : 0;
const profiles = new WeakMap<ConfigPack, Map<string, NumericTactics>>();

/** 战略舰队使用已配置的标准装配，据此判定可用路线能力。 */
export function numericTactics(pack: ConfigPack, ship: ShipType, fitting: string, skillLevel: number): NumericTactics {
  let cache = profiles.get(pack);
  if (!cache) profiles.set(pack, cache = new Map());
  const cacheKey = `${fitting}:${skillLevel}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const fit = pack.fittings[fitting];
  const modules = fit.modules.map((key) => pack.modules[key]).filter(Boolean)
    .map((module) => mountedReplicaEquipment(pack.fusion, ship.key, module));
  const params = ship.params ?? {};
  const bonus = (attr: string): number => ship.bonuses.reduce((scale, mod) =>
    mod.attr === attr && mod.op === 'pct' ? scale * (1 + mod.value * (mod.perLevel ? skillLevel : 1) / 100) : scale, 1);
  const fitted = computeShipAttributes(ship, modules, skillLevel);
  const fittedModules = (types: ModuleType[], fit: ReturnType<typeof computeShipAttributes>, energyWeaponCost = 1): NumericModule[] =>
    types.map((module) => {
      const type = withFittedWeapon(module, fit);
      const { key, family, size, cycleTime, missile, optimal, falloff, weaponSig, params, mechanics } = type;
      return {
        key, family, size, cycleTime, missile, optimal, falloff, weaponSig, params, mechanics,
        range: numericModuleRange(type), cycleS: Math.max(1, Math.ceil(type.cycleTime ?? type.params?.cycleS ?? 1)),
        cost: (type.energyCost ?? 0) * (type.family === 'turret' && type.damage?.therm ? energyWeaponCost : 1),
        ...(type.damage ? { damage: fittedDamage(fit, module, type.damage) } : {}),
        ...(type.tracking == null ? {} : { tracking: type.tracking * fit.weaponTrackingMult[type.size] }),
      };
    });
  const armament = fittedModules(modules, fitted, bonus('energyWeaponCost'));
  const mainWeapon = dominantWeapon(armament, (type) => type);
  const bay = Object.entries(fit.bays ?? {}).flatMap(([key, quantity]) => pack.modules[key] && quantity > 0 ? [{ type: pack.modules[key], quantity }] : []);
  let fighterDps = 0;
  let fighterSlots = ship.attributes.hangarSlots ?? 0;
  const fighters: NumericFighter[] = [];
  const aircraft:AircraftLoadout={limits:{fighter:fighterSlots,uav:ship.attributes.uavBay??0},profiles:[]};
  for (const { type, quantity } of bay) {
    if (type.family !== 'fighter' || !aircraft.limits.fighter) continue;
    const min = type.params?.squadronMin ?? 3;
    const max = type.params?.squadronMax ?? 6;
    const hp=bonus('fighterHp'),params=type.params??{};
    if (type.damage) fighters.push({
      typeKey: type.key, damage: scaleDamage(type.damage, bonus('fighterDamage')),
      cycleS: Math.max(1, Math.ceil(type.cycleTime ?? params.cycleS ?? 5)),
      speed: params.speed ?? 0, range: type.optimal ?? params.optimal ?? params.range ?? 1_500,
      tracking: type.tracking ?? params.tracking ?? 0.25, signature: type.weaponSig ?? params.weaponSig ?? 40,
    });
    aircraft.profiles.push({typeKey:type.key,kind:'fighter',stock:quantity,minimum:min,maximum:max,
      unitHp:{shield:(params.shield??0)*hp,armor:(params.armor??0)*hp,structure:(params.structure??params.hp??1)*hp},
      cycleS:type.cycleTime??params.cycleS??5,unitDps:dps(type)*bonus('fighterDamage')});
    const groups = Math.min(fighterSlots, Math.floor(quantity / min));
    fighterSlots -= groups;
    fighterDps += Math.min(quantity, groups * max) * dps(type) * bonus('fighterDamage');
  }
  const uavs: NumericUav[] = [];
  let uavDps = 0;
  let uavSlots = aircraft.limits.uav;
  if (uavSlots > 0) for (const [typeKey, stock] of Object.entries(npcAircraftBays(pack, uavSlots, fit.bays))) {
    if (stock <= 0 || !isBattleUav(pack, typeKey)) continue;
    const uavFit = Object.values(pack.fittings).find((candidate) => candidate.shipType === typeKey);
    if (!uavFit) continue;
    const uav = pack.ships[typeKey];
    const { maxSpeed, shieldHp, armorHp, structureHp } = uav.attributes;
    const modules = uavFit.modules.map((key) => pack.modules[key]).filter(Boolean);
    const weapons = fittedModules(modules, computeShipAttributes(uav, modules, skillLevel)).filter((module) => module.damage);
    const unitDps = weapons.reduce((sum, module) => sum + dps(module), 0);
    const cycleS = weapons.length ? Math.min(...weapons.map((module) => module.cycleS)) : 3;
    const deployed = Math.min(uavSlots, stock);
    uavSlots -= deployed;
    uavDps += deployed * unitDps;
    uavs.push({ typeKey, speed: maxSpeed, weapons });
    aircraft.profiles.push({ typeKey, kind: 'uav', stock, minimum: 1, maximum: 1,
      unitHp: { shield: shieldHp, armor: armorHp, structure: structureHp }, cycleS, unitDps });
  }
  // 备货先完整入场；首件在中队发现实际对手时才选择。
  const deployments: NumericDeployment[] = [];
  if (ship.route === 'yinglei' && (params.deployMax ?? 0) > 0) for (const { type, quantity } of bay) {
    if (type.family !== 'deployable' || type.key === 'deploy_forward_dock' && !ship.roles?.includes('dock')) continue;
    const p = type.params ?? {};
    const hp = bonus('deployHp');
    const range = p.optimal ?? p.range ?? 1_500;
    const interception = pointDefenseSpec(type);
    deployments.push({ typeKey: type.key, count: quantity, shield: (p.shield ?? 0) * hp, armor: (p.armor ?? 0) * hp, structure: (p.structure ?? 1) * hp,
      dps: p.dps ?? 0, deployS: (p.deployS ?? 0) * bonus('deployTime'), optimal: range,
      tracking: p.tracking ?? 0, weaponSig: p.weaponSig ?? 40,
      ...(interception ? { pointDefense: true, interception } : {}),
      ...(type.key === PHASE_ANCHOR_KEY ? { phaseAnchorRange: range } : {}),
    });
  }
  const regen = ship.route === 'huoti' ? bonus('regenRate') : 0;
  const defenseSlots = modules.flatMap((module, slot) => module.family === 'adaptiveHardener' || module.family === 'damageControl' ? [slot] : []);
  const defenses = defenseSlots.map((slot) => modules[slot]);
  const combinations = Math.max(1, 2 ** defenseSlots.length);
  const defenseResists = Array.from({ length: combinations }, (_, mask) => mask
    ? computeShipAttributes(ship, modules, skillLevel, defenses.filter((_, bit) => (mask & 1 << bit) !== 0)).resists
    : fitted.resists);
  const propulsion = modules.find((module) => module.family === 'afterburner');
  const boosted = propulsion ? computeShipAttributes(ship, modules, skillLevel, [propulsion]).attrs : null;
  const tau = (attrs: ShipAttributes) => motionTau(attrs.alignTime, attrs.mass / ship.attributes.mass, attrs.agility);
  const tactics: NumericTactics = {
    route: ship.route,
    ewar: modules.some((type) => isOffensiveEwar(type.family)) || bay.some(({ type }) => type.family === 'drone' && (type.params?.jamStrength ?? 0) > 0),
    detection: modules.some((type) => type.family === 'scanPulse') || !!ship.mechanics?.includes('distributedSensing'),
    canAmbush: ship.route === 'qianwang' && modules.some((type) => type.family === 'coherentCloak'),
    anchor: modules.some((type) => type.family === 'anchorBrace'),
    tackle: modules.filter((type) => type.family === 'warpScrambler' || type.family === 'warpDisruptor').length,
    fields: modules.filter((type) => type.family === 'interdictionField').length,
    armorPerS: regen * (params.regenArmorPctPerS ?? 0.4) / 100,
    structurePerS: regen * (params.regenHullPctPerS ?? 0.2) / 100,
    hatchLimit: ship.attributes.hatchBay ?? 0,
    weaponDamageType: ship.weaponDamageType,
    hatchPerS: (ship.attributes.hatchBay ?? 0) > 0 ? 1 / Math.max(1, (params.hatchIntervalS ?? 10) * bonus('hatchInterval')) : 0,
    hatchDps: 12 * bonus('subcraftDamage'), fighterDps, uavDps, deployments,
    ...(aircraft.profiles.length?{aircraft}:{}),
    attrs: fitted.attrs, resists: fitted.resists, modules: armament, mainWeapon, radius: ship.lengthM / 2,
    ...(defenseSlots.length ? { defenses: { slots: defenseSlots, resists: defenseResists } } : {}),
    startRange: Math.max(0, ...armament.filter((type) => type.damage).map((type) => numericModuleRange(type, 1))),
    tau: tau(fitted.attrs), shipClass: ship.class, params,
    ...(boosted ? { propulsion: { speed: boosted.maxSpeed, signature: boosted.signature, tau: tau(boosted) } } : {}),
    ewarStrength: bonus('ewarStrength'), phaseCooldown: bonus('phaseCooldown'),
    anchorDelayAdj: (params.anchorToggleSPerLevel ?? 0) * skillLevel,
    commandLinkCost: bonus('commandLinkCost'),
    activeEffectiveHp: defenseSlots.length ? effectiveHp(
      { shield: fitted.attrs.shieldHp, armor: fitted.attrs.armorHp, structure: fitted.attrs.structureHp }, defenseResists[combinations - 1],
    ) : undefined,
    siege: modules.some((module) => module.params?.siegeOnly) ? { setupS: params.siegeToggleS ?? 30, armorResist: params.siegeArmorResist ?? 0 } : undefined,
    fighters, uavs,
  };
  cache.set(cacheKey, tactics);
  return tactics;
}
