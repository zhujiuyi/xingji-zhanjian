import type { ConfigPack, ModuleType, ShipType } from '../config/types';
import { depositKind, isRareOre, type DepositKind, type ResourceCatalog } from '../resource/config';
import { minerYieldM3 } from './mining';

export type MiningLevels = { mining: number; deep_mining: number; ice_harvesting: number; gas_harvesting: number };
export type HarvestHold = 'cargo' | DepositKind;

export function canHarvest(
  catalog: ResourceCatalog,
  module: ModuleType,
  resource: string,
  levels: MiningLevels,
): boolean {
  if (!module.harvest) return false;
  const kind = depositKind(catalog, resource);
  const selector = module.harvest.kind ?? 'ore';
  if (kind !== 'ore') return selector === kind;
  const rare = isRareOre(catalog, resource);
  if (rare && levels.deep_mining < 1) return false;
  return selector === 'ore' || (selector === 'deep' && rare);
}

export function harvestHold(ship: Pick<ShipType, 'holds'>, kind: DepositKind): HarvestHold {
  return (ship.holds?.[kind] ?? 0) > 0 ? kind : 'cargo';
}

export function harvestCycleSeconds(module: ModuleType, ship: ShipType, pilotLevel: number): number {
  let seconds = module.cycleTime ?? 60;
  for (const bonus of ship.bonuses) {
    if (bonus.attr !== 'harvestCycle') continue;
    const amount = bonus.value * (bonus.perLevel ? pilotLevel : 1);
    seconds = bonus.op === 'pct' ? seconds * (1 + amount / 100) : seconds + amount;
  }
  return Math.max(1, seconds);
}

export function resourceYieldM3(
  catalog: ResourceCatalog, skills: ConfigPack['skills'], module: ModuleType, ship: ShipType,
  resource: string, pilotLevel: number, levels: MiningLevels,
): number {
  const kind = depositKind(catalog, resource);
  const qualifier = kind === 'ore' ? (isRareOre(catalog, resource) ? 'rare' : null) : kind;
  const skill = qualifier === 'rare' ? 'deep_mining' : qualifier === 'ice' ? 'ice_harvesting' : qualifier === 'gas' ? 'gas_harvesting' : null;
  let yieldM3 = minerYieldM3(module, ship, pilotLevel, levels.mining);
  if (skill == null) return yieldM3;
  for (const effect of skills[skill]?.effects ?? []) {
    if (effect.stat !== 'mining.yield' || effect.when !== qualifier) continue;
    const amount = effect.value * levels[skill];
    yieldM3 = effect.op === 'pct' ? yieldM3 * (1 + amount / 100) : yieldM3 + amount;
  }
  return Math.max(0, yieldM3);
}
