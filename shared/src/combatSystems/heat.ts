import type { ModuleType } from '../config/types';

export type HeatRack = 'weapon' | 'active';
export const HEAT_MAX = 100;
export const HEAT_PER_CYCLE = 12;
export const HEAT_COOLING_PER_SECOND = 3;
export const HEAT_DAMAGE_THRESHOLD = 50;
export const HEAT_DAMAGE_RATE = 0.2;

const EFFECTS = {
  weapon: 1.15,
  repair: 1.2,
  propulsion: 1.4,
  electronic: 1.2,
} as const;

const FAMILIES: Partial<Record<ModuleType['family'], keyof typeof EFFECTS>> = {
  turret: 'weapon', missile: 'weapon',
  shieldBooster: 'repair', armorRepairer: 'repair', remoteShield: 'repair', remoteArmor: 'repair', remoteHull: 'repair',
  afterburner: 'propulsion', microwarpdrive: 'propulsion',
  ecm: 'electronic', sensorDampener: 'electronic', trackingDisruptor: 'electronic', targetPainter: 'electronic',
  webifier: 'electronic', warpScrambler: 'electronic', warpDisruptor: 'electronic', energyNeutralizer: 'electronic', energyVampire: 'electronic',
};

export function overloadEffect(type: ModuleType): { rack: HeatRack; effect: keyof typeof EFFECTS; multiplier: number } | undefined {
  const effect = FAMILIES[type.family];
  if (!effect || (type.slotType !== 'weapon' && type.slotType !== 'active')) return;
  return { rack: type.slotType, effect, multiplier: EFFECTS[effect] };
}
