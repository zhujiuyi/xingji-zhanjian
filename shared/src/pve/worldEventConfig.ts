import type { NumRange, ShipClassKey, SiteWaveEntry } from '../config/types';

export type InvasionKind = 'raid' | 'awakening' | 'swarm';
export type OpportunityKind = 'weaverEcho' | 'meteorShower';
export type InvasionStage = 'omen' | 'outbreak' | 'invaded' | 'siege' | 'lost' | 'spreading' | 'won' | 'failed';
export type RiftEnvironment = 'magnetic' | 'gravity' | 'entropy' | 'silence';
export type RiftDepth = 1 | 2 | 3;

export interface WorldEventConfig {
  tickS: number;
  omenS: NumRange;
  stagesS: { outbreak: number; invaded: number; siege: number; spreading: number };
  schedules: { swarmDays: number; awakeningDays: number; playersPerFront: number; maxSwarmFronts: number; raidCooldownDays: number; introDays: number };
  opportunities: Record<OpportunityKind, { intervalH: NumRange; durationH: number; site: string; yieldMultiplier: number }>;
  resistanceS: number;
  recoveryDays: number;
  invaded: { resourceMultiplier: number; taxMultiplier: number; anomalyTierBonus: number };
  neutral: { developmentMultiplier: number };
  raidFailure: { days: number; priceMultiplier: number; stockMultiplier: number };
  pirates: {
    dailyThreat: number; anomalyReduction: number; outpostReduction: number; incursionAt: number; eventAt: number;
    patrolS: number; patrolCount: NumRange; outposts: NumRange; ashKills: number; ashWindowS: number; ashCount: NumRange;
  };
  natives: { awakeningDays: number; nestHours: number; nestResourceLoss: number; maxNestTier: number };
  scoring: { objective: number; repairWeight: number; participationShare: number; mainShare: number };
  prizes: { coins: number; contribution: number; item: string }[];
  rift: {
    entrances: number; lifetimeS: NumRange; stability: NumRange; warningS: number; signalCount: NumRange;
    accessRangeM: number; sensorRangeM: number; deeperChance: number[]; depthWeights: number[];
    classCost: Partial<Record<ShipClassKey, number>>; skills: number[]; collapseStructureLoss: number;
    environments: Record<RiftEnvironment, { skybox: string; penalty: number; bonus: number }>;
  };
  forces: Record<InvasionKind, { source: string; guards: SiteWaveEntry[]; boss?: string }>;
}
