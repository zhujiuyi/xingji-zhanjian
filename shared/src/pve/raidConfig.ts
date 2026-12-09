import type { DamageVector, NpcGroup, ShipClassKey } from '../config/types';

export interface RaidUnitConfig {
  npc: string;
  count: number;
  name?: string;
  fixed?: boolean;
  hpMultiplier?: number;
}

interface RaidStageBase {
  name: string;
  guidance: string;
}

export interface RaidWaveStage extends RaidStageBase {
  waves: RaidUnitConfig[][];
  resetAfterS?: number;
  lockPenaltyPct?: number;
  mines?: { radiusM: number; damage: DamageVector };
}

export interface RaidBossStage extends RaidStageBase {
  boss: RaidUnitConfig;
  repairNodes?: { hpBelow: number; healPerS: number; unit: RaidUnitConfig };
  enrage?: { hpBelow: number; damageMultiplier: number };
  hatch?: { intervalS: number; unit: RaidUnitConfig };
  escape?: { hpBelow: number; delayS: number };
}

export type RaidStageConfig = RaidWaveStage | RaidBossStage;

export interface RaidLootConfig {
  item: string;
  weight: number;
  runs?: number;
}

export interface RaidTemplateConfig {
  key: string;
  name: string;
  group: NpcGroup;
  classes: ShipClassKey[];
  stages: RaidStageConfig[];
  loot: RaidLootConfig[];
}

export interface RaidConfig {
  keyItem: string;
  missionKey: { minTier: number; chance: number };
  lifetimeS: number;
  maxPlayers: number;
  maxNpcShips: number;
  trainingPoints: number;
  contribution: number;
  templates: Record<string, RaidTemplateConfig>;
}
