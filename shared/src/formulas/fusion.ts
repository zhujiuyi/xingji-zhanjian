import { baseOf } from '../tech/spec';
import type { ModuleType, ShipClassKey, ShipType } from '../config/types';
import { replicaModuleKey, type FusionConfig } from '../nation/fusion';

export function replicaHullTier(shipClass: ShipClassKey): string | null {
  switch (shipClass) {
    case 'frigate':
    case 'destroyer':
    case 'cruiser':
    case 'battlecruiser':
    case 'battleship': return shipClass;
    case 'carrier':
    case 'dreadnought': return 'capital';
    default: return null;
  }
}

const EFFECT_PARAMS = new Set([
  'kinRange', 'kinDamage', 'armorResist', 'shieldPct', 'rangeKm', 'durationS', 'armorPct', 'subcraftDamage', 'cloakStrength',
  'range', 'shield', 'armor', 'structure', 'dps', 'optimal', 'tracking', 'missilesPerCycle', 'aoeDamage',
  'maxSignature', 'targets', 'armorRepair', 'regenPctPerMin',
]);
const COUNT_PARAMS = new Set(['missilesPerCycle', 'targets']);

/** 缩放装备提供的收益，保留能源、装配开销、消耗品用量和冷却。 */
export function scaleExclusiveEquipment(module: ModuleType, ratio: number): ModuleType {
  if (ratio === 1) return module;
  const scale = (value: number | undefined) => value == null ? undefined : value * ratio;
  const damage = module.damage;
  const params = module.params && Object.fromEntries(Object.entries(module.params).map(([key, value]) => {
    if (key === 'damageMult') return [key, 1 - (1 - value) * ratio];
    if (!EFFECT_PARAMS.has(key)) return [key, value];
    const scaled = value * ratio;
    return [key, COUNT_PARAMS.has(key) ? Math.max(1, Math.floor(scaled)) : scaled];
  }));
  return {
    ...module,
    ...(damage ? { damage: { kin: damage.kin * ratio, therm: damage.therm * ratio, exp: damage.exp * ratio, cor: damage.cor * ratio } } : {}),
    ...(module.optimal == null ? {} : { optimal: scale(module.optimal) }),
    ...(module.falloff == null ? {} : { falloff: scale(module.falloff) }),
    ...(module.tracking == null ? {} : { tracking: scale(module.tracking) }),
    ...(module.missile ? { missile: { ...module.missile, flightTime: module.missile.flightTime * ratio } } : {}),
    ...(module.modifiers ? { modifiers: module.modifiers.map((modifier) => ({ ...modifier, value: modifier.value * ratio })) } : {}),
    ...(params ? { params } : {}),
  };
}

export function fusionEquipmentKeys(config: FusionConfig | undefined, hull: string): string[] {
  return config?.designs[baseOf(hull)]?.components.map(({ equipment }) => replicaModuleKey(equipment)) ?? [];
}

/** 仿制装备的配置已经是 85%，装在对应的融合舰上时换算到 70%。 */
export function mountedReplicaEquipment(config: FusionConfig | undefined, hull: string, module: ModuleType): ModuleType {
  return config && fusionEquipmentKeys(config, hull).includes(baseOf(module.key))
    ? scaleExclusiveEquipment(module, config.fusionEffect / config.replicaEffect)
    : module;
}

const HULL_EFFECT_PARAMS = new Set([
  'armorResistExp', 'armorResistCor', 'prismStepPct', 'prismMaxPct', 'regenArmorPctPerS', 'regenHullPctPerS', 'traumaThresholdPct',
  'subcraftLinkRangeKm', 'regenTransferPctPerS', 'regenTransferS',
]);

/** 仿制舰仍是原舰型，运行参数依据持久的势力标记折算。 */
export function replicaHullSpec(config: FusionConfig | undefined, ship: ShipType, replica: boolean): ShipType {
  if (!config || !replica || !ship.route || config.designs[baseOf(ship.key)]) return ship;
  const k = config.replicaEffect;
  const params = Object.fromEntries(Object.entries(ship.params ?? {}).map(([key, value]) => {
    if (key === 'intrusionTimeMult') return [key, 1 + (value - 1) * k];
    if (key === 'hatchIntervalS') return [key, value / k];
    if (key === 'deployMax') return [key, Math.max(1, Math.floor(value * k))];
    return [key, HULL_EFFECT_PARAMS.has(key) ? value * k : value];
  }));
  return { ...ship, params };
}
