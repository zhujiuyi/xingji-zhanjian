import type { SkillsView } from '../skills/types';

export interface CloneConfig {
  baseChangeCooldownS: number;
  jumpCooldownS: number;
  jumpInstallFee: number;
  baseJumpClones: number;
  capsule: { typeKey: string; invulnerabilityS: number };
}

export interface JumpCloneView {
  id: number;
  stationId: number;
  stationName: string;
  installedAt: number;
  implants: NonNullable<SkillsView['implants']>;
  /** 已离开此站所属势力时，需要本人停靠在该站才能使用。 */
  requiresVisit: boolean;
  unavailable: 'station' | 'factionImplant' | 'visitingRequired' | 'dockAccess' | null;
}

export interface CloneView {
  currentStationEligible: boolean;
  baseStationId: number;
  baseStationName: string;
  baseReadyAt: number | null;
  jumpReadyAt: number | null;
  jumpLimit: number;
  jumpInstallFee: number;
  jumpClones: JumpCloneView[];
}

export interface CloneBaseSetRequest {
  stationId: number;
}

export interface JumpCloneSwitchRequest {
  cloneId: number;
}

export interface JumpCloneSwitchResult {
  originStationId: number;
  stationId: number;
  shipId: number;
  jumpReadyAt: number;
}
