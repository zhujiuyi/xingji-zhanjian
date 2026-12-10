import type { ConfigPack, ModuleType, RouteKey, ShipType } from '../config/types';
import { BASE_RESISTS, damageTotal, effectiveHp } from './combat';
import { computeShipAttributes, fittedDamage } from './fitting';
import { isOffensiveEwar } from './tacticalSystems';
import type { AircraftLoadout } from './aircraft';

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
  approachRange: number;
  maxSpeed: number;
  signature: number;
  missileSpeed?: number;
  phaseBlinkIntervalS?: number;
  corrosiveShare?: number;
  prismCorrosionReduction?: number;
  weaponEnergy?: { capacity: number; regeneration: number; draw: number; poweredShare: number };
  neutralizers?: { range: number; drainPerS: number }[];
  activeEffectiveHp?: number;
  remoteRepairPerS?: { s: number; a: number; h: number };
  remoteRepairPulsesPerS?: { s: number; a: number; h: number };
  siege?: { dps: number; setupS: number; armorResist: number };
  superweapon?: { damage: number; chargeS: number; cooldownS: number };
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
}

const dps = (type: ModuleType): number => type.damage ? damageTotal(type.damage) / (type.cycleTime ?? 1) : 0;

/** 战略舰队使用已配置的标准装配，据此判定可用路线能力。 */
export function numericTactics(pack: ConfigPack, ship: ShipType, fitting: string, skillLevel: number): NumericTactics {
  const fit = pack.fittings[fitting];
  const modules = fit.modules.map((key) => pack.modules[key]).filter(Boolean);
  const params = ship.params ?? {};
  const bonus = (attr: string): number => ship.bonuses.reduce((scale, mod) =>
    mod.attr === attr && mod.op === 'pct' ? scale * (1 + mod.value * (mod.perLevel ? skillLevel : 1) / 100) : scale, 1);
  const bay = Object.entries(fit.bays ?? {}).flatMap(([key, quantity]) => pack.modules[key] && quantity > 0 ? [{ type: pack.modules[key], quantity }] : []);
  let fighterDps = 0;
  let fighterSlots = ship.attributes.hangarSlots ?? 0;
  const aircraft:AircraftLoadout={limits:{fighter:fighterSlots,uav:ship.attributes.uavBay??0},profiles:[]};
  for (const { type, quantity } of bay) {
    if (type.family !== 'fighter' || !aircraft.limits.fighter) continue;
    const min = type.params?.squadronMin ?? 3;
    const max = type.params?.squadronMax ?? 6;
    const hp=bonus('fighterHp'),params=type.params??{};
    aircraft.profiles.push({typeKey:type.key,kind:'fighter',stock:quantity,minimum:min,maximum:max,
      unitHp:{shield:(params.shield??0)*hp,armor:(params.armor??0)*hp,structure:(params.structure??params.hp??1)*hp},
      cycleS:type.cycleTime??params.cycleS??5,unitDps:dps(type)*bonus('fighterDamage')});
    const groups = Math.min(fighterSlots, Math.floor(quantity / min));
    fighterSlots -= groups;
    fighterDps += Math.min(quantity, groups * max) * dps(type) * bonus('fighterDamage');
  }
  const uavFit = Object.values(pack.fittings).find((candidate) => candidate.shipType === 'na_u1');
  const uavDps = !ship.attributes.uavBay || !uavFit ? 0 : ship.attributes.uavBay * uavFit.modules.reduce((sum, key) => sum + dps(pack.modules[key]), 0);
  const uav=pack.ships.na_u1;
  if(aircraft.limits.uav&&uav&&uavFit)aircraft.profiles.push({typeKey:uav.key,kind:'uav',stock:aircraft.limits.uav,minimum:1,maximum:1,
    unitHp:{shield:uav.attributes.shieldHp,armor:uav.attributes.armorHp,structure:uav.attributes.structureHp},cycleS:3,unitDps:uavDps/aircraft.limits.uav});
  // 中队在接敌前停车展开首件，然后进入正常走位。额外部署需要再次停车。
  let deploymentSlots = Math.min(1, params.deployMax ?? 0);
  const deployments: NumericDeployment[] = [];
  for (const { type, quantity } of bay) {
    if (ship.route !== 'yinglei' || type.family !== 'deployable' || !deploymentSlots) continue;
    const p = type.params ?? {};
    const count = Math.min(deploymentSlots, quantity);
    deploymentSlots -= count;
    const hp = bonus('deployHp');
    deployments.push({ typeKey: type.key, count, shield: (p.shield ?? 0) * hp, armor: (p.armor ?? 0) * hp, structure: (p.structure ?? 1) * hp,
      dps: p.dps ?? 0, deployS: (p.deployS ?? 0) * bonus('deployTime'), optimal: p.optimal ?? p.range ?? 0,
      tracking: p.tracking ?? 0, weaponSig: p.weaponSig ?? 40 });
  }
  const regen = ship.route === 'huoti' ? bonus('regenRate') : 0;
  const weapon = modules.find((type) => type.family === 'turret' || type.family === 'missile');
  // 混编中队按基准武器估计交战窗口。开远距的母舰和控制舰由各自舰载单位另行贡献输出。
  const approachRange = Math.max(1_000, weapon?.optimal ?? (weapon?.missile ? weapon.missile.speed * weapon.missile.flightTime * 0.6 : 5_000));
  const blink = modules.find((type) => type.family === 'phaseBlink');
  const activeDefense = modules.filter((module) => module.family === 'adaptiveHardener' || module.family === 'damageControl');
  const tank = activeDefense.length ? computeShipAttributes(ship, modules, skillLevel, activeDefense) : null;
  const siegeModules = modules.filter((module) => module.params?.siegeOnly && module.damage && module.cycleTime);
  const fitted = siegeModules.length ? tank ?? computeShipAttributes(ship, modules, skillLevel) : null;
  const siegeDps = fitted ? siegeModules.reduce((sum, module) => sum + damageTotal(fittedDamage(fitted, module, module.damage!)) / module.cycleTime!, 0) : 0;
  const shield = BASE_RESISTS.shield;
  const averageShieldResist = (shield.kin + shield.therm + shield.exp + shield.cor) / 4;
  let directDps = 0;
  let corrosive = 0;
  let weaponDraw = 0;
  let poweredDps = 0;
  const energyWeaponCost = bonus('energyWeaponCost');
  for (const module of modules) {
    if (!module.damage) continue;
    const cycle = module.cycleTime ?? 1;
    directDps += dps(module);
    corrosive += module.damage.cor / cycle;
    if (!module.energyCost || module.family !== 'turret' && module.family !== 'missile') continue;
    const multiplier = module.family === 'turret' && module.damage.therm ? energyWeaponCost : 1;
    weaponDraw += module.energyCost * multiplier / cycle;
    poweredDps += dps(module);
  }
  const neutralizers = modules.flatMap((module) => module.family !== 'energyNeutralizer' || !module.params?.range ? [] : [{
    range: module.params.range, drainPerS: (module.params.drain ?? 0) * bonus('ewarStrength') / (module.cycleTime ?? 12),
  }]);
  const superweapon = modules.find((module) => module.family === 'superweapon');
  const remoteRepairPerS = { s: 0, a: 0, h: 0 };
  const remoteRepairPulsesPerS = { s: 0, a: 0, h: 0 };
  for (const type of modules) {
    const p = type.params ?? {};
    const cycle = type.cycleTime ?? 1;
    const layer = type.family === 'remoteShield' ? 's' : type.family === 'remoteHull' ? 'h'
      : type.family === 'remoteArmor' || type.family === 'drone' && !type.damage && p.repair ? 'a' : null;
    if (!layer) continue;
    remoteRepairPerS[layer] += (p.shieldRepair ?? p.armorRepair ?? p.hullRepair ?? p.structureRepair ?? p.repair ?? 0) / cycle;
    remoteRepairPulsesPerS[layer] = Math.max(remoteRepairPulsesPerS[layer], 1 / cycle);
  }
  return {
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
    hatchPerS: (ship.attributes.hatchBay ?? 0) > 0 ? 1 / Math.max(1, (params.hatchIntervalS ?? 10) * bonus('hatchInterval')) : 0,
    hatchDps: 12 * bonus('subcraftDamage'), fighterDps, uavDps, deployments,
    ...(aircraft.profiles.length?{aircraft}:{}),
    approachRange, maxSpeed: ship.attributes.maxSpeed, signature: ship.attributes.signature,
    missileSpeed: weapon?.missile?.speed,
    phaseBlinkIntervalS: blink ? (blink.params?.cooldownS ?? 60) * bonus('phaseCooldown') : undefined,
    corrosiveShare: corrosive > 0 ? corrosive / directDps : undefined,
    prismCorrosionReduction: ship.route === 'huidun'
      ? (Math.min(0.9, shield.cor + (params.prismMaxPct ?? 20) / 100) - averageShieldResist) / (1 - averageShieldResist) : undefined,
    weaponEnergy: weaponDraw && directDps
      ? { capacity: ship.attributes.energyMax, regeneration: ship.attributes.energyRegen, draw: weaponDraw, poweredShare: poweredDps / directDps } : undefined,
    ...(neutralizers.length ? { neutralizers } : {}),
    activeEffectiveHp: tank ? effectiveHp({ shield: tank.attrs.shieldHp, armor: tank.attrs.armorHp, structure: tank.attrs.structureHp }, tank.resists) : undefined,
    remoteRepairPerS,
    remoteRepairPulsesPerS,
    siege: siegeDps > 0 ? { dps: siegeDps, setupS: params.siegeToggleS ?? 30, armorResist: params.siegeArmorResist ?? 0 } : undefined,
    superweapon: superweapon ? {
      damage: modules.reduce((sum, module) => module.family === 'superweapon' ? sum + (module.params?.alpha ?? 800_000) : sum, 0),
      chargeS: superweapon.params?.chargeS ?? 30,
      cooldownS: superweapon.params?.cooldownS ?? 900,
    } : undefined,
  };
}
